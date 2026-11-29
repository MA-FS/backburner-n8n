import { describe, expect, it } from 'vitest';
import { admin, call, newTenant, TOKENS } from './helpers.js';

/** HubSpot's error body. */
type HubspotError = { message: string; correlationId: string; category: string };
/** A HubSpot CRM record. Property values come back as strings (null when asked for and unset). */
type HubspotRecord = { id: string; properties: Record<string, string | null> };
/** A HubSpot CRM record read with `?associations=`: the linked ids for each object type named there. */
type HubspotRecordWith<A extends string> = HubspotRecord & {
  associations: Record<A, { results: Array<{ id: string; type: string }> }>;
};
/** HubSpot's batch upsert reply: one result per input. */
type HubspotBatchUpsert = { results: Array<HubspotRecord & { new: boolean }> };
/** HubSpot's search reply; `paging` is absent on the last page. */
type HubspotSearch = { total: number; results: HubspotRecord[]; paging?: { next: { after: string } } };
/** HubSpot's deal pipelines reply. */
type HubspotPipelines = { results: Array<{ stages: Array<{ id: string }> }> };

const hs = <T = unknown>(t: string, path: string, init: Parameters<typeof call>[3] = {}) =>
  call<T>(t, 'hubspot', path, {
    ...init,
    headers: { authorization: TOKENS.hubspot, ...(init.headers ?? {}) },
  });

async function contact(t: string, phone = '+61491572665') {
  const res = await hs<HubspotBatchUpsert>(t, '/crm/v3/objects/contacts/batch/upsert', {
    body: { inputs: [{ idProperty: 'phone_e164', id: phone, properties: { firstname: 'Aisha', phone } }] },
  });
  const id = res.json.results[0]?.id;
  if (!id) throw new Error(`contact upsert returned no record: ${JSON.stringify(res.json)}`);
  return id;
}

describe('HubSpot auth and errors', () => {
  it('rejects a missing token with category INVALID_AUTHENTICATION', async () => {
    const res = await call<HubspotError>(newTenant(), 'hubspot', '/crm/v3/objects/deals/1');
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ status: 'error', category: 'INVALID_AUTHENTICATION' });
    expect(res.json.correlationId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('sends the documented rate-limit headers and a TEN_SECONDLY_ROLLING 429', async () => {
    const t = newTenant();
    const ok = await hs(t, '/crm/v3/owners');
    expect(ok.headers.get('x-hubspot-ratelimit-max')).toBe('100');
    expect(ok.headers.get('x-hubspot-ratelimit-interval-milliseconds')).toBe('10000');
    expect(ok.headers.get('x-hubspot-ratelimit-daily')).toBe('250000');
    await admin(t, '/limits', {
      body: { vendor: 'hubspot', name: 'ten_secondly', max: 1, interval_ms: 60_000 },
    });
    await hs(t, '/crm/v3/owners');
    const limited = await hs(t, '/crm/v3/owners');
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({
      status: 'error',
      errorType: 'RATE_LIMIT',
      policyName: 'TEN_SECONDLY_ROLLING',
    });
  });

  it('limits search to 5 requests per second', async () => {
    const t = newTenant();
    const statuses = [];
    for (let i = 0; i < 6; i++)
      statuses.push((await hs(t, '/crm/v3/objects/deals/search', { body: {} })).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('HubSpot contacts', () => {
  it('batch-upserts by the unique phone_e164 property: new, then updated', async () => {
    const t = newTenant();
    const body = {
      inputs: [
        {
          idProperty: 'phone_e164',
          id: '+61491572983',
          properties: { firstname: 'Ben', email: 'ben@example.com' },
        },
      ],
    };
    const a = await hs<HubspotBatchUpsert>(t, '/crm/v3/objects/contacts/batch/upsert', { body });
    expect(a.status).toBe(200);
    expect(a.json).toMatchObject({
      status: 'COMPLETE',
      results: [{ new: true, properties: { phone_e164: '+61491572983', firstname: 'Ben' }, archived: false }],
    });
    const b = await hs<HubspotBatchUpsert>(t, '/crm/v3/objects/contacts/batch/upsert', {
      body: { inputs: [{ idProperty: 'phone_e164', id: '+61491572983', properties: { lastname: 'Smith' } }] },
    });
    expect(b.json.results[0]).toMatchObject({
      id: a.json.results[0]?.id,
      new: false,
      properties: { firstname: 'Ben', lastname: 'Smith' },
    });
    const notUnique = await hs(t, '/crm/v3/objects/contacts/batch/upsert', {
      body: { inputs: [{ idProperty: 'firstname', id: 'Ben', properties: {} }] },
    });
    expect(notUnique.status).toBe(400);
  });

  it('409s on a duplicate email and 400s on an unknown property', async () => {
    const t = newTenant();
    const first = await hs<HubspotRecord>(t, '/crm/v3/objects/contacts', {
      body: { properties: { email: 'nadia@example.com' } },
    });
    expect(first.status).toBe(201);
    const dup = await hs(t, '/crm/v3/objects/contacts', {
      body: { properties: { email: 'nadia@example.com' } },
    });
    expect(dup.status).toBe(409);
    expect(dup.json).toMatchObject({
      category: 'CONFLICT',
      message: `Contact already exists. Existing ID: ${first.json.id}`,
    });
    const unknown = await hs<HubspotError>(t, '/crm/v3/objects/contacts', {
      body: { properties: { favourite_colour: 'teal' } },
    });
    expect(unknown.status).toBe(400);
    expect(unknown.json.category).toBe('VALIDATION_ERROR');
  });
});

describe('HubSpot deals, tasks, notes and search', () => {
  it('creates a deal associated to a contact (type 3), moves it to closedwon, finds it by association', async () => {
    const t = newTenant();
    const cid = await contact(t);
    const deal = await hs<HubspotRecord>(t, '/crm/v3/objects/deals', {
      body: {
        properties: { dealname: 'New patient consult', dealstage: 'appointmentscheduled', amount: '99.00' },
        associations: [
          { to: { id: cid }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 3 }] },
        ],
      },
    });
    expect(deal.status).toBe(201);
    expect(deal.json.properties).toMatchObject({
      dealname: 'New patient consult',
      pipeline: 'default',
      dealstage: 'appointmentscheduled',
      amount: '99.00',
    });
    const patched = await hs<HubspotRecord>(t, `/crm/v3/objects/deals/${deal.json.id}`, {
      method: 'PATCH',
      body: { properties: { dealstage: 'closedwon', amount: 235 } },
    });
    expect(patched.json.properties).toMatchObject({ dealstage: 'closedwon', amount: '235' });
    const read = await hs<HubspotRecordWith<'contacts'>>(
      t,
      `/crm/v3/objects/deals/${deal.json.id}?associations=contacts&properties=dealstage`,
    );
    expect(read.json.associations.contacts.results).toEqual([{ id: cid, type: 'deal_to_contact' }]);
    expect(Object.keys(read.json.properties).sort()).toEqual([
      'createdate',
      'dealstage',
      'hs_object_id',
      'lastmodifieddate',
    ]);
    const found = await hs<HubspotSearch>(t, '/crm/v3/objects/deals/search', {
      body: {
        filterGroups: [
          {
            filters: [
              { propertyName: 'associations.contact', operator: 'EQ', value: cid },
              { propertyName: 'dealstage', operator: 'EQ', value: 'closedwon' },
            ],
          },
        ],
      },
    });
    expect(found.json).toMatchObject({ total: 1, results: [{ id: deal.json.id }] });
    expect(found.json.paging).toBeUndefined();
  });

  it('rejects an invalid stage and a wrong association type', async () => {
    const t = newTenant();
    const cid = await contact(t);
    expect(
      (await hs(t, '/crm/v3/objects/deals', { body: { properties: { dealname: 'x', dealstage: 'Booked' } } }))
        .status,
    ).toBe(400);
    const wrong = await hs(t, '/crm/v3/objects/deals', {
      body: {
        properties: { dealname: 'x', dealstage: 'appointmentscheduled' },
        associations: [
          { to: { id: cid }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 204 }] },
        ],
      },
    });
    expect(wrong.status).toBe(400);
  });

  it('needs hs_timestamp on tasks (204 to contact) and notes (202 to contact)', async () => {
    const t = newTenant();
    const cid = await contact(t);
    expect(
      (await hs(t, '/crm/v3/objects/tasks', { body: { properties: { hs_task_subject: 'Call back' } } }))
        .status,
    ).toBe(400);
    const task = await hs<HubspotRecord>(t, '/crm/v3/objects/tasks', {
      body: {
        properties: { hs_timestamp: Date.now(), hs_task_subject: 'Call back', hs_task_priority: 'HIGH' },
        associations: [
          { to: { id: cid }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 204 }] },
        ],
      },
    });
    expect(task.status).toBe(201);
    expect(task.json.properties).toMatchObject({
      hs_task_status: 'NOT_STARTED',
      hs_task_subject: 'Call back',
    });
    expect(task.json.properties.hs_timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    const note = await hs(t, '/crm/v3/objects/notes', {
      body: {
        properties: { hs_timestamp: new Date().toISOString(), hs_note_body: 'Booked via SMS' },
        associations: [
          { to: { id: cid }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] },
        ],
      },
    });
    expect(note.status).toBe(201);
    const c = await hs<HubspotRecordWith<'tasks' | 'notes'>>(
      t,
      `/crm/v3/objects/contacts/${cid}?associations=tasks,notes`,
    );
    expect(c.json.associations.tasks.results).toHaveLength(1);
    expect(c.json.associations.notes.results).toHaveLength(1);
  });

  it('pages search results with limit and paging.next.after', async () => {
    const t = newTenant();
    for (const n of ['+61491573770', '+61491573087', '+61491574118']) await contact(t, n);
    const p1 = await hs<HubspotSearch>(t, '/crm/v3/objects/contacts/search', {
      body: { limit: 2, sorts: [{ propertyName: 'phone_e164', direction: 'ASCENDING' }] },
    });
    expect(p1.json.total).toBe(3);
    expect(p1.json.results).toHaveLength(2);
    expect(p1.json.paging?.next.after).toBe('2');
    const p2 = await hs<HubspotSearch>(t, '/crm/v3/objects/contacts/search', {
      body: { limit: 2, after: '2' },
    });
    expect(p2.json.results).toHaveLength(1);
    expect(p2.json.paging).toBeUndefined();
  });

  it('lists the default pipeline stage ids', async () => {
    const res = await hs<HubspotPipelines>(newTenant(), '/crm/v3/pipelines/deals');
    expect(res.json.results[0]?.stages.map((s) => s.id)).toContain('closedwon');
  });
});
