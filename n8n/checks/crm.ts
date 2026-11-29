// sub-crm-upsert-lead on GHL and HubSpot: what each CRM is sent and what is remembered, the update of an
// existing opportunity, and a CRM that keeps failing (one incident, from the Error Trigger).
import { rows, sql } from '../../tests/support/stack.js';
import { C, type Checks, call, check, type StubRequest, stub, waitFor } from './harness.js';

export const crmChecks: Checks = {
  async 'crm: GHL contact, opportunity, task and note, then an update'(tenant) {
    stub.clear();
    const conv = '00000000-0000-4000-8000-00000000c001';
    const inputs = {
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      contact: {
        contact_id: C.vic,
        phone_e164: '+61491570156',
        first_name: 'Alex',
        suburb: 'Coburg',
        state: 'VIC',
      },
      opportunity: { local_id: conv, stage: 'booked', value_cents: 12900 },
      task: { title: 'Confirm HWS model before the visit' },
      note: 'Leaking from the bottom; owner; Tue 9-11am.',
      source: 'missed_call',
    };
    const r = await call('sub-crm-upsert-lead', inputs);
    check(
      'ids for contact, opportunity and task',
      r.out.crm === 'ghl' &&
        Boolean(r.out.contact_external_id && r.out.opportunity_external_id && r.out.task_external_id),
      r.out,
    );
    const reqs = stub.requests();
    const opp = reqs.find((q) => q.path === '/ghl/opportunities/');
    check(
      'opportunity created in Booked with dollars and pipeline',
      opp?.method === 'POST' &&
        opp.body.pipelineStageId === 'stg-stringybark-booked' && // settings.ghl_stage_ids.booked
        opp.body.status === 'open' &&
        opp.body.monetaryValue === 129 &&
        opp.body.pipelineId === 'pipe-stringybark-jobs' &&
        opp.headers.version === '2021-07-28',
      opp?.body,
    );
    check(
      'task and note posted under the GHL contact',
      reqs.some((q) => /\/contacts\/ghl-contact-\d+\/tasks$/.test(q.path)) &&
        reqs.some((q) => q.path.endsWith('/notes')),
    );
    check(
      'opportunity mapping stored',
      sql(
        `SELECT external_id FROM crm_mappings WHERE tenant_id = '${tenant}' AND object = 'opportunity' AND local_id = '${conv}'`,
      ) === r.out.opportunity_external_id,
    );
    check(
      'crm trace events',
      sql(`SELECT count(*) FROM events WHERE tenant_id = '${tenant}' AND type LIKE 'crm.%'`) === '4',
    );
    stub.clear();
    const won = await call('sub-crm-upsert-lead', {
      ...inputs,
      opportunity: { local_id: conv, stage: 'won', value_cents: 48000 },
      task: {},
      note: '',
    });
    const put = stub.requests().find((q) => q.method === 'PUT');
    check(
      'second call updates the same opportunity (PUT, won)',
      put?.path === `/ghl/opportunities/${r.out.opportunity_external_id}` &&
        put.body.status === 'won' &&
        won.out.opportunity_external_id === r.out.opportunity_external_id,
      put,
    );
  },

  async 'crm: HubSpot contact, deal and note'(tenant) {
    stub.clear();
    const conv = '00000000-0000-4000-8000-00000000c002';
    const r = await call('sub-crm-upsert-lead', {
      tenant_id: tenant,
      client_id: 'quandong-street-dental',
      contact: { contact_id: C.qld, phone_e164: '+61491570159', first_name: 'Riley' },
      opportunity: { local_id: conv, stage: 'qualified' },
      task: {},
      note: 'New patient consult requested.',
      source: 'lead_form',
    });
    check(
      'hubspot ids',
      r.out.crm === 'hubspot' &&
        Boolean(r.out.contact_external_id && r.out.opportunity_external_id) &&
        r.out.task_external_id === null,
      r.out,
    );
    const reqs = stub.requests();
    const upsert = reqs.find((q) => q.path.endsWith('/contacts/batch/upsert')) as
      | StubRequest<{ inputs?: Array<{ idProperty?: string }> }>
      | undefined;
    const deal = reqs.find((q) => q.path === '/hubspot/crm/v3/objects/deals') as
      | StubRequest<{
          properties: { dealstage?: string };
          associations: Array<{ types: Array<{ associationTypeId: number }> }>;
        }>
      | undefined;
    check(
      'contact upserted on phone_e164',
      upsert?.body.inputs?.[0]?.idProperty === 'phone_e164' &&
        /^Bearer /.test(upsert.headers.authorization ?? ''),
      upsert?.body,
    );
    check(
      'deal in default pipeline, qualifiedtobuy, associated (type 3)',
      deal?.body.properties.dealstage === 'qualifiedtobuy' &&
        deal.body.associations[0]?.types[0]?.associationTypeId === 3,
      deal?.body,
    );
    check('no task call when task is empty', !reqs.some((q) => q.path.endsWith('/objects/tasks')));
  },

  async 'crm: a CRM that keeps failing fails the execution and the Error Trigger records it'(tenant) {
    const before = Number(sql(`SELECT count(*) FROM incidents WHERE workflow_id = 'sub-crm-upsert-lead'`));
    stub.fault({ path: '/contacts/upsert$', status: 500, times: 3 });
    const r = await call('sub-crm-upsert-lead', {
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      contact: { contact_id: C.noTz, phone_e164: '+61491570158' },
      opportunity: {},
      task: {},
      note: '',
      source: 'checks',
    });
    check('call fails', r.status >= 500 || /error/i.test(JSON.stringify(r.out)), r);
    const incidents = await waitFor(
      () =>
        rows(
          `SELECT tenant_id, client_id, class, node, workflow_id FROM incidents WHERE workflow_id = 'sub-crm-upsert-lead' ORDER BY incident_id DESC`,
        ),
      (found) => found.length > before,
    );
    const inc = incidents[0];
    check(
      'incident from the Error Trigger, attributed to the tenant and the failing node',
      incidents.length > before &&
        inc?.class === 'vendor_unavailable' &&
        inc.node === 'Upsert GHL contact' &&
        inc.tenant_id === tenant &&
        inc.client_id === 'stringybark-plumbing',
      inc,
    );
    await new Promise((r) => setTimeout(r, 3000));
    check(
      'the caller failing too does not open a second incident',
      sql(
        `SELECT count(*) FROM incidents WHERE message LIKE '%tenant=${tenant}%workflow=sub-crm-upsert-lead%'`,
      ) === '1',
    );
    stub.clearFaults();
  },
};
