import { describe, expect, it } from 'vitest';
import type { freeSlots } from '../../src/sandbox/vendors/ghl/calendars.js';
import { GHL_BASELINE } from '../../src/sandbox/vendors/ghl.js';
import {
  type AdminExpectation,
  type AdminOk,
  type AdminRequests,
  type AdminState,
  admin,
  call,
  ghl,
  newTenant,
} from './helpers.js';

const LOC = GHL_BASELINE.location.id;
const CAL = GHL_BASELINE.calendar.id;

/** GHL's error body; `message` is a list for 422 validation errors. */
type GhlError = { statusCode: number; message: string | string[]; error?: string };
/** A GHL contact record. */
type GhlContact = { id: string; phone: string | null };
/** GHL's contact upsert reply. */
type GhlUpsert = { new: boolean; contact: GhlContact };
/** GHL's OAuth token reply. */
type GhlToken = { access_token: string; refresh_token: string };
/** A GHL opportunity. */
type GhlOpportunity = { id: string };
/** GHL's opportunity search reply. */
type GhlOpportunitySearch = {
  opportunities: GhlOpportunity[];
  meta: { total: number; currentPage: number; nextPage: number | null };
};
/** GHL's send-message reply. */
type GhlSent = { conversationId: string; messageId: string };
/** GHL's conversation search reply. */
type GhlConversationSearch = { conversations: Array<{ id: string }> };
/** GHL's conversation messages reply (one page, newest first). */
type GhlConversationMessages = { messages: { messages: Array<{ id: string }> } };
/** GHL's free-slots reply: slots keyed by local date. */
type GhlFreeSlots = ReturnType<typeof freeSlots>;
/** A GHL appointment, as created or fetched. */
type GhlAppointment = { id: string };

describe('GHL auth and Version header', () => {
  it('rejects a missing or wrong bearer token with the documented 401 body', async () => {
    const t = newTenant();
    const res = await call(t, 'ghl', '/contacts/ghl-contact-570156', { headers: { version: '2021-07-28' } });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({
      statusCode: 401,
      message: 'Invalid token: access token is invalid',
      error: 'Unauthorized',
    });
  });

  it('requires a Version header and flags a version other than the documented one', async () => {
    const t = newTenant();
    const missing = await call(t, 'ghl', '/contacts/ghl-contact-570156', {
      headers: { authorization: 'Bearer ghl-local-private-integration-token' },
    });
    expect(missing.status).toBe(400);
    const ok = await ghl(t, '/contacts/ghl-contact-570156');
    expect(ok.status).toBe(200);
    expect(ok.headers.get('x-sandbox-warning')).toBeNull();
    const now = Date.now();
    const off = await ghl(
      t,
      `/calendars/${CAL}/free-slots?startDate=${now}&endDate=${now + 86_400_000}`,
      {},
      '2021-07-28',
    );
    expect(off.status).toBe(200);
    expect(off.headers.get('x-sandbox-warning')).toContain('2021-04-15');
  });

  it('knows the contacts the scenarios refer to, and rate-limit headers are present', async () => {
    const res = await ghl<{ contact: GhlContact }>(newTenant(), '/contacts/ghl-contact-570156');
    expect(res.json.contact).toMatchObject({
      id: 'ghl-contact-570156',
      phone: '+61491570156',
      locationId: LOC,
    });
    expect(res.headers.get('x-ratelimit-max')).toBe('100');
    expect(res.headers.get('x-ratelimit-interval-milliseconds')).toBe('10000');
    expect(res.headers.get('x-ratelimit-limit-daily')).toBe('200000');
  });

  it('rotates OAuth refresh tokens: each one works exactly once', async () => {
    const t = newTenant();
    const form = {
      client_id: 'ghl-local-client-id',
      client_secret: 'ghl-local-client-secret',
      grant_type: 'refresh_token',
      refresh_token: 'ghl-local-refresh-token',
      user_type: 'Location',
    };
    const first = await call<GhlToken>(t, 'ghl', '/oauth/token', { form });
    expect(first.status).toBe(200);
    expect(first.json).toMatchObject({ token_type: 'Bearer', expires_in: 86399, locationId: LOC });
    const reuse = await call(t, 'ghl', '/oauth/token', { form });
    expect(reuse.status).toBe(400);
    const second = await call<GhlToken>(t, 'ghl', '/oauth/token', {
      form: { ...form, refresh_token: first.json.refresh_token },
    });
    expect(second.status).toBe(200);
    expect(second.json.refresh_token).not.toBe(first.json.refresh_token);
    const withToken = await call(t, 'ghl', '/contacts/ghl-contact-570156', {
      headers: { authorization: `Bearer ${second.json.access_token}`, version: '2021-07-28' },
    });
    expect(withToken.status).toBe(200);
  });
});

describe('GHL contacts and opportunities', () => {
  it('upserts by phone: new, then the same contact', async () => {
    const t = newTenant();
    const a = await ghl<GhlUpsert>(t, '/contacts/upsert', {
      body: { locationId: LOC, phone: '+61491572665', firstName: 'Aisha' },
    });
    expect(a.status).toBe(200);
    expect(a.json.new).toBe(true);
    const b = await ghl(t, '/contacts/upsert', {
      body: { locationId: LOC, phone: '0491572665', lastName: 'Nguyen', tags: ['reactivation'] },
    });
    expect(b.json).toMatchObject({
      new: false,
      contact: { id: a.json.contact.id, name: 'Aisha Nguyen', tags: ['reactivation'] },
    });
    const bad = await ghl<GhlError>(t, '/contacts/upsert', { body: { phone: '+61491572665' } });
    expect(bad.status).toBe(422);
    expect(bad.json).toMatchObject({ statusCode: 422, error: 'Unprocessable Entity' });
    expect(Array.isArray(bad.json.message)).toBe(true);
  });

  it('creates an opportunity (201), refuses a duplicate open one, updates stage and status', async () => {
    const t = newTenant();
    const body = {
      pipelineId: GHL_BASELINE.pipeline.id,
      locationId: LOC,
      name: 'HWS leak',
      status: 'open',
      contactId: 'ghl-contact-570156',
      pipelineStageId: 'stg-stringybark-qualified',
    };
    const c = await ghl<{ opportunity: GhlOpportunity }>(t, '/opportunities/', { body });
    expect(c.status).toBe(201);
    expect(c.json.opportunity).toMatchObject({
      name: 'HWS leak',
      status: 'open',
      contact: { phone: '+61491570156' },
    });
    const dup = await ghl(t, '/opportunities/', { body });
    expect(dup.status).toBe(400);
    const id = c.json.opportunity.id;
    const up = await ghl<{ opportunity: GhlOpportunity }>(t, `/opportunities/${id}`, {
      method: 'PUT',
      body: { pipelineStageId: 'stg-stringybark-booked', assignedTo: 'usr-stringybark-dan' },
    });
    expect(up.json.opportunity).toMatchObject({
      pipelineStageId: 'stg-stringybark-booked',
      assignedTo: 'usr-stringybark-dan',
    });
    const won = await ghl(t, `/opportunities/${id}/status`, { method: 'PUT', body: { status: 'won' } });
    expect(won.json).toEqual({ succeded: true });
    const search = await ghl<GhlOpportunitySearch>(
      t,
      `/opportunities/search?location_id=${LOC}&contact_id=ghl-contact-570156&status=won`,
    );
    expect(search.json.meta).toMatchObject({ total: 1, currentPage: 1, nextPage: null });
    expect(search.json.opportunities[0]?.id).toBe(id);
  });

  it('pages search results with page/limit and meta.nextPage', async () => {
    const t = newTenant();
    for (const n of ['+61491572665', '+61491572983', '+61491573770']) {
      const contact = await ghl<GhlUpsert>(t, '/contacts/upsert', { body: { locationId: LOC, phone: n } });
      await ghl(t, '/opportunities/', {
        body: {
          pipelineId: GHL_BASELINE.pipeline.id,
          locationId: LOC,
          name: `Quote ${n}`,
          status: 'open',
          contactId: contact.json.contact.id,
        },
      });
    }
    const p1 = await ghl<GhlOpportunitySearch>(t, `/opportunities/search?location_id=${LOC}&limit=2`);
    expect(p1.json.opportunities).toHaveLength(2);
    expect(p1.json.meta).toMatchObject({ total: 3, nextPage: 2 });
    const p2 = await ghl<GhlOpportunitySearch>(t, `/opportunities/search?location_id=${LOC}&limit=2&page=2`);
    expect(p2.json.opportunities).toHaveLength(1);
    expect(p2.json.meta.nextPage).toBeNull();
  });

  it('adds tasks (201) and notes (201) to a contact; unknown contacts are a 400', async () => {
    const t = newTenant();
    const task = await ghl<{ task: unknown }>(t, '/contacts/ghl-contact-570157/tasks', {
      body: {
        title: 'Call back: burst pipe',
        dueDate: new Date().toISOString(),
        completed: false,
        assignedTo: 'usr-stringybark-dan',
      },
    });
    expect(task.status).toBe(201);
    expect(task.json.task).toMatchObject({
      title: 'Call back: burst pipe',
      contactId: 'ghl-contact-570157',
      completed: false,
    });
    const note = await ghl<{ note: unknown }>(t, '/contacts/ghl-contact-570157/notes', {
      body: { body: 'Emergency script sent.' },
    });
    expect(note.status).toBe(201);
    expect(note.json.note).toMatchObject({ body: 'Emergency script sent.', contactId: 'ghl-contact-570157' });
    expect((await ghl(t, '/contacts/nobody/notes', { body: { body: 'x' } })).status).toBe(400);
  });

  it('refuses a display name as assignedTo: GHL takes a user id', async () => {
    const t = newTenant();
    const task = await ghl(t, '/contacts/ghl-contact-570157/tasks', {
      body: {
        title: 'Call back',
        dueDate: new Date().toISOString(),
        completed: false,
        assignedTo: 'Dan (on call)',
      },
    });
    expect(task.status).toBe(422);
  });

  it('finds a sent SMS again: conversation search by contact, then the conversation messages', async () => {
    const t = newTenant();
    const sent = await ghl<GhlSent>(
      t,
      '/conversations/messages',
      {
        body: {
          type: 'SMS',
          contactId: 'ghl-contact-570157',
          message: 'Lookup me',
          toNumber: '+61491570157',
        },
      },
      '2021-04-15',
    );
    expect(sent.status).toBe(200);
    const search = await ghl<GhlConversationSearch>(
      t,
      `/conversations/search?locationId=${LOC}&contactId=ghl-contact-570157`,
      {},
      '2021-04-15',
    );
    expect(search.status).toBe(200);
    const conv = search.json.conversations[0];
    expect(conv).toMatchObject({ contactId: 'ghl-contact-570157' });
    const list = await ghl<GhlConversationMessages>(
      t,
      `/conversations/${conv?.id}/messages?limit=20`,
      {},
      '2021-04-15',
    );
    expect(list.status).toBe(200);
    expect(list.json.messages.messages.find((m) => m.id === sent.json.messageId)).toMatchObject({
      body: 'Lookup me',
      direction: 'outbound',
    });
  });

  it('sends an SMS and records it; DND contacts are refused', async () => {
    const t = newTenant();
    const res = await ghl<GhlSent>(
      t,
      '/conversations/messages',
      { body: { type: 'SMS', contactId: 'ghl-contact-570156', message: 'Hi, Sam from Stringybark here.' } },
      '2021-04-15',
    );
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ conversationId: 'ghl-conv-570156', status: 'pending' });
    expect(res.json.messageId).toMatch(/^[A-Za-z0-9]{20}$/);
    const state = await admin<AdminState<{ ghl: { message: unknown[] } }>>(
      t,
      '/state?vendor=ghl&object=message',
    );
    expect(state.json.state.ghl.message[0]).toMatchObject({
      body: 'Hi, Sam from Stringybark here.',
      toNumber: '+61491570156',
      direction: 'outbound',
    });
    const dnd = await ghl<GhlUpsert>(t, '/contacts/upsert', {
      body: { locationId: LOC, phone: '+61491570158', dnd: true },
    });
    expect(dnd.json.new).toBe(false);
    const blocked = await ghl(
      t,
      '/conversations/messages',
      { body: { type: 'SMS', contactId: 'ghl-contact-570158', message: 'hi' } },
      '2021-04-15',
    );
    expect(blocked.status).toBe(400);
  });
});

describe('GHL calendars', () => {
  it('returns free slots keyed by local date with offset timestamps, within the 31-day limit', async () => {
    const t = newTenant();
    await admin(t, '/clock', { body: { now: '2026-12-01T10:00:00+11:00' } });
    const from = Date.parse('2026-12-02T00:00:00+11:00');
    const to = Date.parse('2026-12-04T23:59:00+11:00');
    const res = await ghl<GhlFreeSlots>(
      t,
      `/calendars/${CAL}/free-slots?startDate=${from}&endDate=${to}&timezone=Australia/Melbourne`,
      {},
      '2021-04-15',
    );
    expect(res.status).toBe(200);
    expect(Object.keys(res.json)).toEqual(['2026-12-02', '2026-12-03', '2026-12-04']);
    expect(res.json['2026-12-02']?.slots).toEqual([
      '2026-12-02T07:00:00+11:00',
      '2026-12-02T09:00:00+11:00',
      '2026-12-02T11:00:00+11:00',
      '2026-12-02T13:00:00+11:00',
      '2026-12-02T15:00:00+11:00',
    ]);
    const tooLong = await ghl(
      t,
      `/calendars/${CAL}/free-slots?startDate=${from}&endDate=${from + 32 * 86_400_000}`,
      {},
      '2021-04-15',
    );
    expect(tooLong.status).toBe(400);
  });

  it('books an offered slot once; the slot disappears and a second booking is refused', async () => {
    const t = newTenant();
    await admin(t, '/clock', { body: { now: '2026-12-01T10:00:00+11:00' } });
    const body = {
      calendarId: CAL,
      locationId: LOC,
      contactId: 'ghl-contact-570156',
      startTime: '2026-12-02T09:00:00+11:00',
      title: 'HWS leak',
    };
    const a = await ghl<GhlAppointment>(t, '/calendars/events/appointments', { body }, '2021-04-15');
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({
      calendarId: CAL,
      contactId: 'ghl-contact-570156',
      startTime: '2026-12-02T09:00:00+11:00',
      endTime: '2026-12-02T11:00:00+11:00',
      appointmentStatus: 'confirmed',
    });
    const again = await ghl(t, '/calendars/events/appointments', { body }, '2021-04-15');
    expect(again.status).toBe(400);
    const from = Date.parse('2026-12-02T00:00:00+11:00');
    const slots = await ghl<GhlFreeSlots>(
      t,
      `/calendars/${CAL}/free-slots?startDate=${from}&endDate=${from + 86_400_000 - 1}`,
      {},
      '2021-04-15',
    );
    expect(slots.json['2026-12-02']?.slots).not.toContain('2026-12-02T09:00:00+11:00');
    const expectation = await admin<AdminExpectation>(t, '/expect', {
      body: { vendor: 'ghl', expect: { object: 'appointment', count: 1 } },
    });
    expect(expectation.json).toMatchObject({ ok: true, count: 1 });
    const fetched = await ghl<{ event: GhlAppointment }>(
      t,
      `/calendars/events/appointments/${a.json.id}`,
      {},
      '2021-04-15',
    );
    expect(fetched.json.event.id).toBe(a.json.id);
  });

  it('refuses a slot outside the offered set (minimum notice, weekends)', async () => {
    const t = newTenant();
    await admin(t, '/clock', { body: { now: '2026-12-04T14:30:00+11:00' } });
    const base = { calendarId: CAL, locationId: LOC, contactId: 'ghl-contact-570156' };
    expect(
      (
        await ghl(
          t,
          '/calendars/events/appointments',
          { body: { ...base, startTime: '2026-12-04T15:00:00+11:00' } },
          '2021-04-15',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await ghl(
          t,
          '/calendars/events/appointments',
          { body: { ...base, startTime: '2026-12-05T09:00:00+11:00' } },
          '2021-04-15',
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await ghl(
          t,
          '/calendars/events/appointments',
          { body: { ...base, startTime: '2026-12-07T09:00:00+11:00' } },
          '2021-04-15',
        )
      ).status,
    ).toBe(200);
  });
});

describe('GHL rate limits and faults', () => {
  it('returns the documented 429 after the burst limit (rejected requests are not counted)', async () => {
    const t = newTenant();
    await admin(t, '/limits', { body: { vendor: 'ghl', name: 'burst', max: 2, interval_ms: 60_000 } });
    expect((await ghl(t, '/contacts/ghl-contact-570156')).headers.get('x-ratelimit-remaining')).toBe('1');
    expect((await ghl(t, '/contacts/ghl-contact-570156')).status).toBe(200);
    const limited = await ghl(t, '/contacts/ghl-contact-570156');
    expect(limited.status).toBe(429);
    expect(limited.json).toEqual({ statusCode: 429, message: 'Too Many Requests' });
    expect(limited.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(limited.headers.get('retry-after')).toBeNull();
  });

  it('plays an armed fault sequence (429 with Retry-After, then 500s), then recovers', async () => {
    const t = newTenant();
    const armed = await admin<AdminOk>(t, '/action', {
      body: {
        action: 'fault',
        args: {
          vendor: 'ghl',
          route: 'POST /conversations/messages',
          sequence: [429, 500, 500],
          retry_after_s: 2,
        },
      },
    });
    expect(armed.json.ok).toBe(true);
    const send = () =>
      ghl(
        t,
        '/conversations/messages',
        { body: { type: 'SMS', contactId: 'ghl-contact-571266', message: 'hi' } },
        '2021-04-15',
      );
    const r1 = await send();
    expect(r1.status).toBe(429);
    expect(r1.headers.get('retry-after')).toBe('2');
    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(500);
    expect((await send()).status).toBe(200);
    // other routes were never affected
    const log = await admin<AdminRequests>(t, '/requests?vendor=ghl');
    expect(log.json.requests.filter((r) => r.fault?.startsWith('armed:'))).toHaveLength(3);
  });

  it('honours a per-request X-Sandbox-Fault header', async () => {
    const t = newTenant();
    const res = await ghl(t, '/contacts/ghl-contact-570156', { headers: { 'x-sandbox-fault': '503' } });
    expect(res.status).toBe(503);
    expect(res.json).toMatchObject({ statusCode: 503 });
  });

  it('keeps tenants isolated', async () => {
    const a = newTenant();
    const b = newTenant();
    await ghl(a, '/contacts/upsert', { body: { locationId: LOC, phone: '+61491579455' } });
    const inB = await admin<AdminState<{ ghl: { contact: GhlContact[] } }>>(
      b,
      '/state?vendor=ghl&object=contact',
    );
    expect(inB.json.state.ghl.contact.some((c) => c.phone === '+61491579455')).toBe(false);
  });
});

describe('GHL deliveries and glob faults', () => {
  it('a delivered InboundMessage registers the contact and conversation it names', async () => {
    const { getTenant, table } = await import('../../src/sandbox/vendors/core.js');
    const { prepareDelivery } = await import('../../src/sandbox/vendors/deliver.js');
    const t = newTenant();
    // deliver() would POST to n8n; apply the same side effects through the registered hook instead.
    const state = getTenant(t);
    const input = {
      vendor: 'ghl' as const,
      path: 'ghl/inbound-message',
      payload: {
        type: 'InboundMessage',
        locationId: LOC,
        contactId: 'ghl-contact-free-chat',
        conversationId: 'ghl-conv-free-chat',
        from: '+61491579760',
        messageId: 'm',
        messageType: 'SMS',
        direction: 'inbound',
        body: 'hi',
        dateAdded: '{{now}}',
      },
    };
    const { parsed } = prepareDelivery(state, input);
    const { applySideEffects } = await import('../../src/sandbox/vendors/deliver.js');
    applySideEffects(state, input, parsed);
    expect(table(state, 'ghl', 'contact').get('ghl-contact-free-chat')).toMatchObject({
      phone: '+61491579760',
    });
    const sent = await ghl<GhlSent>(
      t,
      '/conversations/messages',
      { body: { type: 'SMS', contactId: 'ghl-contact-free-chat', message: 'Hi there' } },
      '2021-04-15',
    );
    expect(sent.json.conversationId).toBe('ghl-conv-free-chat');
  });

  it('matches faults by glob pattern on the documented path', async () => {
    const t = newTenant();
    await admin(t, '/fault', { body: { vendor: 'ghl', route: 'GET /contacts/*', sequence: [502] } });
    expect((await ghl(t, '/contacts/ghl-contact-570156')).status).toBe(502);
    expect((await ghl(t, '/contacts/ghl-contact-570156')).status).toBe(200);
  });

  it('keeps a full set of local dates across the April DST change', async () => {
    const t = newTenant();
    await admin(t, '/clock', { body: { now: '2027-04-01T10:00:00+11:00' } });
    const from = Date.parse('2027-04-02T00:00:00+11:00');
    const to = Date.parse('2027-04-07T23:00:00+10:00');
    const res = await ghl<GhlFreeSlots>(
      t,
      `/calendars/${CAL}/free-slots?startDate=${from}&endDate=${to}`,
      {},
      '2021-04-15',
    );
    expect(Object.keys(res.json)).toEqual(['2027-04-02', '2027-04-05', '2027-04-06', '2027-04-07']);
    expect(res.json['2027-04-05']?.slots[0]).toBe('2027-04-05T07:00:00+10:00');
  });
});
