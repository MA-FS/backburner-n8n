// Scenario 3 end to end at the workflow level: 50 seeded ServiceM8 quotes -> eligibility gates -> outbox ->
// drain inside the window -> a reply classified as interested -> the qualification agent's conversation.
// The dental client runs the same workflows from a CSV upload. Every gate outcome is checked against the
// `expected_gate` column of the seed CSVs, row by row.
// Needs a running stack: STACK_TESTS=1 npx vitest run tests/campaigns
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import scenarios from '../../fixtures/scenarios.json' with { type: 'json' };
import { auE164, readCsv, resolvePack, seedUuid } from '../../fixtures/seed/packs.js';
import {
  callWorkflow,
  createTenant,
  drain,
  dropTenants,
  events,
  one,
  ops,
  rows,
  seed,
  setClock,
  settled,
  sql,
  stackUp,
} from '../support/stack.js';

const CLOCK = '2026-12-01T10:00:00+11:00';
const S3 = scenarios.phone_allocation.s3_interested_customer;
const tenants: string[] = [];
afterAll(() => {
  dropTenants(tenants);
}, 60_000);

type Summary = { candidates: number; enrolled: number; touches: number; gated: Record<string, number> };

describe.skipIf(!stackUp)('stale-quote reactivation (scenario 3)', () => {
  let tenant = '';
  let first: Summary;

  beforeAll(async () => {
    tenant = createTenant('s3');
    tenants.push(tenant);
    setClock(tenant, CLOCK);
    await seed(tenant, 'stringybark-quotes', new Date(CLOCK));
    first = await ops<Summary>('ops/reactivation-enqueue', tenant, {
      client_id: 'stringybark-plumbing',
      campaign: 'stale-quote',
    });
  }, 120_000);

  it('gates every one of the 50 quotes exactly as the seed data says', () => {
    const csv = readCsv('stringybark-customers.csv').filter(
      (r) => r.record_type === 'quote' && r.expected_gate !== 'not_selected',
    );
    expect(first.candidates).toBe(50);
    const gated = events(tenant, 'campaign.gated')[0]?.payload.contacts as Array<{
      source_ref: string;
      gate: string;
    }>;
    const byRef = new Map(gated.map((g) => [g.source_ref, g.gate]));
    for (const r of csv) {
      const got = byRef.get(seedUuid(`job:${r.record_id}`)) ?? 'enrolled';
      expect(got, `${r.record_id} (${r.notes || r.expected_gate})`).toBe(r.expected_gate);
    }
    expect(first.enrolled).toBe(csv.filter((r) => r.expected_gate === 'enrolled').length);
  });

  it('queues one touch per sequence step the contact can receive', () => {
    const t = one<{ sms: number; email: number; per: number }>(`
      SELECT count(*) FILTER (WHERE channel = 'sms') AS sms, count(*) FILTER (WHERE channel = 'email') AS email,
             max(n) AS per FROM (SELECT channel, count(*) OVER (PARTITION BY enrollment_id) AS n FROM outbox
             WHERE tenant_id = '${tenant}' AND business_key LIKE 'stale-quote:%' AND status <> 'sent') x`);
    expect(Number(t.per)).toBeLessThanOrEqual(3);
    expect(first.touches).toBeGreaterThan(first.enrolled);
  });

  it('a second run enrols nobody new', async () => {
    const again = await ops<Summary>('ops/reactivation-enqueue', tenant, {
      client_id: 'stringybark-plumbing',
      campaign: 'stale-quote',
    });
    expect(again.enrolled).toBe(0);
    expect(again.touches).toBe(0);
    expect(again.gated.already_enrolled).toBe(first.enrolled + (first.gated.already_enrolled ?? 0));
  }, 60_000);

  it('drains inside the window and never texts a suppressed contact', async () => {
    // The tenant clock started at 10:00 and has moved on a little since the enqueue; drain a few minutes later.
    // The scheduled one-minute drain runs on the same clock and may take some of these touches first, so the
    // outcome is read from the outbox once every drain has let go, not from this drain's own answer.
    await drain(tenant, '2026-12-01T10:05:00+11:00');
    await settled(tenant);
    const outbox = one<{ sent: number; unknown_timezone: number }>(`
      SELECT count(*) FILTER (WHERE status = 'sent')::int AS sent,
             count(*) FILTER (WHERE status = 'held' AND hold_reason = 'unknown_timezone')::int AS unknown_timezone
        FROM outbox WHERE tenant_id = '${tenant}' AND business_key LIKE 'stale-quote:%'`);
    expect(outbox.sent).toBeGreaterThan(0);
    expect(outbox.unknown_timezone).toBe(1);
    const toSuppressed = one<{ n: number }>(`
      SELECT count(*)::int AS n FROM outbox o
      JOIN suppressions s ON s.contact_id = o.contact_id AND s.channel IN ('all', o.channel)
      WHERE o.tenant_id = '${tenant}' AND o.status = 'sent' AND s.created_at < o.updated_at`);
    expect(toSuppressed.n).toBe(0);
    const sent = events(tenant, 'campaign.touch_sent').map((e) => e.payload.to);
    expect(sent).toContain(S3);
  }, 60_000);

  it('an interested reply ends the sequence and opens a reactivation conversation', async () => {
    const c = one<{ contact_id: string; enrollment_id: string }>(`
      SELECT c.contact_id, e.enrollment_id FROM contacts c JOIN enrollments e USING (contact_id)
      WHERE c.tenant_id = '${tenant}' AND c.phone_e164 = '${S3}' AND e.campaign = 'stale-quote'`);
    const result = await callWorkflow('campaign-reply-classify', {
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      contact_id: c.contact_id,
      enrollment_id: c.enrollment_id,
      message_text: 'Yes still keen, can you do next week?',
    });
    expect(result).toMatchObject({ class: 'interested', source: 'llm' });
    expect(events(tenant, 'campaign.reply_classified').at(-1)?.payload.class).toBe('interested');
    expect(events(tenant, 'conversation.opened').at(-1)?.payload.origin).toBe('reactivation');
    const state = one<{ status: string; pending: number }>(`
      SELECT e.status, (SELECT count(*)::int FROM outbox o WHERE o.enrollment_id = e.enrollment_id
                        AND o.status IN ('pending', 'held')) AS pending
      FROM enrollments e WHERE e.enrollment_id = '${c.enrollment_id}'`);
    expect(state).toEqual({ status: 'replied', pending: 0 });
  }, 90_000);

  it('a model-classified "not now" stops the sequence without suppressing', async () => {
    const phone = auE164('0491 572 665');
    const c = one<{ contact_id: string; enrollment_id: string }>(`
      SELECT c.contact_id, e.enrollment_id FROM contacts c JOIN enrollments e USING (contact_id)
      WHERE c.tenant_id = '${tenant}' AND c.phone_e164 = '${phone}' AND e.campaign = 'stale-quote'`);
    const result = await callWorkflow('campaign-reply-classify', {
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      contact_id: c.contact_id,
      enrollment_id: c.enrollment_id,
      message_text: 'Not right now thanks, maybe after Christmas',
    });
    expect(result).toMatchObject({ class: 'not_now', source: 'llm' });
    expect(rows(`SELECT 1 FROM suppressions WHERE contact_id = '${c.contact_id}'`)).toHaveLength(0);
    expect(
      one<{ status: string }>(`SELECT status FROM enrollments WHERE enrollment_id = '${c.enrollment_id}'`)
        .status,
    ).toBe('exited');
  }, 90_000);

  it('model-classifies a complaint and a "who is this?" as complaints, with the confidence it gave', async () => {
    const open = rows<{ contact_id: string; enrollment_id: string }>(`
      SELECT c.contact_id, e.enrollment_id FROM contacts c JOIN enrollments e USING (contact_id)
      WHERE c.tenant_id = '${tenant}' AND e.campaign = 'stale-quote' AND e.status = 'active'
        AND c.phone_e164 IS NOT NULL
      ORDER BY c.phone_e164 LIMIT 2`);
    expect(open).toHaveLength(2);
    const replies: Array<[string, number]> = [
      ['Your bloke left a mess last time and never called back. Not impressed.', 0.9],
      ['Who is this? I never asked for a quote', 0.5],
    ];
    for (const [i, [text, atLeast]] of replies.entries()) {
      const c = open[i] as { contact_id: string; enrollment_id: string };
      const result = await callWorkflow<{ class: string; source: string; confidence: number }>(
        'campaign-reply-classify',
        { tenant_id: tenant, client_id: 'stringybark-plumbing', ...c, message_text: text },
      );
      expect(result, text).toMatchObject({ class: 'complaint', source: 'llm' });
      expect(result.confidence, text).toBeGreaterThanOrEqual(atLeast);
    }
  }, 90_000);
});

describe.skipIf(!stackUp)('hygiene recall from a CSV upload (dental)', () => {
  it('gates the recall list as the seed data says', async () => {
    const tenant = createTenant('recall');
    tenants.push(tenant);
    setClock(tenant, CLOCK);
    const pack = resolvePack('quandong-recall', { tenantId: tenant, asOf: new Date(CLOCK) });
    const out = await ops<Summary>('ops/reactivation-enqueue', tenant, {
      client_id: 'quandong-street-dental',
      campaign: 'hygiene-recall',
      source: 'csv',
      csv: pack.csv,
    });
    const csv = readCsv('quandong-recall.csv');
    const gated = events(tenant, 'campaign.gated')[0]?.payload.contacts as Array<{
      source_ref: string;
      gate: string;
    }>;
    const byRef = new Map(gated.map((g) => [g.source_ref, g.gate]));
    for (const r of csv)
      expect(byRef.get(r.patient_ref ?? '') ?? 'enrolled', r.patient_ref).toBe(r.expected_gate);
    expect(out.enrolled).toBe(csv.filter((r) => r.expected_gate === 'enrolled').length);
    // The dental client allows one marketing touch per week: the drain sends step 1 only.
    const sent = await drain(tenant, '2026-12-01T10:05:00+11:00');
    expect(sent.marketing_sent).toBeGreaterThan(0);
  }, 120_000);

  it('enrols only express-consent patients when the campaign requires it', async () => {
    const tenant = createTenant('recall-express');
    tenants.push(tenant);
    setClock(tenant, CLOCK);
    sql(`UPDATE client_config SET settings = jsonb_set(settings, '{campaigns}', '{"hygiene-recall": {"require_express_consent": true}}')
         WHERE tenant_id = '${tenant}' AND client_id = 'quandong-street-dental';`);
    const pack = resolvePack('quandong-recall', { tenantId: tenant, asOf: new Date(CLOCK) });
    const out = await ops<Summary>('ops/reactivation-enqueue', tenant, {
      client_id: 'quandong-street-dental',
      campaign: 'hygiene-recall',
      source: 'csv',
      csv: pack.csv,
    });
    const csv = readCsv('quandong-recall.csv');
    expect(out.enrolled).toBe(
      csv.filter((r) => r.expected_gate === 'enrolled' && r.consent_basis === 'express').length,
    );
    expect(out.gated.express_consent_required).toBeGreaterThan(0);
  }, 120_000);
});
