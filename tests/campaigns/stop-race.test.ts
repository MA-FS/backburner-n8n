// Scenario 4: a natural-language STOP races a due send. The opt-out is caught by a rule (no model call),
// applied on every channel in one transaction, and every pending touch is cancelled, including one that a
// drain had already claimed. Needs a running stack: STACK_TESTS=1 npx vitest run tests/campaigns
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import scenarios from '../../fixtures/scenarios.json' with { type: 'json' };
import {
  callWorkflow,
  createTenant,
  drain,
  dropTenants,
  events,
  one,
  rows,
  seed,
  seedTouch,
  sql,
  stackUp,
  touch,
  workflowSql,
} from '../support/stack.js';

const S4 = scenarios.phone_allocation.s4_customer;
const tenants: string[] = [];
afterAll(() => {
  dropTenants(tenants);
}, 60_000);

const optOut = (tenant: string, contactId: string, enrollmentId: string | null, text: string) =>
  callWorkflow('campaign-reply-classify', {
    tenant_id: tenant,
    client_id: 'stringybark-plumbing',
    contact_id: contactId,
    enrollment_id: enrollmentId ?? '',
    message_text: text,
  });

describe.skipIf(!stackUp)('natural-language STOP (scenario 4)', () => {
  let tenant = '';
  let contact = { contact_id: '', enrollment_id: '' };

  beforeAll(async () => {
    tenant = createTenant('s4');
    tenants.push(tenant);
    await seed(tenant, 'stringybark-quotes', new Date());
    contact = one(`SELECT c.contact_id, e.enrollment_id FROM contacts c JOIN enrollments e USING (contact_id)
                   WHERE c.tenant_id = '${tenant}' AND c.phone_e164 = '${S4}'`);
  }, 60_000);

  it('is caught by the rule before any model call', async () => {
    const result = await optOut(
      tenant,
      contact.contact_id,
      contact.enrollment_id,
      'pls stop texting me mate',
    );
    expect(result).toEqual({ class: 'opt_out', confidence: 1, source: 'rule' });
    expect(events(tenant, 'guard.opt_out')).toHaveLength(1);
    expect(events(tenant, 'llm.call')).toHaveLength(0);
    expect(rows(`SELECT 1 FROM llm_calls WHERE tenant_id = '${tenant}'`)).toHaveLength(0);
  }, 60_000);

  it('suppresses every channel, withdraws consent and cancels the pending touches, all on the ledger', () => {
    expect(
      rows(`SELECT channel, reason FROM suppressions WHERE contact_id = '${contact.contact_id}'`),
    ).toEqual([{ channel: 'all', reason: 'opt_out' }]);
    const withdrawn = rows<{ channel: string }>(
      `SELECT channel FROM consent_events WHERE contact_id = '${contact.contact_id}' AND basis = 'withdrawn' ORDER BY channel`,
    );
    expect(withdrawn.map((r) => r.channel)).toEqual(['email', 'sms', 'voice']);
    const outbox = rows<{ status: string }>(
      `SELECT status FROM outbox WHERE contact_id = '${contact.contact_id}' ORDER BY outbox_id`,
    );
    expect(outbox.map((o) => o.status)).toEqual(['sent', 'cancelled', 'cancelled']);
    const ledger = rows<{ kind: string }>(
      `SELECT kind FROM ledger WHERE contact_id = '${contact.contact_id}' AND kind <> 'consent_recorded' ORDER BY ledger_id`,
    );
    expect(ledger.map((l) => l.kind)).toEqual([
      'opt_out',
      'suppression_applied',
      'touch_cancelled',
      'touch_cancelled',
    ]);
    expect(events(tenant, 'optout.touches_cancelled')[0]?.payload.cancelled).toBe(2);
    expect(
      one<{ status: string }>(
        `SELECT status FROM enrollments WHERE enrollment_id = '${contact.enrollment_id}'`,
      ).status,
    ).toBe('suppressed');
  });

  it("tomorrow's drain finds nothing to send them", async () => {
    await drain(tenant, new Date(Date.now() + 86_400_000).toISOString());
    expect(events(tenant, 'campaign.touch_sent').filter((e) => e.payload.to === S4)).toHaveLength(0);
    expect(
      rows(
        `SELECT 1 FROM outbox WHERE contact_id = '${contact.contact_id}' AND status IN ('pending', 'held', 'leased')`,
      ),
    ).toHaveLength(0);
  }, 60_000);

  it('a second STOP is harmless', async () => {
    await optOut(tenant, contact.contact_id, contact.enrollment_id, 'STOP');
    expect(rows(`SELECT 1 FROM suppressions WHERE contact_id = '${contact.contact_id}'`)).toHaveLength(1);
  }, 60_000);
});

describe.skipIf(!stackUp)('STOP while a touch is in flight', () => {
  it('cancels the claimed touch, keeps the lease token, and the carrier outcome cannot undo it', async () => {
    const tenant = createTenant('inflight');
    tenants.push(tenant);
    // Due in an hour, so the scheduled drain leaves it alone while the test plays the drain's part.
    const t = seedTouch(tenant, {
      phone: '+61491576398',
      state: 'VIC',
      due: new Date(Date.now() + 3_600_000).toISOString(),
    });
    // A drain has claimed the touch and is about to call the carrier.
    const lease =
      sql(`UPDATE outbox SET status = 'leased', lease_token = gen_random_uuid(), lease_until = now() + interval '5 minutes'
                       WHERE outbox_id = ${t.outbox_id} RETURNING lease_token;`);
    await optOut(tenant, t.contact_id, t.enrollment_id, 'Please stop messaging me');
    expect(touch(t.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'opt_out' });
    expect(touch(t.outbox_id).outcome?.in_flight).toBe(true);
    const ledger = one<{ detail: { in_flight: boolean } }>(
      `SELECT detail FROM ledger WHERE ref = '${t.outbox_id}' AND kind = 'touch_cancelled'`,
    );
    expect(ledger.detail.in_flight).toBe(true);

    // The fence the sender takes immediately before the carrier refuses the claimed touch...
    sql(`INSERT INTO messages (tenant_id, client_id, contact_id, direction, channel, purpose, body, provider, status,
                               author, business_key, dispatch_state, dispatch_token, dispatch_until)
         VALUES ('${tenant}', 'stringybark-plumbing', '${t.contact_id}', 'outbound', 'sms', 'marketing', 'about to go',
                 'ghl', 'queued', 'template', 'inflight:${t.outbox_id}', 'claimed', 'a0000000-0000-4000-8000-000000000001',
                 now() + interval '2 minutes');`);
    const gate = one<{ gate: { ok: boolean; reason: string } }>(
      `SELECT begin_dispatch('${tenant}', m.message_id, m.dispatch_token, 'marketing', ${t.outbox_id}, '${lease}'::uuid) AS gate
       FROM messages m WHERE m.tenant_id = '${tenant}' AND m.business_key = 'inflight:${t.outbox_id}'`,
    ).gate;
    expect(gate).toMatchObject({ ok: false });
    expect(['outbox_lease_lost', 'suppressed']).toContain(gate.reason);
    // ...and if the carrier had already accepted it, recording the result keeps the cancellation.
    workflowSql('campaign-outbox-drain', 'Record SMS outcome', [
      t.outbox_id,
      lease,
      JSON.stringify({ status: 'sent', provider_sid: 'SMtest', segments: 1 }),
      new Date().toISOString(),
      'test-run',
      '+61491576398',
      'campaign-outbox-drain',
      'test',
    ]);
    const after = touch(t.outbox_id);
    expect(after.status).toBe('cancelled');
    expect(after.outcome?.cancelled_in_flight).toBe(true);
    expect(after.outcome?.status).toBe('sent');
  }, 60_000);
});
