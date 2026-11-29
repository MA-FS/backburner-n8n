// Send outcomes against a running stack (STACK_TESTS=1): what an unanswered or late attempt, or a claim without
// a deadline, does to a business key. Each test parks vendor requests at named holds (or makes them fail) so it lands inside the
// interval it names, and asserts on the carrier mock's own records as well as the message row.
//   STACK_TESTS=1 PORT_OFFSET=<n> npx vitest run tests/e2e/outcomes.test.ts
import { afterAll, describe, expect, it } from 'vitest';
import {
  admin,
  callWorkflow,
  drain,
  dropTenants,
  events,
  eventually,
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
  contactFor,
  deliverGhl,
  fault,
  ghlInbound,
  mailpitReceipts,
  parkedAt,
  release,
  SMTP_TENANT,
  sleep,
  tenantAt,
} from './helpers.js';

const CLOCK = '2026-11-28T10:00:00+11:00'; // Saturday 10:00 Melbourne, inside conversational hours
const IN_REACTIVATION_WINDOW = '2026-12-01T10:00:00+11:00'; // Tuesday 10:00
const past = () => new Date(Date.now() - 60_000).toISOString();
const emailOf = (contactId: string) =>
  one<{ email: string }>(`SELECT email FROM contacts WHERE contact_id = '${contactId}'`).email;
const emailRow = (outboxId: number) =>
  one<{ state: string; message_id: string; started_at: string | null }>(
    `SELECT m.dispatch_state AS state, m.message_id,
            (SELECT min(a.started_at) FROM send_attempts a WHERE a.message_id = m.message_id) AS started_at
     FROM messages m JOIN outbox o ON o.tenant_id = m.tenant_id AND o.business_key = m.business_key
     WHERE o.outbox_id = ${outboxId}`,
  );
const tenants: string[] = [];

const reply = (tenant: string, to: string, key: string, body: string) => ({
  tenant_id: tenant,
  client_id: 'stringybark-plumbing',
  contact_id: '',
  to,
  body,
  purpose: 'conversational',
  conversation_id: '',
  business_key: key,
  source_workflow: 'test',
});

const keyRow = (tenant: string, key: string) =>
  one<{ state: string; sid: string | null; token: string; until: string | null }>(
    `SELECT dispatch_state AS state, provider_sid AS sid, dispatch_token AS token, dispatch_until AS until
     FROM messages WHERE tenant_id = '${tenant}' AND business_key = '${key}'`,
  );

describe.skipIf(!stackUp)('send outcomes', () => {
  afterAll(() => {
    dropTenants(tenants);
  });

  it('a retry whose text changed is reconciled against the text the carrier was given, and not sent again', async () => {
    const t = await tenantAt('out-text', CLOCK, tenants);
    const to = '+61491571266';
    const key = `test:${t}:changed`;
    contactFor(t, to);
    // Attempt 1: the carrier takes the message but the answer is lost, and the lookup that follows fails too.
    await fault(t, 'ghl', 'POST /conversations/messages', [{ status: 504, after: true }]);
    await fault(t, 'ghl', 'GET /conversations/search', [503]);
    const first = await callWorkflow<{ status: string }>(
      'sub-send-sms',
      reply(t, to, key, 'Thanks, a plumber will text you a time shortly.'),
    );
    expect(first.status).toBe('unknown');
    expect(await carrierMessages(t, to)).toHaveLength(1);
    // The caller retries the same business key with reworded text (a re-drafted reply, an edited template).
    const second = await callWorkflow<{ status: string; provider_sid: string | null }>(
      'sub-send-sms',
      reply(t, to, key, 'Thanks! A plumber will text you shortly with a time.'),
    );
    const atCarrier = await carrierMessages(t, to);
    expect(atCarrier).toHaveLength(1); // the original only
    expect(second.status).toBe('sent');
    expect(second.provider_sid).toBe(atCarrier[0]?.id);
    expect(keyRow(t, key)).toMatchObject({ state: 'accepted', sid: atCarrier[0]?.id });
  }, 90_000);

  it('a late answer from an expired attempt cannot overwrite the newer claim that sent the message', async () => {
    const t = await tenantAt('out-late', CLOCK, tenants);
    const to = '+61491571572';
    const key = `test:${t}:late`;
    contactFor(t, to);
    const body = 'Thanks, we have your message and will text back shortly.';
    // Attempt A: the carrier answers 503 (nothing sent), and A's provider lookup is held at each step, so A's
    // "unknown" is written only after its 25 s deadline (each hold is released inside the 15 s client timeout).
    await fault(t, 'ghl', 'POST /conversations/messages', [{ status: 503, hold: 'a-send' }]);
    await fault(t, 'ghl', 'GET /conversations/search', [{ status: 503, hold: 'a-search' }]);
    await fault(t, 'ghl', 'GET /conversations/{conversationId}/messages', [{ status: 503, hold: 'a-fetch' }]);
    const a = callWorkflow<{ status: string }>('sub-send-sms', reply(t, to, key, body));
    await parkedAt(t, 'a-send');
    const dispatchedAt = Date.now();
    await release(t, 'a-send');
    await parkedAt(t, 'a-search');
    await sleep(Math.max(0, dispatchedAt + 12_000 - Date.now()));
    await release(t, 'a-search');
    await parkedAt(t, 'a-fetch');
    // A's deadline passes while its lookup is still out.
    await eventually(
      () => {
        const r = keyRow(t, key);
        return r.state === 'dispatching' && r.until !== null && Date.parse(r.until) < Date.now() - 300;
      },
      20_000,
      200,
    );
    // B finds the expired attempt, asks the provider (nothing arrived), takes the key over and sends.
    const b = await callWorkflow<{ status: string; provider_sid: string | null }>(
      'sub-send-sms',
      reply(t, to, key, body),
    );
    expect(b.status).toBe('sent');
    const sentByB = keyRow(t, key);
    expect(sentByB.state).toBe('accepted');
    // Now A's lookup fails, and its "unknown" arrives after B's acceptance.
    await release(t, 'a-fetch');
    const late = await a;
    expect(late.status).not.toBe('sent');
    expect(keyRow(t, key)).toMatchObject({ state: 'accepted', sid: b.provider_sid, token: sentByB.token });
    expect(await carrierMessages(t, to)).toHaveLength(1);
    expect((await carrierSends(t)).filter((r) => r.status < 300)).toHaveLength(1);
  }, 120_000);

  it('an old claim with no deadline is taken over, not left stuck', async () => {
    const t = await tenantAt('out-nodeadline', CLOCK, tenants);
    const to = '+61491571888';
    const key = `test:${t}:no-deadline`;
    // A claimed row whose deadline is cleared: the sender falls back to two minutes after creation.
    sql(`INSERT INTO messages (tenant_id, client_id, direction, channel, purpose, body, provider, status, author,
                               business_key, created_at)
         VALUES ('${t}', 'stringybark-plumbing', 'outbound', 'sms', 'conversational', 'queued long ago', 'ghl',
                 'queued', 'template', '${key}', now() - interval '10 minutes');
         UPDATE messages SET dispatch_state = 'claimed', dispatch_until = NULL
         WHERE tenant_id = '${t}' AND business_key = '${key}';`);
    expect(keyRow(t, key)).toMatchObject({ state: 'claimed', until: null });
    const out = await callWorkflow<{ status: string }>(
      'sub-send-sms',
      reply(t, to, key, 'Hi, just following up.'),
    );
    expect(out.status).toBe('sent');
    expect(await carrierMessages(t, to)).toHaveLength(1);
    expect(keyRow(t, key).state).toBe('accepted');
  }, 60_000);

  it('an accepted key is never downgraded by a failure recorded later for the same attempt', async () => {
    const t = await tenantAt('out-downgrade', CLOCK, tenants);
    const to = '+61491571990';
    const key = `test:${t}:downgrade`;
    const out = await callWorkflow<{ status: string; message_id: string }>(
      'sub-send-sms',
      reply(t, to, key, 'Thanks, we will be in touch.'),
    );
    expect(out.status).toBe('sent');
    // Every failure path settles through settle_dispatch with the attempt's own token; an accepted key ignores them.
    const tok = keyRow(t, key).token;
    for (const outcome of ['failed', 'rejected', 'unknown', 'retry_wait', 'released']) {
      const r = JSON.parse(
        sql(
          `SELECT settle_dispatch('${t}', '${out.message_id}'::uuid, '${tok}'::uuid, NULL, '${outcome}', NULL, 'late')::text;`,
        ),
      );
      expect(r).toMatchObject({ applied: false, state: 'accepted' });
    }
    expect(keyRow(t, key).state).toBe('accepted');
    expect(rows(`SELECT 1 FROM ledger WHERE tenant_id = '${t}' AND kind = 'send'`)).toHaveLength(1);
    await sleep(0);
  }, 60_000);

  it('SMTP takes the message but its acknowledgement is lost: unknown, never resent, and Mailpit has it once', async () => {
    const t = await tenantAt('out-smtp-lost', IN_REACTIVATION_WINDOW, tenants);
    // The relay hands the message to Mailpit, then drops the connection before the client hears "250".
    await fault(SMTP_TENANT, 'smtp', '*', [{ status: 0, after: true }]);
    const a = seedTouch(t, { phone: '+61491572033', state: 'VIC', due: past(), channel: 'email' });
    const to = emailOf(a.contact_id);
    await drain(t, IN_REACTIVATION_WINDOW);
    await settled(t);
    expect(await mailpitReceipts(to)).toHaveLength(1);
    expect(emailRow(a.outbox_id).state).toBe('unknown');
    expect(touch(a.outbox_id)).toMatchObject({ status: 'failed', hold_reason: 'outcome_unknown' });
    // Later drains do not send it again.
    await drain(t, IN_REACTIVATION_WINDOW);
    await drain(t, IN_REACTIVATION_WINDOW);
    expect(await mailpitReceipts(to)).toHaveLength(1);
    expect(rows(`SELECT 1 FROM incidents WHERE tenant_id = '${t}'`).length).toBeGreaterThanOrEqual(1);
  }, 120_000);

  it('a STOP while an email is in flight: it waits out that attempt, nothing new is authorised, the late answer is recorded', async () => {
    const t = await tenantAt('out-stop-email', IN_REACTIVATION_WINDOW, tenants);
    const phone = '+61491572547';
    // Mailpit takes the message, and the relay holds its acknowledgement until released.
    await fault(SMTP_TENANT, 'smtp', '*', [{ status: 250, after: true, hold: 'email-ack' }]);
    const a = seedTouch(t, { phone, state: 'VIC', due: past(), channel: 'email' });
    const to = emailOf(a.contact_id);
    const drained = drain(t, IN_REACTIVATION_WINDOW);
    await parkedAt(SMTP_TENANT, 'email-ack');
    const started = Date.parse(String(emailRow(a.outbox_id).started_at));
    expect(await mailpitReceipts(to)).toHaveLength(1);
    // The customer texts STOP while the email's answer is outstanding.
    const stopAt = Date.now();
    const stop = await deliverGhl(t, ghlInbound(t, 'stop-email', phone, 'STOP'));
    const ackedAt = Date.now();
    expect(stop.status).toBe(200);
    const sup = one<{ at: string }>(
      `SELECT created_at AS at FROM suppressions WHERE tenant_id = '${t}' AND contact_id = '${a.contact_id}' AND channel = 'all'`,
    );
    // The opt-out waited for the attempt until its 25 s deadline (not longer), then committed.
    expect(Date.parse(sup.at)).toBeGreaterThanOrEqual(started + 24_000);
    expect(ackedAt - stopAt).toBeLessThan(31_000);
    expect(Date.parse(sup.at)).toBeLessThan(started + 27_000);
    // After the STOP is stored no new attempt is authorised: a second email touch for the contact is refused.
    const b = seedTouch(t, { phone, state: 'VIC', due: past(), channel: 'email', sourceRef: `again-${t}` });
    await drain(t, IN_REACTIVATION_WINDOW);
    expect(touch(b.outbox_id).status).not.toBe('sent');
    expect(
      rows(`SELECT 1 FROM send_attempts sa JOIN messages m ON m.message_id = sa.message_id
                 WHERE m.tenant_id = '${t}' AND sa.started_at > '${sup.at}'::timestamptz`),
    ).toHaveLength(0);
    // The attempt already on the wire completes at the relay and its answer is recorded when it comes.
    await release(SMTP_TENANT, 'email-ack');
    await drained;
    await eventually(() => emailRow(a.outbox_id).state === 'accepted', 20_000);
    expect(await mailpitReceipts(to)).toHaveLength(1);
  }, 150_000);

  it("a Twilio delivery status bound to one client never changes another client's message", async () => {
    const t = await tenantAt('out-status-bind', CLOCK, tenants);
    const phone = '+61491573338';
    const contact = contactFor(t, phone);
    const sid = `SM${t.replace(/-/g, '').slice(-24)}`;
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider, provider_sid,
                               status, author, business_key)
         VALUES ('${t}', 'stringybark-plumbing', '${contact}', 'outbound', 'sms', 'conversational', 'plumbing reply',
                 'twilio', '${sid}', 'sent', 'agent', 'test:${t}:other-client');`);
    // Correctly signed and bound to the dental client (its account and number), naming the plumber's message.
    const raw = [
      'AccountSid=AC00000000000000000000000000000000',
      'ApiVersion=2010-04-01',
      'ErrorCode=21610',
      `From=${encodeURIComponent('+61491570110')}`,
      `MessageSid=${sid}`,
      'MessageStatus=undelivered',
      `SmsSid=${sid}`,
      'SmsStatus=undelivered',
      `To=${encodeURIComponent(phone)}`,
    ].join('&');
    const res = await admin(t, '/deliver', {
      vendor: 'twilio',
      path: 'twilio/message-status',
      raw,
      content_type: 'application/x-www-form-urlencoded',
    });
    expect(res.status).toBe(200);
    await sleep(1500);
    expect(
      one<{ status: string }>(
        `SELECT status FROM messages WHERE tenant_id = '${t}' AND provider_sid = '${sid}'`,
      ).status,
    ).toBe('sent');
    expect(
      rows(`SELECT 1 FROM suppressions WHERE tenant_id = '${t}' AND contact_id = '${contact}'`),
    ).toHaveLength(0);
    expect(events(t, 'sms.status')).toHaveLength(0);
  }, 60_000);

  it('a Twilio send carries StatusCallback, and the delivery report comes back to the message', async () => {
    const t = await tenantAt('out-status-cb', CLOCK, tenants);
    const to = '+61491573674';
    contactFor(t, to, 'quandong-street-dental');
    const out = await callWorkflow<{ status: string; provider_sid: string }>('sub-send-sms', {
      ...reply(t, to, `test:${t}:cb`, 'Thanks, the front desk will text you a time shortly.'),
      client_id: 'quandong-street-dental',
    });
    expect(out.status).toBe('sent');
    await eventually(
      () =>
        one<{ status: string }>(
          `SELECT status FROM messages WHERE tenant_id = '${t}' AND provider_sid = '${out.provider_sid}'`,
        ).status === 'delivered',
      20_000,
    );
    expect(events(t, 'sms.status').map((e) => e.payload.status)).toEqual(
      expect.arrayContaining(['delivered']),
    );
  }, 60_000);
});
