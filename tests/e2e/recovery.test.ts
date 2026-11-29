// Crash recovery against a running stack. n8n is killed (SIGKILL) right after it acknowledged two inbound
// webhooks and before it processed them, and again while a turn is inside its model call; each time it is
// restarted and the sweep finishes the work. This file restarts n8n, so it runs on its own, after
// the other stack suites (scripts/e2e.sh sets CRASH_TESTS=1):
//   STACK_TESTS=1 CRASH_TESTS=1 PORT_OFFSET=<n> npx vitest run tests/e2e/recovery.test.ts
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  admin,
  compose,
  createTenant,
  drain,
  dropTenants,
  events,
  eventually,
  ops,
  rows,
  seedTouch,
  setClock,
  sql,
  throughout,
  touch,
  webhooksRegistered,
} from '../support/stack.js';
import { carrierMessages, deliverGhl, fault, ghlInbound, LLM_TENANT, parkedAt, release } from './helpers.js';

const crashTests = process.env.STACK_TESTS === '1' && process.env.CRASH_TESTS === '1';
const DEMO_CLOCK = '2026-12-01T10:00:00+11:00'; // Tuesday 10:00 Melbourne
const tenants: string[] = [];

/**
 * Starts n8n again after a kill, as a supervisor restarts a crashed process, and waits for its webhooks. Only
 * n8n starts (--no-deps): bringing it up with its dependencies would run bootstrap again first (migrations,
 * seeds, importing and publishing every workflow), which is a redeploy, not a crash restart.
 */
async function restartN8n() {
  execFileSync(
    join(import.meta.dirname, '../../scripts/stack.sh'),
    ['up', '-d', '--no-deps', '--wait', 'n8n'],
    {
      cwd: join(import.meta.dirname, '../..'),
      env: process.env,
      stdio: 'ignore',
    },
  );
  await webhooksRegistered();
}

/** A tenant whose demo clock is pinned in the workflows' database and in the mocks. */
async function crashTenant(prefix: string) {
  const t = createTenant(prefix);
  tenants.push(t);
  setClock(t, DEMO_CLOCK);
  await admin(t, '/clock', { now: DEMO_CLOCK });
  return t;
}

/**
 * The sweep acknowledges before it works and the scheduled sweep runs every minute, so no response proves
 * the work is over: after the last sweep the counts are watched for this long, and a duplicate fails at once.
 */
const QUIET_MS = 8000;

const conversationOf = (tenant: string, phone: string) =>
  rows<{ conversation_id: string }>(
    `SELECT v.conversation_id FROM conversations v JOIN contacts c USING (contact_id)
     WHERE v.tenant_id = '${tenant}' AND c.phone_e164 = '${phone}'`,
  )[0]?.conversation_id;

describe.skipIf(!crashTests)('recovery after a crash between acknowledgement and processing', () => {
  afterAll(() => {
    dropTenants(tenants);
  });

  it('a message acknowledged just before n8n dies is answered once, and a STOP sent then still suppresses', async () => {
    const t = await crashTenant('crash');
    const askPhone = '+61491579022';
    const stopPhone = '+61491579415';
    // The STOP comes from an enrolled contact with a touch still to go.
    const seeded = seedTouch(t, { phone: stopPhone, state: 'VIC', due: '2026-12-02T10:00:00+11:00' });

    const [ask, stop] = await Promise.all([
      deliverGhl(
        t,
        ghlInbound(
          t,
          'ask-1',
          askPhone,
          'Hi, our kitchen tap has been dripping for a week. Could someone look at it?',
        ),
      ),
      deliverGhl(t, ghlInbound(t, 'stop-1', stopPhone, 'STOP')),
    ]);
    expect([ask.status, stop.status]).toEqual([200, 200]);
    // Both executions are now in the 4 s quiet period. Kill n8n outright.
    compose(['kill', '-s', 'SIGKILL', 'n8n']);

    // The STOP was applied before the acknowledgement, so it survived the crash.
    expect(
      rows(`SELECT 1 FROM suppressions s JOIN contacts c USING (contact_id)
            WHERE s.tenant_id = '${t}' AND c.phone_e164 = '${stopPhone}' AND s.channel = 'all'`),
    ).toHaveLength(1);
    expect(touch(seeded.outbox_id)).toMatchObject({ status: 'cancelled', hold_reason: 'opt_out' });
    // Neither turn ran; both messages wait in the inbox.
    expect(events(t, 'agent.turn_started')).toHaveLength(0);
    expect(rows(`SELECT 1 FROM inbox WHERE tenant_id = '${t}' AND status = 'received'`)).toHaveLength(2);

    await restartN8n();
    await ops('ops/inbox-sweep', t, { grace_seconds: 0 });

    const askConversation = conversationOf(t, askPhone);
    const answered = await eventually(
      () => events(t, 'sms.sent').filter((e) => e.payload.to === askPhone).length > 0,
      60_000,
    );
    expect(answered).toBe(true);
    await eventually(
      () => rows(`SELECT 1 FROM inbox WHERE tenant_id = '${t}' AND status <> 'done'`).length === 0,
      60_000,
    );
    // A second sweep finds nothing left to do.
    await ops('ops/inbox-sweep', t, { grace_seconds: 0 });
    const askTurns = () =>
      rows<{ conversation_id: string }>(
        `SELECT conversation_id FROM events WHERE tenant_id = '${t}' AND type = 'agent.turn_started'`,
      ).filter((e) => e.conversation_id === askConversation).length;
    const askSends = () => events(t, 'sms.sent').filter((e) => e.payload.to === askPhone).length;
    const settled = await throughout(
      () => ({ turns: askTurns(), sends: askSends() }),
      (n) => n.turns <= 1 && n.sends <= 1,
      QUIET_MS,
    );
    expect(settled).toEqual({ turns: 1, sends: 1 });
    expect(await carrierMessages(t, askPhone)).toHaveLength(1); // the carrier's own record
    expect(await carrierMessages(t, stopPhone)).toHaveLength(0);
    expect(events(t, 'inbound.recovered').length).toBeGreaterThanOrEqual(1);
    // The opted-out contact gets nothing, from the agent or the campaign.
    expect(events(t, 'sms.sent').filter((e) => e.payload.to === stopPhone)).toHaveLength(0);
    await drain(t, '2026-12-02T10:00:00+11:00');
    expect(events(t, 'campaign.touch_sent')).toHaveLength(0);
  }, 300_000);

  it('n8n dies while a turn is inside its model call: after the lease runs out the sweep answers it, once', async () => {
    const t = await crashTenant('crash-mid');
    sql(`UPDATE client_config SET limits = limits || '{"debounce_seconds": 1, "turn_lease_seconds": 10}'::jsonb
         WHERE tenant_id = '${t}';`);
    const phone = '+61491579876';
    // The turn claims the message and parks inside its model call; n8n is killed there.
    await fault(LLM_TENANT, 'anthropic', '*', [{ status: 200, hold: 'crash-model' }]);
    const ask = await deliverGhl(
      t,
      ghlInbound(t, 'mid-1', phone, 'Hi, the toilet keeps running. Can someone come out this week?'),
    );
    expect(ask.status).toBe(200);
    await parkedAt(LLM_TENANT, 'crash-model', 30_000);
    expect(rows(`SELECT 1 FROM inbox WHERE tenant_id = '${t}' AND status = 'processing'`)).toHaveLength(1);
    compose(['kill', '-s', 'SIGKILL', 'n8n']);
    await release(LLM_TENANT, 'crash-model');
    expect(await carrierMessages(t, phone)).toHaveLength(0);

    await restartN8n();
    // The dead turn's lease runs out; the sweep re-queues its batch and a recovery turn answers it. The restart
    // outlasts the 10 s lease, so the scheduled sweep may already have done that by now: wait for either.
    await eventually(
      () =>
        rows(
          `SELECT 1 FROM inbox WHERE tenant_id = '${t}' AND (status = 'done' OR (status = 'processing' AND lease_until < now()))`,
        ).length === 1,
      60_000,
      250,
    );
    await ops('ops/inbox-sweep', t, { grace_seconds: 0 });
    await eventually(
      () => rows(`SELECT 1 FROM inbox WHERE tenant_id = '${t}' AND status = 'done'`).length === 1,
      60_000,
    );
    await ops('ops/inbox-sweep', t, { grace_seconds: 0 });
    const turns = await throughout(
      () => events(t, 'agent.turn_started').length,
      (n) => n <= 2,
      QUIET_MS,
    );
    expect(await carrierMessages(t, phone)).toHaveLength(1);
    expect(
      rows<{ attempts: number }>(`SELECT attempts FROM inbox WHERE tenant_id = '${t}'`)[0]?.attempts,
    ).toBe(2);
    expect(turns).toBe(2); // the one that died, and the recovery
    expect(events(t, 'inbound.recovered')).toHaveLength(1);
  }, 300_000);
});
