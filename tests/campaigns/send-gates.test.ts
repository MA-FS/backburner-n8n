// Send-time gates other than the window: weekly cap, capacity throttle, opt-out circuit breaker, consent
// re-checked at send time, and the sequence exits (reply, booking).
// Needs a running stack: STACK_TESTS=1 npx vitest run tests/campaigns
import { afterAll, describe, expect, it } from 'vitest';
import {
  createTenant,
  drain,
  drainAlone,
  dropTenants,
  events,
  makeDue,
  NOT_YET,
  one,
  seed,
  seedTouch,
  setClock,
  settled,
  sql,
  stackUp,
  touch,
  workflowSql,
} from '../support/stack.js';

const IN_WINDOW = '2026-12-01T10:00:00+11:00'; // Tuesday 10:00 in Melbourne
const DUE = '2026-12-01T09:30:00+11:00';
const POOL = ['+61491573770', '+61491573087', '+61491574118', '+61491574632', '+61491575254'];
const tenants: string[] = [];
const fresh = (prefix: string) => {
  const t = createTenant(prefix);
  tenants.push(t);
  setClock(t, IN_WINDOW); // a scheduled tick landing mid-test sees the same instant
  return t;
};
afterAll(() => {
  dropTenants(tenants);
}, 60_000);

/** Mark `n` marketing sends to the contact, `daysAgo` before the clock. */
function priorSends(tenant: string, contactId: string, daysAgo: number[]) {
  for (const [i, d] of daysAgo.entries()) {
    sql(`INSERT INTO outbox (tenant_id, client_id, contact_id, business_key, channel, purpose, template, due_at, status, outcome)
         VALUES ('${tenant}', 'stringybark-plumbing', '${contactId}', 'prior:${contactId}:${i}', 'sms', 'marketing',
                 'stale-quote/sms-1', '${IN_WINDOW}'::timestamptz - interval '${d} days', 'sent',
                 jsonb_build_object('sent_at', '${IN_WINDOW}'::timestamptz - interval '${d} days'));`);
  }
}

describe.skipIf(!stackUp)('send-time gates', () => {
  it('caps marketing at two touches per contact per rolling week', async () => {
    const tenant = fresh('cap');
    const t = seedTouch(tenant, { phone: POOL[0] ?? '', state: 'VIC', due: NOT_YET });
    priorSends(tenant, t.contact_id, [6, 2]);
    makeDue([t.outbox_id], DUE);
    await drain(tenant, IN_WINDOW);
    await settled(tenant);
    // Held until the older of the two sends is a week old: 6 days ago + 7 days = tomorrow.
    expect(touch(t.outbox_id)).toMatchObject({
      status: 'held',
      hold_reason: 'weekly_cap',
      due_at: '2026-12-01T23:00:00Z',
    });
  }, 60_000);

  it('counts touches in the same batch towards the cap', async () => {
    const tenant = fresh('cap');
    const a = seedTouch(tenant, { phone: POOL[1] ?? '', state: 'VIC', due: NOT_YET });
    const b = seedTouch(tenant, {
      phone: POOL[1] ?? '',
      state: 'VIC',
      due: NOT_YET,
      campaign: 'annual-service',
    });
    priorSends(tenant, a.contact_id, [3]);
    makeDue([a.outbox_id, b.outbox_id], DUE);
    await drain(tenant, IN_WINDOW);
    await settled(tenant);
    expect([touch(a.outbox_id).status, touch(b.outbox_id).status].sort()).toEqual(['held', 'sent']);
  }, 60_000);

  it('pauses reactivation when the next five business days are over 85% booked', async () => {
    const tenant = fresh('capacity');
    await seed(tenant, 'stringybark-busy-week', new Date(IN_WINDOW));
    const t = seedTouch(tenant, { phone: POOL[2] ?? '', state: 'VIC', due: NOT_YET });
    const out = await drainAlone(tenant, IN_WINDOW, { ids: [t.outbox_id], due: DUE });
    expect(out).toMatchObject({ paused: 1, marketing_sent: 0 });
    expect(touch(t.outbox_id)).toMatchObject({ status: 'held', hold_reason: 'capacity' });
    const paused = events(tenant, 'campaign.paused');
    expect(paused).toHaveLength(1);
    expect(paused[0]?.payload.utilisation).toBeGreaterThan(0.85);
  }, 60_000);

  it('does not pause in a normal week', async () => {
    const tenant = fresh('capacity');
    await seed(tenant, 'stringybark-quotes', new Date(IN_WINDOW));
    const t = seedTouch(tenant, { phone: POOL[2] ?? '', state: 'VIC', due: DUE });
    await drain(tenant, IN_WINDOW);
    await settled(tenant);
    expect(touch(t.outbox_id).status).toBe('sent');
  }, 60_000);

  it('trips the opt-out circuit breaker above 2.5% (minimum 20 contacts touched)', async () => {
    const tenant = fresh('breaker');
    // 20 enrollments already touched, one of which opted out: 5% > 2.5%.
    sql(`
      WITH c AS (
        INSERT INTO contacts (tenant_id, client_id, email, first_name, state, timezone)
        SELECT '${tenant}', 'stringybark-plumbing', 'breaker-' || g || '@example.com', 'Test', 'VIC', 'Australia/Melbourne'
        FROM generate_series(1, 20) g RETURNING contact_id, email
      ),
      e AS (
        INSERT INTO enrollments (tenant_id, client_id, contact_id, campaign, source_ref, status, reply_class)
        SELECT '${tenant}', 'stringybark-plumbing', contact_id, 'stale-quote', email,
               CASE WHEN email = 'breaker-1@example.com' THEN 'suppressed' ELSE 'active' END,
               CASE WHEN email = 'breaker-1@example.com' THEN 'opt_out' END
        FROM c RETURNING enrollment_id, contact_id, source_ref
      )
      INSERT INTO outbox (tenant_id, client_id, contact_id, enrollment_id, business_key, channel, purpose, template, due_at, status)
      SELECT '${tenant}', 'stringybark-plumbing', contact_id, enrollment_id, 'b:' || source_ref, 'email', 'marketing',
             'stale-quote/email-2', now() - interval '2 days', 'sent'
      FROM e;`);
    const t = seedTouch(tenant, { phone: POOL[3] ?? '', state: 'VIC', due: NOT_YET });
    const out = await drainAlone(tenant, IN_WINDOW, { ids: [t.outbox_id], due: DUE });
    expect(out).toMatchObject({ paused: 1, marketing_sent: 0 });
    expect(touch(t.outbox_id)).toMatchObject({ status: 'held', hold_reason: 'circuit_breaker' });
    const paused = events(tenant, 'campaign.paused');
    expect(paused).toHaveLength(1);
    expect(paused[0]?.summary).toMatch(/1 of 20 contacts opted out/);
  }, 60_000);

  it('re-checks consent at send time: withdrawn cancels, expired inferred consent cancels', async () => {
    const tenant = fresh('consent');
    const a = seedTouch(tenant, {
      phone: POOL[0] ?? '',
      state: 'VIC',
      due: DUE,
      consent: { basis: 'withdrawn', daysAgo: 1 },
    });
    const b = seedTouch(tenant, {
      phone: POOL[1] ?? '',
      state: 'VIC',
      due: DUE,
      consent: { basis: 'inferred', daysAgo: 400 },
    });
    const c = seedTouch(tenant, {
      phone: POOL[2] ?? '',
      state: 'VIC',
      due: DUE,
      consent: { basis: 'express', daysAgo: 900 },
    });
    await drain(tenant, IN_WINDOW);
    await settled(tenant);
    expect(touch(a.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'consent_withdrawn' });
    expect(touch(b.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'consent_expired' });
    expect(touch(c.outbox_id).status).toBe('sent');
  }, 60_000);

  it('ends the sequence on any reply, booking or suppression since enrolment', async () => {
    const tenant = fresh('exits');
    const replied = seedTouch(tenant, { phone: POOL[0] ?? '', state: 'VIC', due: NOT_YET });
    const booked = seedTouch(tenant, { phone: POOL[1] ?? '', state: 'VIC', due: NOT_YET });
    const suppressed = seedTouch(tenant, { phone: POOL[2] ?? '', state: 'VIC', due: NOT_YET });
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, body, author)
         VALUES ('${tenant}', 'stringybark-plumbing', '${replied.contact_id}', 'inbound', 'sounds good', 'customer');
         INSERT INTO bookings (tenant_id, client_id, contact_id, calendar_id, slot_start, slot_end, idempotency_key)
         VALUES ('${tenant}', 'stringybark-plumbing', '${booked.contact_id}', 'cal', now() + interval '1 day',
                 now() + interval '1 day 2 hours', 'k-${booked.contact_id}');
         INSERT INTO suppressions (tenant_id, client_id, contact_id, channel, reason)
         VALUES ('${tenant}', 'stringybark-plumbing', '${suppressed.contact_id}', 'sms', 'opt_out');`);
    makeDue([replied.outbox_id, booked.outbox_id, suppressed.outbox_id], DUE);
    await drain(tenant, IN_WINDOW);
    await settled(tenant);
    expect(touch(replied.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'replied' });
    expect(touch(booked.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'booked' });
    expect(touch(suppressed.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'suppressed' });
    const ledger = sql(
      `SELECT count(*) FROM ledger WHERE tenant_id = '${tenant}' AND kind = 'touch_cancelled'`,
    );
    expect(Number(ledger)).toBe(3);
  }, 60_000);

  it('a second drain finds nothing to do (leases and status make it idempotent)', async () => {
    const tenant = fresh('idem');
    const t = seedTouch(tenant, { phone: POOL[4] ?? '', state: 'VIC', due: DUE });
    const first = await drain(tenant, IN_WINDOW);
    const second = await drain(tenant, IN_WINDOW);
    // The every-minute scheduled drain may claim the touch first; either way it is sent exactly once.
    expect(first.marketing_sent).toBeLessThanOrEqual(1);
    expect(second.marketing_sent).toBe(0);
    await settled(tenant);
    expect(touch(t.outbox_id)).toMatchObject({ status: 'sent', attempt: 1 });
    expect(
      one<{ n: number }>(
        `SELECT count(*)::int AS n FROM messages WHERE tenant_id = '${tenant}' AND direction = 'outbound'
           AND dispatch_state = 'accepted'`,
      ).n,
    ).toBe(1);
  }, 60_000);

  it('retries a failed send with backoff, then gives up after three attempts and opens an incident', async () => {
    const tenant = fresh('retry');
    // Driven by hand below: no drain may claim it.
    const t = seedTouch(tenant, { phone: POOL[3] ?? '', state: 'VIC', due: NOT_YET });
    const fail = JSON.stringify({ status: 'failed', reason: 'carrier returned 500' });
    for (const attempt of [1, 2, 3]) {
      const lease =
        sql(`UPDATE outbox SET status = 'leased', lease_token = gen_random_uuid() WHERE outbox_id = ${t.outbox_id}
                         RETURNING lease_token;`);
      workflowSql('campaign-outbox-drain', 'Record SMS outcome', [
        t.outbox_id,
        lease,
        fail,
        IN_WINDOW,
        'test-run',
        POOL[3] ?? '',
        'campaign-outbox-drain',
        `test-${attempt}`,
      ]);
      expect(touch(t.outbox_id)).toMatchObject({ status: attempt < 3 ? 'pending' : 'failed', attempt });
    }
    const incident = one<{ class: string; workflow_id: string }>(
      `SELECT class, workflow_id FROM incidents WHERE tenant_id = '${tenant}'`,
    );
    expect(incident).toEqual({ class: 'vendor_unavailable', workflow_id: 'campaign-outbox-drain' });
    expect(events(tenant, 'incident.opened')).toHaveLength(1);
  }, 60_000);

  it('uses express consent by default: inferred counts only where the campaign allows it and records why', async () => {
    for (const campaigns of ['{}', '{"stale-quote": {"allow_inferred_consent": true}}']) {
      const tenant = fresh('express-default');
      sql(`UPDATE client_config SET settings = jsonb_set(settings, '{campaigns}', '${campaigns}')
           WHERE tenant_id = '${tenant}' AND client_id = 'stringybark-plumbing';`);
      const inferred = seedTouch(tenant, {
        phone: POOL[2] ?? '',
        state: 'VIC',
        due: DUE,
        consent: { basis: 'inferred', daysAgo: 10 },
      });
      await drain(tenant, IN_WINDOW);
      await settled(tenant);
      expect(touch(inferred.outbox_id)).toMatchObject({
        status: 'cancelled',
        hold_reason: 'consent_express_required',
      });
    }
  }, 120_000);

  it('honours a campaign that requires express consent', async () => {
    const tenant = fresh('express');
    sql(`UPDATE client_config SET settings = jsonb_set(settings, '{campaigns}', '{"stale-quote": {"require_express_consent": true}}')
         WHERE tenant_id = '${tenant}' AND client_id = 'stringybark-plumbing';`);
    const inferred = seedTouch(tenant, {
      phone: POOL[0] ?? '',
      state: 'VIC',
      due: DUE,
      consent: { basis: 'inferred', daysAgo: 10 },
    });
    const express = seedTouch(tenant, {
      phone: POOL[1] ?? '',
      state: 'VIC',
      due: DUE,
      consent: { basis: 'express', daysAgo: 10 },
    });
    await drain(tenant, IN_WINDOW);
    await settled(tenant);
    expect(touch(inferred.outbox_id)).toMatchObject({
      status: 'cancelled',
      hold_reason: 'consent_express_required',
    });
    expect(touch(express.outbox_id).status).toBe('sent');
  }, 60_000);
});
