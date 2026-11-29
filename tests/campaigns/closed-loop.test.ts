// Scenario 5: a thin ServiceM8 webhook -> re-fetch the job -> CRM opportunity Won with the invoiced amount ->
// a check-in with the review link for every customer (no review gating). Also: duplicate deliveries, a second
// change event for the same job, a suppressed customer, and a reactivated quote being accepted.
// Needs a running stack: STACK_TESTS=1 npx vitest run tests/campaigns
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedUuid } from '../../fixtures/seed/packs.js';
import {
  callWorkflow,
  createTenant,
  drain,
  dropTenants,
  events,
  eventually,
  loadServiceM8,
  one,
  rows,
  seed,
  seedTouch,
  settled,
  sql,
  stackUp,
  touch,
  webhook,
} from '../support/stack.js';

// ServiceM8 does not sign webhooks; each subscription URL carries the client and a shared secret.
const QUERY = '?client=stringybark-plumbing&token=servicem8-local-webhook-secret';
const tenants: string[] = [];
afterAll(() => {
  dropTenants(tenants);
}, 60_000);

const thin = (uuid: string, time: string, fields = ['status', 'payment_received']) => ({
  object: 'job',
  entry: [{ changed_fields: fields, time, uuid }],
  resource_url: `https://api.servicem8.com/api_1.0/job/${uuid}.json`,
});

const verifierReady =
  stackUp &&
  (
    await callWorkflow<{ valid: boolean }>('sub-verify-signature', {
      scheme: 'servicem8',
      raw_body: '{}',
      headers: {},
      url: `http://n8n:5678/webhook/servicem8/job-updated${QUERY}`,
      tenant_id: 'local',
      client_id: 'stringybark-plumbing',
    }).catch(() => ({ valid: false }))
  ).valid;

// The suite needs the ServiceM8 verifier; when the stack is up and the probe fails, that is a failure, not a skip.
describe.skipIf(!stackUp)('ServiceM8 webhook verification', () => {
  it('accepts the subscription token for the client', () => {
    expect(verifierReady).toBe(true);
  });
});

describe.skipIf(!stackUp)('job completed -> closed loop (scenario 5)', () => {
  let tenant = '';
  let jobUuid = '';

  beforeAll(async () => {
    tenant = createTenant('s5');
    tenants.push(tenant);
    const p = await seed(tenant, 'stringybark-completed-job', new Date(), { phone: '+61491570159' });
    jobUuid = p.refs.job_uuid ?? '';
  }, 60_000);

  it('acknowledges the thin webhook and closes the loop', async () => {
    const res = await webhook('servicem8/job-updated', tenant, thin(jobUuid, '2026-12-01 03:00:00'), QUERY);
    expect(res.status).toBe(200);
    // The webhook is acknowledged first (ServiceM8 retries anything slow); the work follows.
    await eventually(() => events(tenant, 'review.requested').length > 0);
    const won = events(tenant, 'crm.opportunity_won');
    expect(won).toHaveLength(1);
    expect(won[0]?.payload.value_cents).toBe(48_620);
    expect(events(tenant, 'job.completed')).toHaveLength(1);
    const requested = events(tenant, 'review.requested');
    expect(requested).toHaveLength(1);
    expect(requested[0]?.payload.gated).toBe(false);
    const checkin = one<{ purpose: string; template: string; status: string }>(
      `SELECT purpose, template, status FROM outbox WHERE tenant_id = '${tenant}' AND business_key = 'review-request:${jobUuid}'`,
    );
    expect(checkin).toEqual({
      purpose: 'transactional',
      template: 'review-request/sms-1',
      status: 'pending',
    });
    expect(one<{ status: string }>(`SELECT status FROM inbox WHERE tenant_id = '${tenant}'`).status).toBe(
      'done',
    );
  }, 60_000);

  it('ignores a duplicate delivery and does not mark the job won twice', async () => {
    await webhook('servicem8/job-updated', tenant, thin(jobUuid, '2026-12-01 03:00:00'), QUERY);
    await eventually(() => events(tenant, 'inbound.duplicate').length > 0);
    expect(events(tenant, 'inbound.duplicate')).toHaveLength(1);
    // A different change event for the same job (e.g. the invoice being emailed) is processed, but the
    // opportunity is already won and the check-in already queued.
    await webhook(
      'servicem8/job-updated',
      tenant,
      thin(jobUuid, '2026-12-01 03:05:00', ['invoice_sent']),
      QUERY,
    );
    expect(events(tenant, 'crm.opportunity_won')).toHaveLength(1);
    expect(
      rows(`SELECT 1 FROM outbox WHERE tenant_id = '${tenant}' AND business_key LIKE 'review-request:%'`),
    ).toHaveLength(1);
  }, 60_000);

  it('the drain sends the check-in inside conversational hours', async () => {
    const checkin = one<{ outbox_id: number }>(
      `SELECT outbox_id FROM outbox WHERE tenant_id = '${tenant}' AND business_key = 'review-request:${jobUuid}'`,
    );
    // A Tuesday 10:00 in Melbourne, after the check-in fell due: inside conversational hours (08:00-20:00).
    await drain(tenant, '2030-01-01T10:00:00+11:00');
    await settled(tenant);
    expect(touch(checkin.outbox_id).status).toBe('sent');
    expect(events(tenant, 'review.sent')).toHaveLength(1);
  }, 60_000);

  it('rejects a webhook without the shared secret', async () => {
    const res = await webhook(
      'servicem8/job-updated',
      tenant,
      thin(jobUuid, '2026-12-01 04:00:00'),
      '?client=stringybark-plumbing',
    );
    expect(res.status).toBe(401);
  }, 60_000);
});

describe.skipIf(!stackUp)('closed loop edge cases', () => {
  it('a suppressed customer still has the job marked won but gets no check-in', async () => {
    const tenant = createTenant('s5-supp');
    tenants.push(tenant);
    const phone = '+61491579212';
    const p = await seed(tenant, 'stringybark-completed-job', new Date(), { phone });
    sql(`INSERT INTO suppressions (tenant_id, client_id, contact_id, channel, reason)
         SELECT tenant_id, client_id, contact_id, 'all', 'opt_out' FROM contacts WHERE tenant_id = '${tenant}' AND phone_e164 = '${phone}';`);
    await webhook('servicem8/job-updated', tenant, thin(p.refs.job_uuid ?? '', '2026-12-01 03:00:00'), QUERY);
    await eventually(() => events(tenant, 'review.skipped').length > 0);
    expect(events(tenant, 'crm.opportunity_won')).toHaveLength(1);
    expect(events(tenant, 'review.skipped')[0]?.payload.reason).toBe('suppressed');
    expect(rows(`SELECT 1 FROM outbox WHERE tenant_id = '${tenant}'`)).toHaveLength(0);
  }, 60_000);

  it('a reactivated quote accepted in ServiceM8 ends its sequence', async () => {
    const tenant = createTenant('s5-accept');
    tenants.push(tenant);
    const uuid = seedUuid(`accept-test:${tenant}`);
    const t = seedTouch(tenant, {
      phone: '+61491579760',
      state: 'VIC',
      due: new Date(Date.now() + 86_400_000).toISOString(),
      sourceRef: uuid,
    });
    await loadServiceM8(tenant, {
      job: [
        { uuid, active: 1, status: 'Work Order', total_invoice_amount: '1450.00', generated_job_id: '3001' },
      ],
    });
    const res = await webhook(
      'servicem8/job-updated',
      tenant,
      thin(uuid, '2026-12-01 05:00:00', ['status']),
      QUERY,
    );
    expect(res.status).toBe(200);
    await eventually(() => events(tenant, 'campaign.quote_accepted').length > 0);
    expect(touch(t.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'quote_accepted' });
    expect(
      one<{ status: string }>(`SELECT status FROM enrollments WHERE enrollment_id = '${t.enrollment_id}'`)
        .status,
    ).toBe('booked');
    expect(events(tenant, 'campaign.quote_accepted')).toHaveLength(1);
  }, 60_000);
});
