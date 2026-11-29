import { describe, expect, it } from 'vitest';
import {
  type CrmClient,
  crmOwnerId,
  ghlContactUpsertBody,
  ghlOpportunityBody,
  ghlStageFromId,
  ghlTaskBody,
  hubspotContactUpsertBody,
  hubspotDealBody,
  hubspotNoteBody,
  hubspotTaskBody,
  stageToWrite,
} from '../../src/code-nodes/crm.js';

const client: CrmClient = {
  display_name: 'Stringybark Plumbing & Gas',
  ghl_location_id: 'loc-1',
  ghl_pipeline_id: 'pipe-1',
  settings: { ghl_stage_ids: { booked: 'stage-booked' } },
};
const contact = {
  contact_id: 'c1',
  phone_e164: '+61491570156',
  first_name: 'Alex',
  suburb: 'Coburg',
  state: 'VIC',
};
const now = '2026-12-01T00:00:00.000Z';

describe('GHL bodies', () => {
  it('upserts the contact by location with only the fields we have', () => {
    expect(ghlContactUpsertBody(client, contact, 'missed_call')).toEqual({
      locationId: 'loc-1',
      phone: '+61491570156',
      firstName: 'Alex',
      city: 'Coburg',
      state: 'VIC',
      country: 'AU',
      source: 'missed_call',
    });
  });

  it('creates an opportunity with stage id, status and dollars, and updates without renaming', () => {
    const create = ghlOpportunityBody(
      client,
      'ghl-c1',
      contact,
      { stage: 'booked', value_cents: 12900 },
      'missed_call',
      false,
    );
    expect(create).toEqual({
      pipelineId: 'pipe-1',
      pipelineStageId: 'stage-booked',
      status: 'open',
      monetaryValue: 129,
      name: 'Alex - missed_call',
      locationId: 'loc-1',
      contactId: 'ghl-c1',
    });
    const won = ghlOpportunityBody(
      client,
      'ghl-c1',
      contact,
      { stage: 'won', value_cents: 48000 },
      'sync',
      true,
    );
    expect(won).toEqual({ pipelineId: 'pipe-1', pipelineStageId: 'won', status: 'won', monetaryValue: 480 });
  });

  it('defaults a task to due tomorrow', () => {
    expect(ghlTaskBody({ title: 'Call back' }, 'Wants a quote', now)).toEqual({
      title: 'Call back',
      body: 'Wants a quote',
      dueDate: '2026-12-02T00:00:00.000Z',
      completed: false,
    });
  });
});

describe('HubSpot bodies', () => {
  it('upserts on the unique phone_e164 property, falling back to email', () => {
    expect(hubspotContactUpsertBody(contact, 'web').inputs[0]).toMatchObject({
      idProperty: 'phone_e164',
      id: '+61491570156',
    });
    expect(
      hubspotContactUpsertBody({ contact_id: 'c2', email: 'a@example.com' }, 'web').inputs[0],
    ).toMatchObject({
      idProperty: 'email',
      id: 'a@example.com',
    });
  });

  it('creates deals in the default pipeline associated to the contact', () => {
    const deal = hubspotDealBody(
      { ...client, settings: {} },
      '901',
      contact,
      { stage: 'qualified', value_cents: 9900 },
      'web',
      false,
    );
    expect(deal.properties).toMatchObject({
      pipeline: 'default',
      dealstage: 'qualifiedtobuy',
      amount: '99.00',
    });
    expect(deal).toHaveProperty('associations.0.types.0.associationTypeId', 3);
    expect(
      hubspotDealBody({ ...client, settings: {} }, '901', contact, { stage: 'won' }, 'sync', true),
    ).toEqual({
      properties: { pipeline: 'default', dealstage: 'closedwon' },
    });
  });

  it('associates tasks (204) and notes (202) with the contact', () => {
    expect(hubspotTaskBody({ title: 'Call' }, '', '901', now)).toHaveProperty(
      'associations.0.types.0.associationTypeId',
      204,
    );
    expect(hubspotNoteBody('hi', '901', now)).toEqual({
      properties: { hs_note_body: 'hi', hs_timestamp: now },
      associations: [
        { to: { id: '901' }, types: [{ associationCategory: 'HUBSPOT_DEFINED', associationTypeId: 202 }] },
      ],
    });
  });
});

describe('owner ids', () => {
  const client = {
    display_name: 'Stringybark Plumbing & Gas',
    ghl_location_id: 'loc-1',
    ghl_pipeline_id: 'pipe-1',
    settings: { crm_owner_ids: { 'Dan (on call)': { ghl: 'usr-dan', hubspot: '71000001' } } },
  };
  it('sends the CRM user id for a configured staff name, never the name', () => {
    expect(crmOwnerId(client, 'ghl', 'Dan (on call)')).toBe('usr-dan');
    expect(crmOwnerId(client, 'hubspot', 'Dan (on call)')).toBe('71000001');
    expect(crmOwnerId(client, 'ghl', 'usr-dan')).toBe('usr-dan');
    expect(
      ghlOpportunityBody(client, 'c-1', { contact_id: 'x' }, { owner: 'Dan (on call)' }, 'sms', false)
        .assignedTo,
    ).toBe('usr-dan');
    expect(
      ghlTaskBody({ title: 'Call back', assignee: 'Dan (on call)' }, '', '2026-12-01T00:00:00Z', client)
        .assignedTo,
    ).toBe('usr-dan');
  });
  it('leaves an unmapped name unassigned', () => {
    expect(crmOwnerId(client, 'ghl', 'Someone new')).toBeUndefined();
    expect(
      'assignedTo' in
        ghlTaskBody({ title: 'Call back', assignee: 'Someone new' }, '', '2026-12-01T00:00:00Z', client),
    ).toBe(false);
    expect(
      hubspotTaskBody({ title: 'Call', assignee: 'Someone new' }, '', '1', '2026-12-01T00:00:00Z', client)
        .properties,
    ).not.toHaveProperty('hubspot_owner_id');
  });
});

describe('opportunity stage', () => {
  it('only moves forward: an earlier stage asked for keeps the later one', () => {
    // A call-back, an emergency or a missed call after a booking.
    expect(stageToWrite('booked', 'new')).toBe('booked');
    expect(stageToWrite('booked', 'qualified')).toBe('booked');
    expect(stageToWrite('won', 'booked')).toBe('won');
    expect(stageToWrite('qualified', 'new')).toBe('qualified');
    expect(stageToWrite('new', 'booked')).toBe('booked');
    expect(stageToWrite('booked', 'won')).toBe('won');
  });
  it('writes what is asked for when the current stage is unknown, and keeps it when nothing is asked', () => {
    expect(stageToWrite(null, 'new')).toBe('new');
    expect(stageToWrite(undefined, 'booked')).toBe('booked');
    expect(stageToWrite('booked', undefined)).toBe('booked');
    expect(stageToWrite(null, undefined)).toBe('new');
  });
  it('closes as lost when asked, and reopens a lost deal at whatever comes next', () => {
    expect(stageToWrite('booked', 'lost')).toBe('lost');
    expect(stageToWrite('lost', 'new')).toBe('new');
  });
  it('reads a GHL stage id back as the stage it stands for', () => {
    expect(ghlStageFromId(client, 'stage-booked')).toBe('booked');
    expect(ghlStageFromId(client, 'won')).toBe('won');
    expect(ghlStageFromId(client, 'stg-unknown')).toBeNull();
    expect(ghlStageFromId(client, undefined)).toBeNull();
  });
});
