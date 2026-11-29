// Conversation turns and bookings against a running stack (STACK_TESTS=1). Turns: who owns a conversation's
// pending messages when a worker dies or a lease runs out mid-turn. Bookings: offers count only once the SMS
// that carried them was accepted by the carrier, and only the last such set, in the order it showed them.
// Tool loops: a model scripted (through the gateway's replay) to ask for the same slots again is told they are
// already answered; one that never stops ends at the iteration cap, and the customer is offered the slots its own
// lookup found (or, with no lookup, handed to a person).
// Every test drives the production webhooks and sub-workflows; holds on the LLM gateway park a turn inside its
// model call, so a test lands inside the interval it names.
//   STACK_TESTS=1 PORT_OFFSET=<n> npx vitest run tests/e2e/turns.test.ts
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { conversationHash } from '../../src/lib/conversation.js';
import {
  admin,
  callWorkflow,
  drain,
  dropTenants,
  events,
  eventually,
  OPS_TOKEN,
  one,
  ops,
  rows,
  SANDBOX,
  settled,
  sql,
  stackUp,
  touch,
} from '../support/stack.js';
import {
  carrierMessages,
  conversationFor,
  deliverGhl,
  fault,
  ghlInbound,
  LLM_TENANT,
  parkedAt,
  release,
  replyOffering,
  sleep,
  tenantAt,
} from './helpers.js';

const CLOCK = '2026-11-28T10:00:00+11:00'; // Saturday 10:00 Melbourne, inside conversational hours
const tenants: string[] = [];
const MON_9 = { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' };
const MON_11 = { start: '2026-11-30T11:00:00+11:00', end: '2026-11-30T13:00:00+11:00' };
const MON_1PM = { start: '2026-11-30T13:00:00+11:00', end: '2026-11-30T15:00:00+11:00' };
const TUE_9 = { start: '2026-12-01T09:00:00+11:00', end: '2026-12-01T11:00:00+11:00' };

/** Short quiet period and lease for the tenant, so a lease can run out inside a test. */
const fastTurns = (tenant: string, leaseSeconds = 10) =>
  sql(`UPDATE client_config SET limits = limits || '{"debounce_seconds": 1, "turn_lease_seconds": ${leaseSeconds}}'::jsonb
       WHERE tenant_id = '${tenant}';`);

const inboxRows = (tenant: string) =>
  rows<{ event_key: string; status: string; attempts: number }>(
    `SELECT event_key, status, attempts FROM inbox WHERE tenant_id = '${tenant}' ORDER BY inbox_id`,
  );

const conversationOf = (tenant: string, phone: string) =>
  one<{ conversation_id: string; contact_id: string; turn_count: number }>(
    `SELECT v.conversation_id, v.contact_id, v.turn_count FROM conversations v JOIN contacts c USING (contact_id)
     WHERE v.tenant_id = '${tenant}' AND c.phone_e164 = '${phone}'`,
  );

const book = (tenant: string, conversationId: string, slot: { start: string; end: string }, text: string) =>
  callWorkflow<{ booked: boolean; reason: string | null; detail?: string }>('tool-book-slot', {
    tenant_id: tenant,
    client_id: 'stringybark-plumbing',
    conversation_id: conversationId,
    customer_text: text,
    slot_start: slot.start,
    slot_end: '2026-11-30T23:00:00+11:00', // a model-supplied end is ignored
  });

describe.skipIf(!stackUp)('conversation turns', () => {
  afterAll(async () => {
    dropTenants(tenants);
    await admin(LLM_TENANT, '/faults', {}, 'DELETE').catch(() => {});
  });

  it('a batch whose worker died is answered by recovery even after a newer message was answered', async () => {
    const t = await tenantAt('turn-dead', CLOCK, tenants);
    fastTurns(t);
    const phone = '+61491574820';
    // Message A was stored and acknowledged, then a turn claimed it (A's inbox row and the conversation under
    // one token) and its worker died: these rows are what that leaves behind.
    const c = conversationFor(t, phone, 'new');
    const dead = 'aaaaaaaa-0000-4000-8000-000000000001';
    sql(`INSERT INTO messages (tenant_id, client_id, conversation_id, contact_id, direction, channel, body, provider,
                               provider_sid, status, author, created_at)
         VALUES ('${t}', 'stringybark-plumbing', '${c.conversation_id}', '${c.contact_id}', 'inbound', 'sms',
                 'Hi, can someone look at a leaking tap in Coburg?', 'ghl', '${t}-a', 'received', 'customer',
                 now() - interval '1 minute');
         INSERT INTO inbox (tenant_id, client_id, source, event_type, event_key, raw_digest, payload, status, attempts,
                            lease_until, lease_token, received_at)
         VALUES ('${t}', 'stringybark-plumbing', 'ghl', 'InboundMessage', '${t}-a', 'test', '{}'::jsonb, 'processing', 1,
                 now() + interval '30 seconds', '${dead}', now() - interval '1 minute');
         UPDATE conversations SET lock_token = '${dead}', locked_until = now() + interval '10 seconds'
         WHERE conversation_id = '${c.conversation_id}';`);
    const answeredBefore = (await carrierMessages(t, phone)).length;
    // Message B arrives and is answered (after the conversation's lease ran out) while A is still leased.
    const b = await deliverGhl(t, ghlInbound(t, 'b', phone, 'Also the hot water is lukewarm'));
    expect(b.status).toBe(200);
    await eventually(() => inboxRows(t).find((r) => r.event_key === `${t}-b`)?.status === 'done', 60_000);
    // A's lease runs out; the sweep re-queues it and a recovery turn answers it although B is newer.
    await eventually(
      () =>
        one<{
          n: number;
        }>(`SELECT count(*)::int AS n FROM inbox WHERE tenant_id = '${t}' AND lease_until < now()
                                 AND event_key = '${t}-a'`).n === 1,
      30_000,
      250,
    );
    await ops('ops/inbox-sweep', t, { grace_seconds: 0 });
    await eventually(() => inboxRows(t).every((r) => r.status === 'done'), 60_000);
    const aRow = inboxRows(t).find((r) => r.event_key === `${t}-a`);
    expect(aRow).toMatchObject({ status: 'done' });
    expect(aRow?.attempts).toBeGreaterThanOrEqual(2);
    expect(events(t, 'inbound.recovered').length).toBeGreaterThanOrEqual(1);
    // B's turn and then A's recovery turn both ran. B's turn handed the conversation to a person (no recorded
    // model answer for this text), so the recovery turn ends without texting again: one SMS at the carrier.
    expect(events(t, 'agent.turn_started')).toHaveLength(2);
    expect(events(t, 'agent.turn_skipped').map((e) => e.payload.reason ?? e.summary)).toHaveLength(1);
    expect((await carrierMessages(t, phone)).length).toBe(answeredBefore + 1);
  }, 180_000);

  it('a turn whose lease runs out during the model call stops: the new owner answers once, the stale turn sends and saves nothing', async () => {
    const t = await tenantAt('turn-expired', CLOCK, tenants);
    fastTurns(t, 8);
    const phone = '+61491575146';
    // A's turn parks inside its model call.
    await fault(LLM_TENANT, 'anthropic', '*', [{ status: 200, hold: 'stale-model' }]);
    await deliverGhl(t, ghlInbound(t, 'a', phone, 'Hi, our shower drain is slow, can you help?'));
    await parkedAt(LLM_TENANT, 'stale-model', 30_000);
    const conv = conversationOf(t, phone);
    const firstToken = one<{ token: string }>(
      `SELECT lock_token AS token FROM conversations WHERE conversation_id = '${conv.conversation_id}'`,
    ).token;
    // Its lease runs out while it waits; B arrives, and B's turn takes the conversation with A's message.
    await eventually(
      () =>
        one<{ n: number }>(`SELECT count(*)::int AS n FROM conversations
                                 WHERE conversation_id = '${conv.conversation_id}' AND locked_until < now()`)
          .n === 1,
      20_000,
      250,
    );
    await deliverGhl(t, ghlInbound(t, 'b', phone, 'It is in Brunswick'));
    await eventually(() => inboxRows(t).every((r) => r.status === 'done'), 60_000);
    const owner = one<{ token: string | null }>(
      `SELECT lock_token AS token FROM conversations WHERE conversation_id = '${conv.conversation_id}'`,
    );
    expect(owner.token).not.toBe(firstToken);
    const afterNewOwner = {
      sms: (await carrierMessages(t, phone)).length,
      turns: conversationOf(t, phone).turn_count,
      tasks: (await admin(t, '/expect', { vendor: 'ghl', expect: { object: 'task' } })).count as number,
    };
    expect(afterNewOwner.sms).toBe(1);
    // The stale turn's model call now returns. It finds another owner and stops.
    await release(LLM_TENANT, 'stale-model');
    await eventually(() => events(t, 'agent.turn_superseded').length === 1, 30_000);
    await sleep(3000);
    expect((await carrierMessages(t, phone)).length).toBe(afterNewOwner.sms);
    expect(conversationOf(t, phone).turn_count).toBe(afterNewOwner.turns);
    expect((await admin(t, '/expect', { vendor: 'ghl', expect: { object: 'task' } })).count).toBe(
      afterNewOwner.tasks,
    );
    expect(inboxRows(t).every((r) => r.status === 'done')).toBe(true);
  }, 150_000);
});

describe.skipIf(!stackUp)('bookings against offers the customer received', () => {
  afterAll(() => {
    dropTenants(tenants);
  });

  it('resolves "the first one" against the last SMS the customer received, in its order', async () => {
    const t = await tenantAt('book-latest', CLOCK, tenants);
    const phone = '+61491576027';
    const c = conversationFor(t, phone);
    const first = await replyOffering(
      t,
      c,
      phone,
      `reply:${t}-1`,
      'I can do Mon 30 Nov 9-11am or 11am-1pm.',
      [MON_9, MON_11],
    );
    expect(first.status).toBe('sent');
    const second = await replyOffering(
      t,
      c,
      phone,
      `reply:${t}-2`,
      'Sorry, those just went. I have Tue 1 Dec 9-11am or Mon 30 Nov 1-3pm.',
      [TUE_9, MON_1PM],
    );
    expect(second.status).toBe('sent');
    // The first time of the earlier SMS is no longer on offer.
    expect(await book(t, c.conversation_id, MON_9, 'the first one')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    // "The second one" of the latest SMS is Mon 1-3pm, whatever the calendar order.
    expect(await book(t, c.conversation_id, TUE_9, 'the second one')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    expect(await book(t, c.conversation_id, MON_1PM, 'the second one')).toMatchObject({ booked: true });
    expect(
      one<{ end: string }>(
        `SELECT to_char(slot_end AT TIME ZONE 'Australia/Melbourne', 'HH24:MI') AS end FROM bookings WHERE tenant_id = '${t}'`,
      ).end,
    ).toBe('15:00');
  }, 120_000);

  it('offers in an SMS that was never sent do not count; a held reply counts once the drain sends it', async () => {
    const t = await tenantAt('book-unsent', '2026-11-28T22:30:00+11:00', tenants);
    const phone = '+61491576543';
    const c = conversationFor(t, phone);
    const held = await replyOffering(
      t,
      c,
      phone,
      `reply:${t}-held`,
      'I can do Mon 30 Nov 9-11am. Does that suit?',
      [MON_9],
    );
    expect(held.status).toBe('held');
    expect(await carrierMessages(t, phone)).toHaveLength(0);
    // The customer cannot have chosen a time from an SMS they never got.
    expect(await book(t, c.conversation_id, MON_9, 'yes please')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    // The drain sends the held reply when the window opens: now its offer counts.
    const queued = one<{ outbox_id: number; due_at: string }>(
      `SELECT outbox_id, due_at FROM outbox WHERE tenant_id = '${t}' AND business_key = 'reply:${t}-held'`,
    );
    await drain(t, new Date(Date.parse(queued.due_at) + 60_000).toISOString());
    await settled(t);
    expect(touch(queued.outbox_id).status).toBe('sent');
    expect(await carrierMessages(t, phone)).toHaveLength(1);
    expect(await book(t, c.conversation_id, MON_9, 'yes please')).toMatchObject({ booked: true });

    // A reply that was blocked (the contact opted out) never makes its offers count.
    const phone2 = '+61491576872';
    const c2 = conversationFor(t, phone2);
    sql(`INSERT INTO suppressions (tenant_id, client_id, contact_id, channel, reason)
         VALUES ('${t}', 'stringybark-plumbing', '${c2.contact_id}', 'all', 'opt_out');`);
    const blocked = await replyOffering(t, c2, phone2, `reply:${t}-blocked`, 'I can do Tue 1 Dec 9-11am.', [
      TUE_9,
    ]);
    expect(blocked.status).toBe('blocked');
    expect(await book(t, c2.conversation_id, TUE_9, 'yes')).toMatchObject({
      booked: false,
      reason: 'not_offered',
    });
    expect(
      rows(`SELECT 1 FROM bookings WHERE tenant_id = '${t}' AND conversation_id = '${c2.conversation_id}'`),
    ).toHaveLength(0);
  }, 120_000);

  it('a refusal, a question or an ambiguous reply never books', async () => {
    const t = await tenantAt('book-refuse', CLOCK, tenants);
    const phone = '+61491577221';
    const c = conversationFor(t, phone);
    await replyOffering(t, c, phone, `reply:${t}-1`, 'I can do Mon 30 Nov 9-11am or Tue 1 Dec 9-11am.', [
      MON_9,
      TUE_9,
    ]);
    for (const text of ['Monday at 9am does not work', 'is Monday 9am still free?', '9am works', 'neither']) {
      expect(await book(t, c.conversation_id, MON_9, text), text).toMatchObject({
        booked: false,
        reason: 'not_offered',
      });
    }
    expect(rows(`SELECT 1 FROM bookings WHERE tenant_id = '${t}'`)).toHaveLength(0);
    expect(await book(t, c.conversation_id, MON_9, 'Monday 9am works')).toMatchObject({ booked: true });
  }, 120_000);
});

/** A model answer for the scripted conversations below, as the Messages API returns it. */
const modelAnswer = (content: unknown[], stop: 'tool_use' | 'end_turn') => ({
  model: 'claude-sonnet-5-5',
  type: 'message',
  role: 'assistant',
  content,
  stop_reason: stop,
  usage: { input_tokens: 0, output_tokens: 0 },
});
const askSlots = (step: number, dateFrom = '2026-11-30', dateTo = '2026-12-02') => ({
  type: 'tool_use',
  id: `toolu_loop${step}`,
  name: 'check_availability',
  input: { date_from: dateFrom, date_to: dateTo },
});
const bookSlot = (slot: { start: string; end: string }) => ({
  type: 'tool_use',
  id: 'toolu_book',
  name: 'book_slot',
  input: { slot_start: slot.start, slot_end: slot.end },
});
const replyText = (reply: string) => ({ type: 'text', text: JSON.stringify({ reply, fields: {} }) });
/** A model that asks for the same slots on every step, past the turn's six-call cap. */
const loop = (dateFrom?: string, dateTo?: string) =>
  Array.from({ length: 8 }, (_, step) => modelAnswer([askSlots(step, dateFrom, dateTo)], 'tool_use'));

/** A conversation the agent has already qualified: what an earlier turn stored for it. */
function qualifiedConversation(
  tenant: string,
  phone: string,
  fields: Record<string, unknown>,
  stage = 'qualifying',
) {
  const c = conversationFor(tenant, phone, stage);
  sql(`UPDATE conversations SET fields = '${JSON.stringify(fields)}'::jsonb, turn_count = 1
       WHERE conversation_id = '${c.conversation_id}';`);
  return c;
}
const COBURG_TAP = {
  job_type: 'dripping tap',
  suburb: 'Coburg',
  in_service_area: true,
  owner_or_tenant: 'owner',
  preferred_time: 'Monday',
};

/** Appointments already in the service calendar, so the free-slots answer is what a test needs. */
const bookOut = (tenant: string, starts: string[]) =>
  admin(tenant, '/seed', {
    ghl: {
      appointment: starts.map((start, i) => ({
        id: `appt-taken-${i}`,
        calendarId: 'cal-stringybark-service',
        startTime: start,
        endTime: new Date(Date.parse(start) + 2 * 3_600_000).toISOString(),
        appointmentStatus: 'confirmed',
      })),
    },
  });

/** The slots of the conversation's latest offer set the carrier accepted, in the order the SMS named them. */
const acceptedOffer = (conversationId: string) =>
  rows<{ start: string }>(
    `SELECT to_char(o.slot_start AT TIME ZONE 'Australia/Melbourne', 'YYYY-MM-DD HH24:MI') AS start
       FROM slot_offers o
      WHERE o.offer_set_id = (SELECT s.offer_set_id FROM offer_sets s
                               WHERE s.conversation_id = '${conversationId}' AND s.status = 'accepted'
                               ORDER BY s.accepted_at DESC, s.offer_set_id DESC LIMIT 1)
      ORDER BY o.position`,
  ).map((r) => r.start);

/** The stage of each opportunity the GHL mock holds for the tenant, and the stage the console last recorded. */
async function crmStage(tenant: string) {
  const res = await fetch(
    `${SANDBOX}/vendors/ghl/opportunities/search?location_id=loc-stringybark-demo&status=all`,
    {
      headers: {
        authorization: `Bearer ${process.env.GHL_TOKEN ?? 'ghl-local-private-integration-token'}`,
        version: '2021-07-28',
        'x-backburner-tenant': tenant,
      },
    },
  );
  const body = (await res.json()) as { opportunities: Array<{ pipelineStageId: string }> };
  return {
    crm: body.opportunities.map((o) => o.pipelineStageId),
    recorded: (events(tenant, 'crm.opportunity_upserted').at(-1)?.payload as { stage?: string } | undefined)
      ?.stage,
  };
}
const BOOKED_IN_CRM = { crm: ['stg-stringybark-booked'], recorded: 'booked' };

describe.skipIf(!stackUp)('a model that keeps calling the same tool', () => {
  // Scripted conversations, replayed by the gateway like any recording, for as long as this suite runs.
  const dir = join(import.meta.dirname, `../../fixtures/llm/.tool-loop-${Date.now().toString(36)}`);
  const reload = () =>
    fetch(`${SANDBOX}/llm/_debug/reload`, {
      method: 'POST',
      headers: { 'x-backburner-ops-token': OPS_TOKEN },
    });
  /** Records the model's answers for one turn of the conversation that starts with `text`. */
  async function script(text: string, answers: ReturnType<typeof modelAnswer>[], turn = 1) {
    mkdirSync(dir, { recursive: true });
    const conversation = conversationHash(text);
    for (const [step, response] of answers.entries())
      writeFileSync(
        join(dir, `${conversation}-t${turn}-s${step}.json`),
        JSON.stringify({
          key: `plumbing@1/${conversation}/t${turn}/s${step}`,
          description: 'scripted tool loop',
          response,
        }),
      );
    expect((await reload()).ok).toBe(true);
  }
  const loopTenants: string[] = [];
  afterAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    await reload();
    dropTenants(loopTenants);
  });
  const availability = (t: string) =>
    events(t, 'tool.check_availability').map((e) => (e.payload as { repeat?: boolean }).repeat);

  it('says the slots are the same only when an earlier answer this turn was the same', async () => {
    const t = await tenantAt('loop', CLOCK, loopTenants);
    type Answer = { slots: unknown[]; note?: string; already_answered?: string };
    const ask = (turn: string) =>
      callWorkflow<Answer>('tool-check-availability', {
        tenant_id: t,
        client_id: 'stringybark-plumbing',
        date_from: '2026-11-30',
        date_to: '2026-12-02',
        turn_execution: turn,
      });
    const first = await ask('turn-1');
    expect(first.slots.length).toBeGreaterThan(0);
    expect(first.already_answered).toBeUndefined();
    expect(await ask('turn-1')).toEqual({
      ...first,
      already_answered: expect.stringContaining('same slots'),
    });
    // The calendar fails every try of the next call: an error, never "the same slots".
    await fault(t, 'ghl', 'GET /calendars/{calendarId}/free-slots', [500, 500, 500]);
    const failed = await ask('turn-1');
    expect(failed).toMatchObject({ slots: [], note: 'calendar_unavailable' });
    expect(failed.already_answered).toBeUndefined();
    // Business time moves past Monday morning: a changed answer is a fresh one.
    await admin(t, '/clock', { now: '2026-11-30T12:00:00+11:00' });
    const changed = await ask('turn-1');
    expect(changed.slots).not.toEqual(first.slots);
    expect(changed.already_answered).toBeUndefined();
    // Another turn's identical answer is not this turn's.
    expect((await ask('turn-2')).already_answered).toBeUndefined();
  }, 120_000);

  it('is told the slots are already answered, and a model that heeds it replies', async () => {
    const text = `Dripping tap in Coburg, can someone come? (${Date.now()})`;
    const reply = JSON.stringify({
      reply: 'Thanks. Do you own the place or rent it?',
      fields: { suburb: 'Coburg' },
    });
    await script(text, [
      modelAnswer([askSlots(0)], 'tool_use'),
      modelAnswer([askSlots(1)], 'tool_use'),
      modelAnswer([{ type: 'text', text: reply }], 'end_turn'),
    ]);
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    const phone = '+61491570991';
    await deliverGhl(t, ghlInbound(t, 'loop-a', phone, text));
    await eventually(() => events(t, 'sms.sent').length > 0, 60_000);
    expect(availability(t)).toEqual([false, true]);
    // The model saw the first answer as it always is, and the second with the note.
    const results = rows<{ content: string }>(
      `SELECT message->>'content' AS content FROM agent_chat_memory
        WHERE session_id LIKE '${t}:%' AND message->>'type' = 'tool' ORDER BY id`,
    ).map((r) => r.content);
    expect(results).toHaveLength(2);
    expect(results[0]).not.toContain('already_answered');
    expect(results[1]).toContain('reply to the customer now');
    expect(events(t, 'guard.handoff')).toEqual([]);
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(
      'Thanks. Do you own the place or rent it?',
    );
  }, 120_000);

  it('offers a qualified booking the slots its own lookup found when the model never stops, and the next turn books one', async () => {
    const text = `I own it, and Monday afternoon still suits (${Date.now()})`;
    await script(text, loop());
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    const phone = '+61491570992';
    // An earlier turn learnt the job and a served suburb.
    qualifiedConversation(t, phone, {
      job_type: 'running toilet',
      suburb: 'Fitzroy North',
      in_service_area: true,
    });
    await deliverGhl(t, ghlInbound(t, 'loop-b', phone, text));
    await eventually(() => events(t, 'sms.sent').length > 0, 90_000);
    // Six model calls (the cap), each asking again; every repeat was told it was answered.
    expect(availability(t)).toEqual([false, true, true, true, true, true]);
    // The reply is the pack's template over this turn's calendar answer, Monday afternoon first.
    const offer = 'Thanks. I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free. Which suits you?';
    expect(events(t, 'guard.slot_offer')).toEqual([
      expect.objectContaining({ payload: expect.objectContaining({ cause: 'agent_failed' }) }),
    ]);
    expect(events(t, 'guard.handoff')).toEqual([]);
    expect(events(t, 'tool.handoff')).toEqual([]);
    expect(events(t, 'sms.sent')).toHaveLength(1);
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(offer);
    const c = conversationOf(t, phone);
    expect(
      one<{ stage: string; owner: string | null }>(
        `SELECT stage, owner FROM conversations WHERE conversation_id = '${c.conversation_id}'`,
      ),
    ).toEqual({ stage: 'offering_slots', owner: null });
    // The turn left no memory of its own, so the customer's text and the offer are stored for the next turn.
    const memory = rows<{ type: string; content: string }>(
      `SELECT message->>'type' AS type, message->>'content' AS content FROM agent_chat_memory
        WHERE session_id = '${t}:${c.conversation_id}' ORDER BY id`,
    );
    expect(memory).toEqual([
      { type: 'human', content: text },
      { type: 'ai', content: JSON.stringify({ reply: offer, fields: {} }) },
    ]);
    // Next turn: the customer picks the first offered slot and the model books it.
    const pick = 'The first one please';
    await script(
      text,
      [
        modelAnswer(
          [
            {
              type: 'tool_use',
              id: 'toolu_book',
              name: 'book_slot',
              input: { slot_start: MON_1PM.start, slot_end: MON_1PM.end },
            },
          ],
          'tool_use',
        ),
        modelAnswer(
          [
            {
              type: 'text',
              text: JSON.stringify({ reply: "You're booked in for Mon 30 Nov, 1-3pm.", fields: {} }),
            },
          ],
          'end_turn',
        ),
      ],
      2,
    );
    await deliverGhl(t, ghlInbound(t, 'loop-b2', phone, pick));
    await eventually(() => events(t, 'sms.sent').length > 1, 60_000);
    expect(events(t, 'booking.created')).toHaveLength(1);
    expect(
      one<{ start: string }>(
        `SELECT to_char(slot_start AT TIME ZONE 'Australia/Melbourne', 'YYYY-MM-DD HH24:MI') AS start FROM bookings
        WHERE tenant_id = '${t}' AND status = 'confirmed'`,
      ),
    ).toEqual({ start: '2026-11-30 13:00' });
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(
      "You're booked in for Mon 30 Nov, 1-3pm.",
    );
  }, 180_000);

  it('stores the offer as the slots the template named, so "the second one" is the second of those', async () => {
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    // Free in the calendar from Mon 30 Nov to Mon 7 Dec: Mon 30 Nov 9am, 11am and 1pm, then all of Mon 7 Dec.
    const day = (date: string, h: number) => `2026-${date}T${String(h).padStart(2, '0')}:00:00+11:00`;
    await bookOut(t, [
      day('11-30', 7),
      day('11-30', 15),
      ...['12-01', '12-02', '12-03', '12-04'].flatMap((d) => [7, 9, 11, 13, 15].map((h) => day(d, h))),
    ]);
    const phone = '+61491570995';
    const c = qualifiedConversation(t, phone, COBURG_TAP);
    const text = `Monday is best (${Date.now()})`;
    await script(text, loop('2026-11-30', '2026-12-07'));
    await deliverGhl(t, ghlInbound(t, 'loop-e', phone, text));
    await eventually(() => events(t, 'sms.sent').length > 0, 90_000);
    const offer =
      'Thanks. I have Mon 30 Nov, 9-11am, Mon 30 Nov, 11am-1pm or Mon 30 Nov, 1-3pm free. Which suits you?';
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(offer);
    // The calendar answer also had all of Mon 7 Dec, which the SMS never named.
    expect(acceptedOffer(c.conversation_id)).toEqual([
      '2026-11-30 09:00',
      '2026-11-30 11:00',
      '2026-11-30 13:00',
    ]);
    await script(
      text,
      [
        modelAnswer([bookSlot(MON_11)], 'tool_use'),
        modelAnswer([replyText("You're booked in for Mon 30 Nov, 11am-1pm.")], 'end_turn'),
      ],
      2,
    );
    await deliverGhl(t, ghlInbound(t, 'loop-e2', phone, 'The second one please'));
    await eventually(() => events(t, 'sms.sent').length > 1, 60_000);
    expect(
      rows<{ start: string }>(
        `SELECT to_char(slot_start AT TIME ZONE 'Australia/Melbourne', 'YYYY-MM-DD HH24:MI') AS start
           FROM bookings WHERE tenant_id = '${t}' AND status = 'confirmed'`,
      ),
    ).toEqual([{ start: '2026-11-30 11:00' }]);
  }, 180_000);

  it('stores a model reply\'s offer as the slots it names on the dates it names, so "the second one" is the second of those', async () => {
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    // Free from Mon 30 Nov to Mon 7 Dec: Mon 30 Nov 9am, 11am and 1pm, then all of Mon 7 Dec.
    const day = (date: string, h: number) => `2026-${date}T${String(h).padStart(2, '0')}:00:00+11:00`;
    await bookOut(t, [
      day('11-30', 7),
      day('11-30', 15),
      ...['12-01', '12-02', '12-03', '12-04'].flatMap((d) => [7, 9, 11, 13, 15].map((h) => day(d, h))),
    ]);
    const phone = '+61491570997';
    const c = qualifiedConversation(t, phone, COBURG_TAP);
    const text = `Monday suits me (${Date.now()})`;
    // One lookup and an ordinary, correctly dated reply: no cap, no template.
    const offer = 'I have Mon 30 Nov, 9-11am, 11am-1pm or 1-3pm free. Which suits?';
    await script(text, [
      modelAnswer([askSlots(0, '2026-11-30', '2026-12-07')], 'tool_use'),
      modelAnswer([replyText(offer)], 'end_turn'),
    ]);
    await deliverGhl(t, ghlInbound(t, 'loop-f', phone, text));
    await eventually(() => events(t, 'sms.sent').length > 0, 90_000);
    expect(events(t, 'guard.slot_offer')).toEqual([]);
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(offer);
    // The lookup also found Mon 7 Dec at each of these times, which the SMS never named.
    expect(acceptedOffer(c.conversation_id)).toEqual([
      '2026-11-30 09:00',
      '2026-11-30 11:00',
      '2026-11-30 13:00',
    ]);
    await script(
      text,
      [
        modelAnswer([bookSlot(MON_11)], 'tool_use'),
        modelAnswer([replyText("You're booked in for Mon 30 Nov, 11am-1pm.")], 'end_turn'),
      ],
      2,
    );
    await deliverGhl(t, ghlInbound(t, 'loop-f2', phone, 'The second one please'));
    await eventually(() => events(t, 'sms.sent').length > 1, 60_000);
    expect(
      rows<{ start: string }>(
        `SELECT to_char(slot_start AT TIME ZONE 'Australia/Melbourne', 'YYYY-MM-DD HH24:MI') AS start
           FROM bookings WHERE tenant_id = '${t}' AND status = 'confirmed'`,
      ),
    ).toEqual([{ start: '2026-11-30 11:00' }]);
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(
      "You're booked in for Mon 30 Nov, 11am-1pm.",
    );
  }, 180_000);

  it('offers only slots inside a clock bound the customer gives, and hands off when none fits', async () => {
    const MON_3PM = { start: '2026-11-30T15:00:00+11:00', end: '2026-11-30T17:00:00+11:00' };
    const run = async (name: string, text: string, taken: string[]) => {
      const tagged = `${text} (${name} ${Date.now()})`;
      await script(tagged, loop());
      const t = await tenantAt('loop', CLOCK, loopTenants);
      fastTurns(t);
      if (taken.length) await bookOut(t, taken);
      const phone = `+614915760${String(loopTenants.length).padStart(2, '0')}`;
      await deliverGhl(t, ghlInbound(t, `loop-bound-${name}`, phone, tagged));
      await eventually(() => events(t, 'sms.sent').length > 0, 90_000);
      return { t, sent: JSON.stringify(await carrierMessages(t, phone)) };
    };
    const text = 'Leaking tap in Coburg. Monday only at or after 3pm, please.';
    // Monday 3pm is taken: 1-3pm starts before the bound, and the customer can only do Monday.
    const none = await run('taken', text, [MON_3PM.start]);
    expect.soft(events(none.t, 'guard.slot_offer')).toEqual([]);
    expect.soft(events(none.t, 'guard.handoff')).toHaveLength(1);
    expect.soft(none.sent).not.toContain('1-3pm');
    expect.soft(none.sent).toContain("Thanks, I'll get someone from the team to give you a call shortly.");
    // Monday 3pm is free: it is the one slot offered.
    const free = await run('free', text, []);
    expect.soft(events(free.t, 'guard.slot_offer')).toHaveLength(1);
    expect.soft(free.sent).toContain('Thanks. I have Mon 30 Nov, 3-5pm free. Which suits you?');
    // An upper bound holds the whole arrival window inside it.
    const early = await run('early', 'Leaking tap in Coburg. Monday, no later than 11am please.', []);
    expect
      .soft(early.sent)
      .toContain('Thanks. I have Mon 30 Nov, 7-9am or Mon 30 Nov, 9-11am free. Which suits you?');
  }, 360_000);

  it('offers slots to a first text that names the job, a served suburb and when suits, when the model never stops', async () => {
    const text = `Toilet cistern keeps filling. I'm in Thornbury, owner. Earliest you can do? (${Date.now()})`;
    await script(text, loop());
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    const phone = '+61491570996';
    await deliverGhl(t, ghlInbound(t, 'loop-first', phone, text));
    await eventually(() => events(t, 'sms.sent').length > 0, 90_000);
    expect(events(t, 'guard.slot_offer')).toHaveLength(1);
    expect(events(t, 'guard.handoff')).toEqual([]);
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(
      'Thanks. I have Mon 30 Nov, 7-9am, Mon 30 Nov, 9-11am or Mon 30 Nov, 11am-1pm free. Which suits you?',
    );
  }, 120_000);

  it('hands a model that never stops to a person unless the conversation is a qualified booking in progress', async () => {
    const canned = "Thanks, I'll get someone from the team to give you a call shortly.";
    const cases: Array<{
      name: string;
      text: string;
      setup?: (t: string, phone: string) => void;
      first?: unknown[];
    }> = [
      // Outside the service area, told in the first text and stored by an earlier turn.
      { name: 'out of area, first text', text: 'Running toilet in Werribee. I own it, Monday afternoon?' },
      // The served suburb is named only to be corrected, in a first text and over a stored served suburb.
      {
        name: 'corrected suburb, first text',
        text: 'The leaking tap is in Werribee, not Coburg. Monday arvo?',
      },
      {
        name: 'corrected suburb, stored',
        text: 'The leaking tap is in Werribee, not Coburg. Monday arvo?',
        setup: (t, phone) => qualifiedConversation(t, phone, COBURG_TAP),
      },
      {
        name: 'out of area, stored',
        text: 'Monday afternoon please',
        setup: (t, phone) =>
          qualifiedConversation(t, phone, { ...COBURG_TAP, suburb: 'Werribee', in_service_area: false }),
      },
      // Not a job at all.
      { name: 'off topic', text: 'What is a good recipe for lamingtons?' },
      // Already booked in an earlier turn: a change or a question about it is for a person.
      {
        name: 'booked earlier',
        text: 'Can we make it Tuesday instead?',
        setup: (t, phone) => {
          const c = qualifiedConversation(t, phone, COBURG_TAP, 'booked');
          sql(`INSERT INTO bookings (tenant_id, client_id, conversation_id, contact_id, calendar_id, slot_start, slot_end,
                                     idempotency_key, status)
               VALUES ('${t}', 'stringybark-plumbing', '${c.conversation_id}', '${c.contact_id}', 'cal-stringybark-service',
                       '${MON_9.start}', '${MON_9.end}', 'earlier-turn', 'confirmed');`);
        },
      },
      // The customer asked for a person, and the model looped on the calendar instead.
      {
        name: 'person asked for',
        text: 'Monday afternoon is fine, but can I talk to a real person first?',
        setup: (t, phone) => qualifiedConversation(t, phone, COBURG_TAP),
      },
      // The model asked for a person (refused: no real summary) before it looped on the calendar.
      {
        name: 'escalation asked',
        text: 'Monday is fine, though the downstairs light fitting is dripping now',
        setup: (t, phone) => qualifiedConversation(t, phone, COBURG_TAP),
        first: [
          {
            type: 'tool_use',
            id: 'toolu_urgent',
            name: 'handoff',
            input: { reason: 'possible_emergency', summary: 'urgent' },
          },
        ],
      },
    ];
    for (const [i, k] of cases.entries()) {
      const text = `${k.text} (${Date.now()}-${i})`;
      await script(text, [...(k.first ? [modelAnswer(k.first, 'tool_use')] : []), ...loop()].slice(0, 8));
      const t = await tenantAt('loop', CLOCK, loopTenants);
      fastTurns(t);
      const phone = `+6149157${String(1000 + i).padStart(4, '0')}`;
      k.setup?.(t, phone);
      await deliverGhl(t, ghlInbound(t, `loop-q${i}`, phone, text));
      await eventually(() => events(t, 'sms.sent').length > 0, 90_000);
      // Each case is checked in full, so one run says which of them would have been offered slots.
      expect.soft(events(t, 'tool.check_availability').length, k.name).toBeGreaterThan(0);
      expect.soft(events(t, 'guard.slot_offer'), k.name).toEqual([]);
      expect.soft(events(t, 'guard.handoff'), k.name).toHaveLength(1);
      const sent = JSON.stringify(await carrierMessages(t, phone));
      expect.soft(sent, k.name).toContain(canned);
      expect.soft(sent, k.name).not.toContain('Which suits you?');
    }
  }, 600_000);

  it("offers from the turn's latest calendar answer, and never what the customer was offered or turned down", async () => {
    const MON_3PM = { start: '2026-11-30T15:00:00+11:00', end: '2026-11-30T17:00:00+11:00' };
    const offered = 'I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free. Which suits?';
    /** A qualified conversation whose last SMS offered Monday afternoon. */
    const afterOffer = async (t: string, phone: string) => {
      const c = conversationFor(t, phone);
      expect((await replyOffering(t, c, phone, `reply:${t}-offer`, offered, [MON_1PM, MON_3PM])).status).toBe(
        'sent',
      );
      // What the turn that sent the offer had learnt.
      sql(
        `UPDATE conversations SET fields = '${JSON.stringify(COBURG_TAP)}'::jsonb WHERE conversation_id = '${c.conversation_id}';`,
      );
      return c;
    };
    const run = async (
      name: string,
      text: string,
      answers: ReturnType<typeof modelAnswer>[],
      setup?: typeof afterOffer,
    ) => {
      const tagged = `${text} (${Date.now()})`;
      const t = await tenantAt('loop', CLOCK, loopTenants);
      fastTurns(t);
      const phone = `+614915720${String(loopTenants.length).padStart(2, '0')}`;
      const c = setup ? await setup(t, phone) : qualifiedConversation(t, phone, COBURG_TAP);
      await script(tagged, answers);
      const before = events(t, 'sms.sent').length;
      await deliverGhl(t, ghlInbound(t, `loop-${name}`, phone, tagged));
      await eventually(() => events(t, 'sms.sent').length > before, 90_000);
      return { t, phone, c, sent: (await carrierMessages(t, phone)).at(-1) as { body?: string } | undefined };
    };
    // Monday afternoon was offered and turned down: later times, not the same set again.
    const declined = await run(
      'declined',
      "Monday afternoon doesn't work. Anything later?",
      loop(),
      afterOffer,
    );
    expect.soft(events(declined.t, 'guard.slot_offer')).toHaveLength(1);
    expect
      .soft(JSON.stringify(declined.sent))
      .toContain(
        'Thanks. I have Tue 1 Dec, 7-9am, Tue 1 Dec, 9-11am or Tue 1 Dec, 11am-1pm free. Which suits you?',
      );
    // The customer picked an offered time and the model never booked it: a person books it, nothing is re-offered.
    const picked = await run('picked', 'The 1-3pm one please', loop(), afterOffer);
    expect.soft(events(picked.t, 'guard.slot_offer')).toEqual([]);
    expect.soft(events(picked.t, 'guard.handoff')).toHaveLength(1);
    expect.soft(JSON.stringify(picked.sent)).not.toContain('Which suits you?');
    // A bare "yes" to two offered slots: a person follows it up, nothing is re-offered.
    const agreed = await run('agreed', 'yes', loop(), afterOffer);
    expect.soft(events(agreed.t, 'guard.slot_offer')).toEqual([]);
    expect.soft(events(agreed.t, 'guard.handoff')).toHaveLength(1);
    // A later lookup in the same turn found nothing: the earlier answer is not offered.
    const emptied = await run('emptied', 'Monday please', [
      modelAnswer([askSlots(0)], 'tool_use'),
      ...Array.from({ length: 7 }, (_, step) =>
        modelAnswer([askSlots(step + 1, '2026-11-20', '2026-11-21')], 'tool_use'),
      ),
    ]);
    expect
      .soft(events(emptied.t, 'tool.check_availability').map((e) => (e.payload as { count: number }).count))
      .toEqual([8, 0, 0, 0, 0, 0]);
    expect.soft(events(emptied.t, 'guard.slot_offer')).toEqual([]);
    expect.soft(events(emptied.t, 'guard.handoff')).toHaveLength(1);
    expect.soft(JSON.stringify(emptied.sent)).not.toContain('Which suits you?');
  }, 360_000);

  it('confirms a booking made by a turn that then ran to the cap, and keeps it booked', async () => {
    const MON_3PM = { start: '2026-11-30T15:00:00+11:00', end: '2026-11-30T17:00:00+11:00' };
    const handoffCall = (step: number, reason: string, summary: string) =>
      modelAnswer(
        [{ type: 'tool_use', id: `toolu_handoff${step}`, name: 'handoff', input: { reason, summary } }],
        'tool_use',
      );
    const bookThenCap = async (name: string, reason: string, summary: string) => {
      const t = await tenantAt('loop', CLOCK, loopTenants);
      fastTurns(t);
      const phone = `+614915730${String(loopTenants.length).padStart(2, '0')}`;
      const c = conversationFor(t, phone);
      await replyOffering(
        t,
        c,
        phone,
        `reply:${t}-offer`,
        'I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free.',
        [MON_1PM, MON_3PM],
      );
      sql(
        `UPDATE conversations SET fields = '${JSON.stringify(COBURG_TAP)}'::jsonb WHERE conversation_id = '${c.conversation_id}';`,
      );
      const text = `The first one please (${name} ${Date.now()})`;
      // The model books, then calls handoff on every step until the cap.
      await script(text, [
        modelAnswer([bookSlot(MON_1PM)], 'tool_use'),
        ...Array.from({ length: 7 }, (_, step) => handoffCall(step, reason, summary)),
      ]);
      await deliverGhl(t, ghlInbound(t, `loop-${name}`, phone, text));
      await eventually(() => events(t, 'sms.sent').length > 1, 90_000);
      return { t, phone, c, sms: (await carrierMessages(t, phone)).map((m) => JSON.stringify(m)) };
    };
    const stageOf = (id: string) =>
      one<{ stage: string; owner: string | null }>(
        `SELECT stage, owner FROM conversations WHERE conversation_id = '${id}'`,
      );

    // Every hand-off is refused (a note of the booking, not a request for a person): the booking is confirmed.
    const routine = await bookThenCap(
      'routine',
      'other',
      'Booked Mon 30 Nov 1-3pm in Coburg for a dripping tap, owner-occupied.',
    );
    expect(events(routine.t, 'booking.created')).toHaveLength(1);
    expect(events(routine.t, 'tool.handoff')).toEqual([]);
    expect(events(routine.t, 'guard.handoff')).toEqual([]);
    expect(events(routine.t, 'guard.booking_confirmed')).toHaveLength(1);
    expect(routine.sms.at(-1)).toContain(
      "Thanks, you're booked in for Mon 30 Nov, 1-3pm. - Sam, Stringybark Plumbing",
    );
    expect(routine.sms.at(-1)).not.toContain('give you a call');
    expect(stageOf(routine.c.conversation_id)).toEqual({ stage: 'booked', owner: null });

    // The customer asked for a person after booking: one task, and the SMS names the booking and the call.
    const person = await bookThenCap(
      'person',
      'asked_for_person',
      'Booked Mon 30 Nov 1-3pm in Coburg; the customer also wants someone to call about a second tap.',
    );
    expect(events(person.t, 'tool.handoff')).toHaveLength(1);
    // The booking's own CRM task, plus one call-back task.
    expect(events(person.t, 'crm.task_created')).toHaveLength(
      events(routine.t, 'crm.task_created').length + 1,
    );
    expect(person.sms.at(-1)).toContain(
      "You're booked in for Mon 30 Nov, 1-3pm. Thanks, I'll get someone from the team to give you a call shortly.",
    );
    expect(stageOf(person.c.conversation_id)).toMatchObject({ stage: 'handoff' });
    expect(await crmStage(person.t)).toEqual(BOOKED_IN_CRM);
    expect(await crmStage(routine.t)).toEqual(BOOKED_IN_CRM);
  }, 240_000);

  it('hands off after a booking in the same turn when a person is needed, and keeps the hand-off stage', async () => {
    const MON_3PM = { start: '2026-11-30T15:00:00+11:00', end: '2026-11-30T17:00:00+11:00' };
    const bookThenHandoff = async (name: string, reason: string, summary: string) => {
      const t = await tenantAt('loop', CLOCK, loopTenants);
      fastTurns(t);
      const phone = `+614915740${String(loopTenants.length).padStart(2, '0')}`;
      const c = conversationFor(t, phone);
      await replyOffering(
        t,
        c,
        phone,
        `reply:${t}-offer`,
        'I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free.',
        [MON_1PM, MON_3PM],
      );
      const text = `The first one please. ${name} (${Date.now()})`;
      const reply =
        "You're booked in for Mon 30 Nov, 1-3pm. Someone from the team will call you about the rest.";
      await script(text, [
        modelAnswer([bookSlot(MON_1PM)], 'tool_use'),
        modelAnswer(
          [{ type: 'tool_use', id: 'toolu_person', name: 'handoff', input: { reason, summary } }],
          'tool_use',
        ),
        modelAnswer([replyText(reply)], 'end_turn'),
      ]);
      await deliverGhl(t, ghlInbound(t, `loop-person-${loopTenants.length}`, phone, text));
      await eventually(() => events(t, 'sms.sent').length > 1, 90_000);
      return {
        t,
        sms: JSON.stringify(await carrierMessages(t, phone)),
        conversation: one<{ stage: string; owner: string | null }>(
          `SELECT stage, owner FROM conversations WHERE conversation_id = '${c.conversation_id}'`,
        ),
        crm: await crmStage(t),
      };
    };
    for (const [name, reason, summary] of [
      [
        'Could someone ring me about the shower too',
        'asked_for_person',
        'Booked Mon 30 Nov 1-3pm; the customer wants a call about their shower as well.',
      ],
      [
        'I may need to move it though',
        'other',
        'Booked Mon 30 Nov 1-3pm, but the customer may need to change it. Please call to rearrange.',
      ],
    ] as const) {
      const r = await bookThenHandoff(name, reason, summary);
      expect.soft(events(r.t, 'booking.created'), name).toHaveLength(1);
      expect.soft(events(r.t, 'tool.handoff'), name).toHaveLength(1);
      expect.soft(r.conversation.stage, name).toBe('handoff');
      expect.soft(r.conversation.owner, name).not.toBeNull();
      expect.soft(r.sms, name).toContain('Someone from the team will call you about the rest.');
      // The deal stays booked; the call-back is a task on it.
      expect.soft(r.crm, name).toEqual(BOOKED_IN_CRM);
      expect
        .soft(
          events(r.t, 'tool.handoff').map(
            (e) => (e.payload as { task_external_id?: string }).task_external_id,
          ),
          name,
        )
        .toEqual([expect.stringMatching(/./)]);
    }
  }, 240_000);

  it('keeps the deal booked when a later turn hands off or an emergency comes in after the booking', async () => {
    const MON_3PM = { start: '2026-11-30T15:00:00+11:00', end: '2026-11-30T17:00:00+11:00' };
    /** A conversation whose last SMS offered Monday afternoon and whose next turn booked 1-3pm. */
    const booked = async (name: string) => {
      const t = await tenantAt('loop', CLOCK, loopTenants);
      fastTurns(t);
      const phone = `+614915750${String(loopTenants.length).padStart(2, '0')}`;
      const c = conversationFor(t, phone);
      await replyOffering(
        t,
        c,
        phone,
        `reply:${t}-offer`,
        'I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free.',
        [MON_1PM, MON_3PM],
      );
      const text = `The first one please (${name} ${Date.now()})`;
      await script(text, [
        modelAnswer([bookSlot(MON_1PM)], 'tool_use'),
        modelAnswer([replyText("You're booked in for Mon 30 Nov, 1-3pm.")], 'end_turn'),
      ]);
      await deliverGhl(t, ghlInbound(t, `loop-${name}-1`, phone, text));
      await eventually(() => events(t, 'sms.sent').length > 1, 90_000);
      expect(events(t, 'booking.created')).toHaveLength(1);
      expect(await crmStage(t)).toEqual(BOOKED_IN_CRM);
      return { t, phone, c, text };
    };
    const conversationStage = (id: string) =>
      one<{ stage: string; owner: string | null }>(
        `SELECT stage, owner FROM conversations WHERE conversation_id = '${id}'`,
      );

    // The next turn asks for a person, and the model hands off.
    const later = await booked('later');
    const tasksBefore = events(later.t, 'crm.task_created').length;
    await script(
      later.text,
      [
        modelAnswer(
          [
            {
              type: 'tool_use',
              id: 'toolu_person',
              name: 'handoff',
              input: {
                reason: 'asked_for_person',
                summary: 'Booked Mon 30 Nov 1-3pm; the customer wants a person to call about the booking.',
              },
            },
          ],
          'tool_use',
        ),
        modelAnswer(
          [
            replyText(
              "Sure, someone from the team will call you. You're still booked in for Mon 30 Nov, 1-3pm.",
            ),
          ],
          'end_turn',
        ),
      ],
      2,
    );
    await deliverGhl(
      later.t,
      ghlInbound(later.t, 'loop-later-2', later.phone, 'Can a real person call me about my booking?'),
    );
    await eventually(() => events(later.t, 'sms.sent').length > 2, 90_000);
    expect(events(later.t, 'tool.handoff')).toHaveLength(1);
    expect(conversationStage(later.c.conversation_id)).toMatchObject({ stage: 'handoff' });
    expect(events(later.t, 'crm.task_created')).toHaveLength(tasksBefore + 1);
    expect(await crmStage(later.t)).toEqual(BOOKED_IN_CRM);
    expect(
      rows(`SELECT 1 FROM bookings WHERE tenant_id = '${later.t}' AND status = 'confirmed'`),
    ).toHaveLength(1);

    // An emergency after the booking pages on-call and opens a task; the deal is still booked.
    const urgent = await booked('urgent');
    const urgentTasks = events(urgent.t, 'crm.task_created').length;
    await deliverGhl(
      urgent.t,
      ghlInbound(
        urgent.t,
        'loop-urgent-2',
        urgent.phone,
        'flexi hose burst under the sink, water everywhere',
      ),
    );
    await eventually(() => events(urgent.t, 'guard.emergency').length > 0, 90_000);
    await eventually(() => events(urgent.t, 'crm.task_created').length > urgentTasks, 60_000);
    expect(await crmStage(urgent.t)).toEqual(BOOKED_IN_CRM);
  }, 300_000);

  it('ties "booked this turn" to the turn that booked, not to the latest inbound text', async () => {
    const t = await tenantAt('loop', CLOCK, loopTenants);
    const phone = '+61491574099';
    const c = conversationFor(t, phone);
    // Turn A started, then booked; the next batch's text arrived while turn A was still running.
    sql(`INSERT INTO events (tenant_id, client_id, type, summary, workflow_id, execution_id, node, conversation_id, payload, created_at)
         VALUES ('${t}', 'stringybark-plumbing', 'agent.turn_started', 'Turn started', 'sub-agent-turn', 'turn-a', 'Log turn started',
                 '${c.conversation_id}', '{}'::jsonb, now() - interval '20 seconds');
         INSERT INTO bookings (tenant_id, client_id, conversation_id, contact_id, calendar_id, slot_start, slot_end, idempotency_key, status, created_at)
         VALUES ('${t}', 'stringybark-plumbing', '${c.conversation_id}', '${c.contact_id}', 'cal-stringybark-service',
                 '${MON_1PM.start}', '${MON_1PM.end}', 'turn-a', 'confirmed', now() - interval '10 seconds');
         INSERT INTO messages (tenant_id, client_id, conversation_id, contact_id, direction, channel, body, provider, provider_sid,
                               status, author, created_at)
         VALUES ('${t}', 'stringybark-plumbing', '${c.conversation_id}', '${c.contact_id}', 'inbound', 'sms', 'thanks!', 'ghl',
                 '${t}-next', 'received', 'customer', now() - interval '5 seconds');`);
    const handoff = (turn: string, summary: string) =>
      callWorkflow<{ handed_off: boolean; reason?: string }>('tool-handoff', {
        tenant_id: t,
        client_id: 'stringybark-plumbing',
        conversation_id: c.conversation_id,
        reason: 'other',
        summary,
        turn_token: '',
        turn_execution: turn,
      });
    // Turn A's note of its own booking is refused, although a newer text exists.
    expect(
      await handoff('turn-a', 'Booked Mon 30 Nov 1-3pm in Coburg for a dripping tap, owner-occupied.'),
    ).toMatchObject({
      handed_off: false,
      reason: 'already_booked',
    });
    // A later turn did not book: its hand-off goes ahead.
    expect(
      await handoff('turn-b', 'Customer is unsure about the visit and asked for the office to call back.'),
    ).toMatchObject({
      handed_off: true,
    });
  }, 120_000);

  it('refuses a routine hand-off in the turn that has just booked the job', async () => {
    const text = `Dripping tap in Coburg, I own the place, Monday afternoon? (${Date.now()})`;
    const offer = JSON.stringify({
      reply: 'I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free. Which suits?',
      fields: {},
    });
    await script(text, [
      modelAnswer([askSlots(0)], 'tool_use'),
      modelAnswer([{ type: 'text', text: offer }], 'end_turn'),
    ]);
    await script(
      text,
      [
        modelAnswer(
          [
            {
              type: 'tool_use',
              id: 'toolu_book',
              name: 'book_slot',
              input: { slot_start: MON_1PM.start, slot_end: MON_1PM.end },
            },
          ],
          'tool_use',
        ),
        modelAnswer(
          [
            {
              type: 'tool_use',
              id: 'toolu_note',
              name: 'handoff',
              input: {
                reason: 'other',
                summary: 'Booked Mon 30 Nov 1-3pm in Coburg for a dripping tap, owner-occupied.',
              },
            },
          ],
          'tool_use',
        ),
        modelAnswer(
          [
            {
              type: 'text',
              text: JSON.stringify({ reply: "You're booked in for Mon 30 Nov, 1-3pm.", fields: {} }),
            },
          ],
          'end_turn',
        ),
      ],
      2,
    );
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    const phone = '+61491570994';
    await deliverGhl(t, ghlInbound(t, 'loop-d', phone, text));
    await eventually(() => events(t, 'sms.sent').length > 0, 60_000);
    await deliverGhl(t, ghlInbound(t, 'loop-d2', phone, 'The first one please'));
    await eventually(() => events(t, 'sms.sent').length > 1, 60_000);
    expect(events(t, 'booking.created')).toHaveLength(1);
    expect(events(t, 'tool.handoff')).toEqual([]);
    const c = conversationOf(t, phone);
    expect(
      one<{ stage: string; owner: string | null }>(
        `SELECT stage, owner FROM conversations WHERE conversation_id = '${c.conversation_id}'`,
      ),
    ).toEqual({ stage: 'booked', owner: null });
    const refusal = rows<{ content: string }>(
      `SELECT message->>'content' AS content FROM agent_chat_memory
        WHERE session_id = '${t}:${c.conversation_id}' AND message->>'type' = 'tool' AND message->>'name' = 'handoff'`,
    );
    expect(refusal).toHaveLength(1);
    expect(refusal[0]?.content).toContain('already_booked');
    expect(JSON.stringify(await carrierMessages(t, phone))).toContain(
      "You're booked in for Mon 30 Nov, 1-3pm.",
    );
  }, 150_000);

  it('hands a model that never stops to a person when its turn found no slots to offer', async () => {
    const text = `Can someone ring me about a quote? (${Date.now()})`;
    const askHandoff = (step: number) => ({
      type: 'tool_use',
      id: `toolu_handoff${step}`,
      name: 'handoff',
      input: { reason: 'other', summary: 'placeholder' },
    });
    await script(
      text,
      Array.from({ length: 8 }, (_, step) => modelAnswer([askHandoff(step)], 'tool_use')),
    );
    const t = await tenantAt('loop', CLOCK, loopTenants);
    fastTurns(t);
    await deliverGhl(t, ghlInbound(t, 'loop-c', '+61491570993', text));
    await eventually(() => events(t, 'guard.handoff').length > 0, 90_000);
    expect(events(t, 'tool.check_availability')).toEqual([]);
    expect(events(t, 'guard.slot_offer')).toEqual([]);
    // The customer asked to be rung: the task says so.
    expect(events(t, 'guard.handoff').at(-1)?.summary).toContain('asked_for_person');
    expect(events(t, 'sms.sent')).toHaveLength(1);
    expect(JSON.stringify(await carrierMessages(t, '+61491570993'))).toContain(
      "Thanks, I'll get someone from the team to give you a call shortly.",
    );
  }, 150_000);
});
