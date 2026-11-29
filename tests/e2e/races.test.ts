// Races and failures against a running stack (STACK_TESTS=1): each test works in its own tenant, drives the
// production webhooks or the shared sub-workflows, and checks the side effects, not just the HTTP status.
//   STACK_TESTS=1 PORT_OFFSET=<n> npx vitest run tests/e2e/races.test.ts
import { afterAll, describe, expect, it } from 'vitest';
import {
  type AdminExpectation,
  admin,
  callWorkflow,
  drain,
  dropTenants,
  events,
  eventually,
  NOT_YET,
  one,
  rows,
  seedTouch,
  settled,
  sql,
  stackUp,
  touch,
} from '../support/stack.js';
import {
  carrierMessages,
  carrierSends,
  conversationFor,
  deliverGhl,
  fault,
  ghlContactId,
  ghlInbound,
  mailpitReceipts,
  parkedAt,
  release,
  replyOffering,
  requestLog,
  tenantAt,
} from './helpers.js';

const DEMO_CLOCK = '2026-11-28T10:00:00+11:00'; // Saturday 10:00 Melbourne, inside conversational hours
const IN_REACTIVATION_WINDOW = '2026-12-01T10:00:00+11:00'; // Tuesday 10:00
const tenants: string[] = [];
const past = () => new Date(Date.now() - 60_000).toISOString();
const emailOf = (contactId: string) =>
  one<{ email: string }>(`SELECT email FROM contacts WHERE contact_id = '${contactId}'`).email;
const keyOf = (outboxId: number) =>
  one<{ business_key: string }>(`SELECT business_key FROM outbox WHERE outbox_id = ${outboxId}`).business_key;
/** A lease held by a run that died a minute ago: the next drain, scheduled or called, claims the touch. */
const expireLease = (outboxId: number) =>
  sql(`UPDATE outbox SET status = 'leased', lease_token = gen_random_uuid(), lease_until = now() - interval '1 minute'
       WHERE outbox_id = ${outboxId};`);
const reply = (tenant: string, to: string, key: string) => ({
  tenant_id: tenant,
  client_id: 'stringybark-plumbing',
  contact_id: '',
  to,
  body: 'Thanks, we have your message and will text back shortly.',
  purpose: 'conversational',
  conversation_id: '',
  business_key: key,
  source_workflow: 'test',
});
describe.skipIf(!stackUp)('races and failures', () => {
  afterAll(() => {
    dropTenants(tenants);
  });

  it('duplicate delivery: the same webhook three times at once is handled once', async () => {
    const t = await tenantAt('race-dup', DEMO_CLOCK, tenants);
    const raw = ghlInbound(t, 'dup-1', '+61491572665', 'flexi hose burst under the sink, water everywhere');
    const results = await Promise.all([deliverGhl(t, raw), deliverGhl(t, raw), deliverGhl(t, raw)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    await eventually(() => events(t, 'sms.sent').length >= 2, 30_000);
    await new Promise((r) => setTimeout(r, 6000)); // let any straggler finish
    expect(one<{ n: number }>(`SELECT count(*)::int AS n FROM inbox WHERE tenant_id = '${t}'`).n).toBe(1);
    expect(events(t, 'inbound.duplicate')).toHaveLength(2);
    expect(events(t, 'guard.emergency')).toHaveLength(1);
    const toCustomer = events(t, 'sms.sent').filter((e) => e.payload.to === '+61491572665');
    expect(toCustomer).toHaveLength(1);
    expect((await carrierSends(t)).filter((r) => r.status < 300)).toHaveLength(2); // customer + on-call
  }, 90_000);

  it('STOP vs in-flight send: the opt-out commits only after the carrier call it raced, and no carrier accepts a marketing SMS after it', async () => {
    const t = await tenantAt('race-stop', IN_REACTIVATION_WINDOW, tenants);
    const phone = '+61491572983';
    const seeded = seedTouch(t, { phone, state: 'VIC', due: new Date(Date.now() - 60_000).toISOString() });
    // The carrier takes 10 s to accept the touch, so the STOP below lands while the send is in flight.
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'POST /conversations/messages',
      sequence: [{ status: 200, delay_ms: 10_000 }],
    });
    const drained = drain(t, IN_REACTIVATION_WINDOW);
    await eventually(
      () =>
        rows(
          `SELECT 1 FROM messages WHERE tenant_id = '${t}' AND direction = 'outbound' AND purpose = 'marketing'`,
        ).length > 0,
      30_000,
      100,
    );
    await new Promise((r) => setTimeout(r, 1000)); // the carrier request is now open
    const stop = await deliverGhl(t, ghlInbound(t, 'stop-1', phone, 'pls stop texting me mate'));
    expect(stop.status).toBe(200);
    await drained;
    const suppressedAt = await eventually(
      () =>
        one<{ at: string } | undefined>(
          `SELECT created_at AS at FROM suppressions WHERE tenant_id = '${t}' AND channel = 'all'`,
        )?.at,
      40_000,
    );
    expect(suppressedAt).toBeTruthy();
    // Carrier-side timestamps: when the mock accepted each marketing SMS (the log entry is written once the
    // handler has created the message, after the injected delay).
    const accepted = (await carrierSends(t)).filter((r) => r.status < 300);
    expect(accepted).toHaveLength(1);
    for (const r of accepted) expect(Date.parse(r.at)).toBeLessThan(Date.parse(suppressedAt as string));
    // The touch was in flight when the STOP arrived: it is recorded as sent (or, if the opt-out's write landed
    // first, cancelled with the carrier's answer beside it). Either way nothing is left to send.
    const final = touch(seeded.outbox_id);
    expect(['sent', 'cancelled']).toContain(final.status);
    expect(final.outcome?.status).toBe('sent');
    expect(
      rows(`SELECT 1 FROM outbox WHERE tenant_id = '${t}' AND status IN ('pending', 'held', 'leased')`),
    ).toHaveLength(0);
    // A later drain sends nothing more to the contact.
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect((await carrierSends(t)).filter((r) => r.status < 300)).toHaveLength(1);
  }, 120_000);

  it('STOP after the send policy was read, before the dispatch decision: the final fence refuses the carrier call', async () => {
    const t = await tenantAt('race-stop-first', IN_REACTIVATION_WINDOW, tenants);
    const phone = '+61491572665';
    const seeded = seedTouch(t, { phone, state: 'VIC', due: new Date(Date.now() - 60_000).toISOString() });
    // sub-send-sms reads suppression and consent (no opt-out yet), then upserts the GHL contact before it claims
    // the key: that call is held, so the STOP lands after the policy read and before begin_dispatch.
    await fault(t, 'ghl', 'POST /contacts/upsert', [{ status: 200, hold: 'after-policy' }]);
    const drained = drain(t, IN_REACTIVATION_WINDOW);
    await parkedAt(t, 'after-policy');
    expect(rows(`SELECT 1 FROM suppressions WHERE tenant_id = '${t}'`)).toHaveLength(0);
    const stop = await deliverGhl(t, ghlInbound(t, 'stop-first', phone, 'STOP'));
    expect(stop.status).toBe(200);
    expect(rows(`SELECT 1 FROM suppressions WHERE tenant_id = '${t}' AND channel = 'all'`)).toHaveLength(1);
    await release(t, 'after-policy');
    await drained;
    // The attempt was refused at the fence, before any carrier call: the STOP cancelled the touch (so its lease
    // is gone) and suppressed the contact; begin_dispatch re-reads both.
    const refused = one<{ state: string; error: string }>(
      `SELECT dispatch_state AS state, error_code AS error FROM messages
       WHERE tenant_id = '${t}' AND business_key = '${keyOf(seeded.outbox_id)}'`,
    );
    expect(['outbox_lease_lost', 'suppressed']).toContain(refused.error);
    expect(await carrierSends(t)).toHaveLength(0);
    expect(await carrierMessages(t, phone)).toHaveLength(0);
    expect(touch(seeded.outbox_id).status).toBe('cancelled');

    // The same interval for an agent reply (no outbox lease): the suppression itself is what refuses it.
    const phone2 = '+61491572983';
    const c2 = conversationFor(t, phone2);
    await fault(t, 'ghl', 'POST /contacts/upsert', [{ status: 200, hold: 'after-policy-reply' }]);
    const sending = callWorkflow<{ status: string; reason: string }>('sub-send-sms', {
      ...reply(t, phone2, `reply:${t}-after-policy`),
      contact_id: c2.contact_id,
      conversation_id: c2.conversation_id,
    });
    await parkedAt(t, 'after-policy-reply');
    expect((await deliverGhl(t, ghlInbound(t, 'stop-reply', phone2, 'STOP'))).status).toBe(200);
    await release(t, 'after-policy-reply');
    expect(await sending).toMatchObject({ status: 'blocked', reason: 'suppressed' });
    expect(await carrierMessages(t, phone2)).toHaveLength(0);
  }, 120_000);

  it('expired lease: a touch claimed by a run that died is sent once by the next drain', async () => {
    const t = await tenantAt('race-lease', IN_REACTIVATION_WINDOW, tenants);
    const a = seedTouch(t, { phone: '+61491573770', state: 'VIC', due: NOT_YET });
    // A second touch whose worker died after the carrier accepted it and the answer was recorded.
    const b = seedTouch(t, { phone: '+61491573087', state: 'VIC', due: NOT_YET });
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider,
                               provider_sid, status, author, business_key)
         VALUES ('${t}', 'stringybark-plumbing', '${b.contact_id}', 'outbound', 'sms', 'marketing', 'sent before the crash',
                 'ghl', 'pre-crash-sid', 'sent', 'template', '${keyOf(b.outbox_id)}');`);
    expireLease(a.outbox_id);
    expireLease(b.outbox_id);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(touch(a.outbox_id).status).toBe('sent');
    expect(touch(b.outbox_id).status).toBe('sent');
    const sends = await carrierSends(t);
    expect(sends.filter((r) => r.status < 300)).toHaveLength(1); // only touch A reached the carrier
    expect(
      one<{ n: number }>(
        `SELECT count(*)::int AS n FROM messages WHERE tenant_id = '${t}' AND direction = 'outbound' AND purpose = 'marketing'`,
      ).n,
    ).toBe(2);
  }, 120_000);

  it('crash after the claim, before any carrier call: the touch is sent by the next drain, not marked sent', async () => {
    const t = await tenantAt('race-claimed', IN_REACTIVATION_WINDOW, tenants);
    const a = seedTouch(t, { phone: '+61491574118', state: 'VIC', due: NOT_YET });
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider, status,
                               author, business_key, dispatch_state, dispatch_token, dispatch_until, created_at)
         VALUES ('${t}', 'stringybark-plumbing', '${a.contact_id}', 'outbound', 'sms', 'marketing', 'claimed, never sent',
                 'ghl', 'queued', 'template', '${keyOf(a.outbox_id)}', 'claimed', gen_random_uuid(),
                 now() - interval '1 minute', now() - interval '3 minutes');`);
    expireLease(a.outbox_id);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(touch(a.outbox_id).status).toBe('sent');
    expect((await carrierSends(t)).filter((r) => r.status < 300)).toHaveLength(1);
    expect(
      one<{ state: string }>(
        `SELECT dispatch_state AS state FROM messages WHERE business_key = '${keyOf(a.outbox_id)}' AND tenant_id = '${t}'`,
      ).state,
    ).toBe('accepted');
  }, 90_000);

  it('lost answer: the carrier accepted but the response never came back; the send is found, not resent', async () => {
    const t = await tenantAt('race-lost-answer', DEMO_CLOCK, tenants);
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'POST /conversations/messages',
      sequence: [{ status: 504, after: true }],
    });
    const out = await callWorkflow<{ status: string; provider_sid: string | null }>('sub-send-sms', {
      ...reply(t, '+61491574632', `test:${t}:lost`),
    });
    expect(out.status).toBe('sent');
    const mock = await admin<AdminExpectation>(t, '/expect', {
      vendor: 'ghl',
      expect: { object: 'message', toNumber: '+61491574632' },
    });
    expect(mock.count).toBe(1);
    expect(out.provider_sid).toBe(mock.matched[0]?.id);
    expect(await carrierSends(t)).toHaveLength(1); // one POST: the lookup settled it
    expect(events(t, 'sms.sent')[0]?.payload.reconciled).toBe(true);
  }, 90_000);

  it('crash mid-call after the carrier accepted: the next drain finds the message at the provider and does not resend', async () => {
    const t = await tenantAt('race-midcall-sent', IN_REACTIVATION_WINDOW, tenants);
    const a = seedTouch(t, { phone: '+61491575254', state: 'VIC', due: past() });
    const key = keyOf(a.outbox_id);
    // The first drain's attempt reaches the carrier; then rewind as if the worker had died before recording it.
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect((await carrierSends(t)).filter((r) => r.status < 300)).toHaveLength(1);
    sql(`UPDATE messages SET dispatch_state = 'dispatching', status = 'queued', provider_sid = NULL,
                dispatch_until = now() - interval '1 second', accepted_at = NULL
         WHERE tenant_id = '${t}' AND business_key = '${key}';
         UPDATE send_attempts SET outcome = 'in_flight', provider_sid = NULL, settled_at = NULL
         WHERE message_id = (SELECT message_id FROM messages WHERE tenant_id = '${t}' AND business_key = '${key}');
         UPDATE outbox SET status = 'leased', lease_token = gen_random_uuid(), lease_until = now() - interval '1 minute',
                provider_id = NULL, outcome = NULL
         WHERE outbox_id = ${a.outbox_id};`);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(touch(a.outbox_id).status).toBe('sent');
    expect(await carrierSends(t)).toHaveLength(1); // no second POST
    const mock = await admin<AdminExpectation>(t, '/expect', {
      vendor: 'ghl',
      expect: { object: 'message', toNumber: '+61491575254' },
    });
    expect(mock.count).toBe(1);
    expect(
      one<{ state: string; sid: string }>(
        `SELECT dispatch_state AS state, provider_sid AS sid FROM messages WHERE tenant_id = '${t}' AND business_key = '${key}'`,
      ),
    ).toMatchObject({ state: 'accepted', sid: mock.matched[0]?.id });
  }, 90_000);

  it('crash mid-call before the carrier got it: the lookup finds nothing and the touch is sent once', async () => {
    const t = await tenantAt('race-midcall-lost', IN_REACTIVATION_WINDOW, tenants);
    const a = seedTouch(t, { phone: '+61491575789', state: 'VIC', due: NOT_YET });
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider, status,
                               author, business_key, dispatch_state, dispatch_token, dispatch_until, dispatched_business_at)
         VALUES ('${t}', 'stringybark-plumbing', '${a.contact_id}', 'outbound', 'sms', 'marketing', 'in flight at the crash',
                 'ghl', 'queued', 'template', '${keyOf(a.outbox_id)}', 'dispatching', gen_random_uuid(),
                 now() - interval '1 second', demo_now('${t}') - interval '30 seconds');`);
    // Before its claim the run had resolved the GHL contact (sub-send-sms upserts it first).
    const ghlId = await ghlContactId(t, '+61491575789');
    sql(`INSERT INTO crm_mappings (tenant_id, client_id, system, object, local_id, external_id)
         VALUES ('${t}', 'stringybark-plumbing', 'ghl', 'contact', '${a.contact_id}', '${ghlId}');`);
    expireLease(a.outbox_id);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(touch(a.outbox_id)).toMatchObject({ status: 'sent' });
    expect((await carrierSends(t)).filter((r) => r.status < 300)).toHaveLength(1);
  }, 90_000);

  it('crash mid-call and the provider cannot be asked: the outcome stays unknown, nothing is resent, an incident opens', async () => {
    const t = await tenantAt('race-midcall-unknown', IN_REACTIVATION_WINDOW, tenants);
    const a = seedTouch(t, { phone: '+61491576398', state: 'VIC', due: NOT_YET });
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider, status,
                               author, business_key, dispatch_state, dispatch_token, dispatch_until, dispatched_business_at)
         VALUES ('${t}', 'stringybark-plumbing', '${a.contact_id}', 'outbound', 'sms', 'marketing', 'in flight at the crash',
                 'ghl', 'queued', 'template', '${keyOf(a.outbox_id)}', 'dispatching', gen_random_uuid(),
                 now() - interval '1 second', demo_now('${t}') - interval '30 seconds');`);
    sql(`INSERT INTO crm_mappings (tenant_id, client_id, system, object, local_id, external_id)
         VALUES ('${t}', 'stringybark-plumbing', 'ghl', 'contact', '${a.contact_id}', 'ghl-contact-576398');`);
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'GET /conversations/search',
      sequence: [503, 503, 503],
    });
    expireLease(a.outbox_id);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(touch(a.outbox_id)).toMatchObject({ status: 'failed', hold_reason: 'outcome_unknown' });
    expect(await carrierSends(t)).toHaveLength(0);
    expect(rows(`SELECT 1 FROM incidents WHERE tenant_id = '${t}'`).length).toBeGreaterThanOrEqual(1);
    expect(
      one<{ state: string }>(
        `SELECT dispatch_state AS state FROM messages WHERE tenant_id = '${t}' AND business_key = '${keyOf(a.outbox_id)}'`,
      ).state,
    ).toBe('unknown');
  }, 90_000);

  it('email: a send interrupted mid-SMTP is not resent (at most once), and the touch is flagged', async () => {
    const t = await tenantAt('race-email', IN_REACTIVATION_WINDOW, tenants);
    const a = seedTouch(t, { phone: '+61491577134', state: 'VIC', due: NOT_YET, channel: 'email' });
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider, status,
                               author, business_key, dispatch_state, dispatch_token, dispatch_until)
         VALUES ('${t}', 'stringybark-plumbing', '${a.contact_id}', 'outbound', 'email', 'marketing', 'in flight at the crash',
                 'smtp', 'queued', 'template', '${keyOf(a.outbox_id)}', 'dispatching', gen_random_uuid(), now() - interval '1 second');`);
    expireLease(a.outbox_id);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(touch(a.outbox_id)).toMatchObject({ status: 'failed', hold_reason: 'outcome_unknown' });
    expect(events(t, 'email.sent')).toHaveLength(0);
    expect(await mailpitReceipts(emailOf(a.contact_id))).toHaveLength(0); // nothing was resent
    // A fresh email touch for another contact goes through the same claim and is sent once.
    const b = seedTouch(t, { phone: '+61491577558', state: 'VIC', due: past(), channel: 'email' });
    await Promise.all([drain(t, IN_REACTIVATION_WINDOW), drain(t, IN_REACTIVATION_WINDOW)]);
    await settled(t);
    expect(touch(b.outbox_id).status).toBe('sent');
    expect(events(t, 'email.sent')).toHaveLength(1);
    expect(await mailpitReceipts(emailOf(b.contact_id))).toHaveLength(1); // Mailpit's own receipt, once
    expect(
      one<{ state: string }>(
        `SELECT dispatch_state AS state FROM messages WHERE tenant_id = '${t}' AND business_key = '${keyOf(b.outbox_id)}'`,
      ).state,
    ).toBe('accepted');
  }, 120_000);

  it("Retry-After longer than an execution should wait: the touch is held for the carrier's full wait", async () => {
    const t = await tenantAt('race-retry-after', IN_REACTIVATION_WINDOW, tenants);
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'POST /conversations/messages',
      sequence: [429],
      retry_after_s: 120,
    });
    const a = seedTouch(t, { phone: '+61491578291', state: 'VIC', due: past() });
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    const held = touch(a.outbox_id);
    expect(held).toMatchObject({ status: 'held', hold_reason: 'carrier_rate_limited' });
    const waitS = (Date.parse(held.due_at) - Date.parse(IN_REACTIVATION_WINDOW)) / 1000;
    expect(waitS).toBeGreaterThanOrEqual(115);
    expect((await carrierSends(t)).map((r) => r.status)).toEqual([429]); // not retried inside the run
  }, 90_000);

  it('sends_per_minute holds across overlapping drains', async () => {
    const t = await tenantAt('race-quota', IN_REACTIVATION_WINDOW, tenants);
    sql(
      `UPDATE client_config SET limits = limits || '{"sends_per_minute": 2}'::jsonb WHERE tenant_id = '${t}';`,
    );
    const phones = ['+61491579022', '+61491579415', '+61491579876', '+61491570377'];
    const ids = phones.map((phone) => seedTouch(t, { phone, state: 'VIC', due: past() }).outbox_id);
    await Promise.all([drain(t, IN_REACTIVATION_WINDOW), drain(t, IN_REACTIVATION_WINDOW)]);
    await settled(t);
    const sent = ids.map(touch).filter((x) => x.status === 'sent');
    const perMinute = rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM messages WHERE tenant_id = '${t}' AND direction = 'outbound' AND purpose = 'marketing'
         AND dispatch_state = 'accepted' GROUP BY date_trunc('minute', accepted_at)`,
    );
    for (const m of perMinute) expect(m.n).toBeLessThanOrEqual(2);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(ids.map(touch).filter((x) => x.hold_reason === 'rate_limit').length).toBe(4 - sent.length);
  }, 90_000);

  it('an after-hours reply is queued for the window opening, not dropped, and sent then under the same key', async () => {
    const t = await tenantAt('race-held-reply', '2026-11-28T22:30:00+11:00', tenants);
    const c = conversationFor(t, '+61491571118');
    const out = await callWorkflow<{
      status: string;
      reason: string;
      queued_outbox_id: number | null;
      retry_at: string;
    }>('sub-send-sms', {
      ...reply(t, '+61491571118', `reply:${t}-held`),
      contact_id: c.contact_id,
      conversation_id: c.conversation_id,
    });
    expect(out).toMatchObject({ status: 'held', reason: 'outside_window' });
    expect(out.queued_outbox_id).toBeTruthy();
    const q = touch(Number(out.queued_outbox_id));
    expect(q.status).toBe('pending');
    expect(q.due_at).toBe(new Date(out.retry_at).toISOString().replace('.000', ''));
    expect(await carrierSends(t)).toHaveLength(0);
    await drain(t, out.retry_at);
    expect(touch(Number(out.queued_outbox_id)).status).toBe('sent');
    const sent = await carrierSends(t);
    expect(sent.filter((r) => r.status < 300)).toHaveLength(1);
    expect(
      one<{ n: number }>(
        `SELECT count(*)::int AS n FROM messages WHERE tenant_id = '${t}' AND business_key = 'reply:${t}-held'`,
      ).n,
    ).toBe(1);
  }, 90_000);

  it('a gate run whose touch is cancelled while it runs cannot overwrite the cancellation', async () => {
    const t = await tenantAt('race-stale-gate', IN_REACTIVATION_WINDOW, tenants);
    const phone = '+61491572201';
    // The drain has leased the touch and is fetching the ServiceM8 schedule for its capacity check, which runs
    // before the send gates: that fetch is held while the customer opts out.
    await fault(t, 'servicem8', 'GET /api_1.0/jobactivity.json', [{ status: 200, hold: 'before-gates' }]);
    const a = seedTouch(t, { phone, state: 'VIC', due: past() });
    const drained = drain(t, IN_REACTIVATION_WINDOW);
    await parkedAt(t, 'before-gates');
    expect(touch(a.outbox_id).status).toBe('leased');
    const stop = await deliverGhl(t, ghlInbound(t, 'stop-gate', phone, 'stop texting me please'));
    expect(stop.status).toBe(200);
    expect(touch(a.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'opt_out' });
    await release(t, 'before-gates');
    await drained;
    expect(touch(a.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'opt_out' });
    expect(await carrierMessages(t, phone)).toHaveLength(0);
  }, 90_000);

  it('slot conflict: two customers booking the same slot at once get one booking and one refusal', async () => {
    const t = await tenantAt('race-slot', DEMO_CLOCK, tenants);
    const one1 = conversationFor(t, '+61491574118');
    const two = conversationFor(t, '+61491574632');
    const slot = { slot_start: '2026-11-30T09:00:00+11:00', slot_end: '2026-11-30T11:00:00+11:00' };
    // Both were offered the slot in an SMS the carrier accepted, and both pick it.
    for (const [c, phone] of [
      [one1, '+61491574118'],
      [two, '+61491574632'],
    ] as const)
      await replyOffering(
        t,
        c,
        phone,
        `reply:${c.conversation_id}`,
        'I can do Mon 30 Nov 9-11am. Does that suit?',
        [{ start: slot.slot_start, end: slot.slot_end }],
      );
    const book = (conversation_id: string) =>
      callWorkflow<{ booked: boolean; reason: string | null }>('tool-book-slot', {
        tenant_id: t,
        client_id: 'stringybark-plumbing',
        conversation_id,
        customer_text: 'Monday 9am works',
        ...slot,
      });
    const out = await Promise.all([book(one1.conversation_id), book(two.conversation_id)]);
    expect(out.filter((o) => o.booked)).toHaveLength(1);
    expect(out.find((o) => !o.booked)?.reason).toBe('slot_taken');
    expect(
      one<{ n: number }>(
        `SELECT count(*)::int AS n FROM bookings WHERE tenant_id = '${t}' AND status = 'confirmed'`,
      ).n,
    ).toBe(1);
    const appts = await admin(t, '/expect', { vendor: 'ghl', expect: { object: 'appointment' } });
    expect(appts.count).toBe(1);
  }, 120_000);

  it('booking: only a slot that was offered and that the customer picked is booked', async () => {
    const t = await tenantAt('race-book-offer', DEMO_CLOCK, tenants);
    const c = conversationFor(t, '+61491573087');
    const book = (slot_start: string, customer_text: string) =>
      callWorkflow<{ booked: boolean; reason: string | null; slot_end?: string }>('tool-book-slot', {
        tenant_id: t,
        client_id: 'stringybark-plumbing',
        conversation_id: c.conversation_id,
        customer_text,
        slot_start,
        slot_end: '2026-11-30T23:00:00+11:00', // a model-supplied end is ignored
      });
    // Never offered: refused even though the calendar has it free.
    expect(await book('2026-11-30T09:00:00+11:00', 'Monday 9am works')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    await replyOffering(t, c, '+61491573087', `reply:${t}-offer`, 'I can do Mon 30 Nov 7-9am or 9-11am.', [
      { start: '2026-11-30T07:00:00+11:00', end: '2026-11-30T09:00:00+11:00' },
      { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' },
    ]);
    // Offered, but the customer has not picked it.
    expect(await book('2026-11-30T09:00:00+11:00', 'what about Friday?')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    expect(await book('2026-11-30T09:00:00+11:00', 'the first one')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    expect(rows(`SELECT 1 FROM bookings WHERE tenant_id = '${t}'`)).toHaveLength(0);
    // Offered and picked: booked for the offered two hours, whatever end the request carried.
    const ok = await book('2026-11-30T09:00:00+11:00', 'the 9am one please');
    expect(ok).toMatchObject({ booked: true });
    expect(
      one<{ end: string }>(
        `SELECT to_char(slot_end AT TIME ZONE 'Australia/Melbourne', 'HH24:MI') AS end FROM bookings WHERE tenant_id = '${t}'`,
      ).end,
    ).toBe('11:00');
  }, 120_000);

  it('429: a rate-limited send waits, retries once and is sent once', async () => {
    const t = await tenantAt('race-429', DEMO_CLOCK, tenants);
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'POST /conversations/messages',
      sequence: [429],
      retry_after_s: 1,
    });
    const out = await callWorkflow<{ status: string }>('sub-send-sms', {
      tenant_id: t,
      client_id: 'stringybark-plumbing',
      contact_id: '',
      to: '+61491575254',
      body: 'Thanks, we have your message and will text back shortly.',
      purpose: 'conversational',
      conversation_id: '',
      business_key: `test:${t}:429`,
      source_workflow: 'test',
    });
    expect(out.status).toBe('sent');
    const sends = await carrierSends(t);
    expect(sends.map((r) => r.status)).toEqual(expect.arrayContaining([429]));
    expect(sends.filter((r) => r.status < 300)).toHaveLength(1);
    expect(events(t, 'vendor.retry').length).toBeGreaterThanOrEqual(1);
    expect(events(t, 'sms.sent')).toHaveLength(1);
  }, 90_000);

  it('ambiguous create: GHL creates the opportunity but the response is lost; the retry updates it', async () => {
    const t = await tenantAt('race-ambiguous', DEMO_CLOCK, tenants);
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'POST /opportunities/',
      sequence: [{ status: 504, after: true }],
    });
    const contact = conversationFor(t, '+61491575789');
    const out = await callWorkflow<{ opportunity_external_id: string | null }>('sub-crm-upsert-lead', {
      tenant_id: t,
      client_id: 'stringybark-plumbing',
      contact: { contact_id: contact.contact_id, phone_e164: '+61491575789', first_name: 'Test' },
      opportunity: {
        local_id: contact.conversation_id,
        name: 'Test - blocked drain',
        stage: 'booked',
        value_cents: 12900,
      },
      task: {},
      note: '',
      source: 'test',
    });
    expect(out.opportunity_external_id).toBeTruthy();
    const opps = await admin<AdminExpectation>(t, '/expect', {
      vendor: 'ghl',
      expect: { object: 'opportunity' },
    });
    expect(opps.count).toBe(1);
    expect(opps.matched[0]).toMatchObject({
      id: out.opportunity_external_id,
      pipelineStageId: 'stg-stringybark-booked',
    });
    expect(rows(`SELECT 1 FROM incidents WHERE tenant_id = '${t}'`)).toHaveLength(0);
  }, 90_000);

  it('Twilio adapter: a signed inbound SMS for the dental client is verified, answered via Twilio, and a tampered one refused', async () => {
    const t = await tenantAt('race-twilio', DEMO_CLOCK, tenants);
    const ok = await admin(t, '/deliver', {
      vendor: 'twilio',
      path: 'twilio/inbound-sms',
      fixture: 'twilio/inbound-sms.form',
    });
    expect(ok.status).toBe(200);
    const bad = await admin(t, '/deliver', {
      vendor: 'twilio',
      path: 'twilio/inbound-sms',
      fixture: 'twilio/inbound-sms.form',
      tamper: true,
    });
    expect(bad.status).toBe(401);
    // No recording exists for this text, so the agent's model call is refused and Sam sends the canned
    // reply and hands over to the front desk: the point here is the Twilio path, not the model.
    const sent = await eventually(
      () => events(t, 'sms.sent').find((e) => e.payload.to === '+61491572665'),
      40_000,
    );
    expect(sent?.payload.provider).toBe('twilio');
    expect(events(t, 'inbound.received').length).toBeGreaterThanOrEqual(1);
    expect(events(t, 'signature.rejected')).toHaveLength(1);
    const twilioSends = (await requestLog(t, 'twilio')).filter((r) => r.method === 'POST' && r.status < 300);
    expect(twilioSends).toHaveLength(1);
  }, 90_000);

  it('Error Trigger: a failed production execution opens one incident under the visitor tenant', async () => {
    const t = await tenantAt('race-error', DEMO_CLOCK, tenants);
    const since = new Date().toISOString();
    await admin(t, '/fault', {
      vendor: 'ghl',
      route: 'POST /contacts/upsert',
      sequence: [500, 500, 500, 500],
    });
    const contact = conversationFor(t, '+61491576398');
    await expect(
      callWorkflow('sub-crm-upsert-lead', {
        tenant_id: t,
        client_id: 'stringybark-plumbing',
        contact: { contact_id: contact.contact_id, phone_e164: '+61491576398' },
        opportunity: { local_id: contact.conversation_id, stage: 'new' },
        task: {},
        note: '',
        source: 'test',
      }),
    ).rejects.toThrow();
    const incidents = await eventually(() => {
      const found = rows<{ workflow_id: string; node: string; class: string }>(
        `SELECT workflow_id, node, class FROM incidents WHERE tenant_id = '${t}'`,
      );
      return found.length > 0 ? found : undefined;
    }, 30_000);
    expect(incidents).toHaveLength(1);
    expect(incidents[0]).toMatchObject({ workflow_id: 'sub-crm-upsert-lead' });
    // The incident came from the Error Trigger (an execution of ops-error-handler in mode `error`).
    const [errorRuns] = rows<{ n: number }>(
      `SELECT count(*)::int AS n FROM execution_entity WHERE "workflowId" = 'ops-error-handler' AND mode = 'error'
         AND "startedAt" >= '${since}'::timestamptz`,
      'n8n',
    );
    expect(errorRuns?.n).toBeGreaterThanOrEqual(1);
    expect(events(t, 'incident.opened')).toHaveLength(1);
  }, 90_000);
});
