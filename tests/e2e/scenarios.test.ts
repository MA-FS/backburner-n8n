// The eight scenarios, run the way visitors run them: one browser session per scenario, all at once, each
// clicking its button on the demo console and waiting for the checklist.
//
// Straight after n8n starts, the first execution of each workflow also loads node types and compiles Code
// nodes, so a cold batch proves boot and outcomes: every step sent, and every expected observation in
// fixtures/scenarios.json (events with their exact counts, SQL, mock state, absences) true once the run has
// settled; a check may miss its deadline, but by no more than the first-run allowance (FIRST_RUN_ALLOWANCE_MS
// in scenario-runs.ts). `scripts/e2e.sh` runs the platform smoke first, which sends a signed GHL intake and
// runs the replay agent once, so those workflows are not cold here; the others are. A second batch on fresh
// tenants, once every workflow has run, must send every step and pass every check within its deadline, as a
// visitor of a warm install sees it (the hosted console warms n8n before admitting anyone). Then the headline figures the client documents quote are checked against what
// the runs wrote. A failure prints each card with its deadlines and each tenant's trace on the run's clock;
// SCENARIO_TRACE=1 prints the traces on success too.
//   CONSOLE_URL=http://127.0.0.1:3000 PORT_OFFSET=0 npx vitest run tests/e2e/scenarios.test.ts
import { beforeAll, describe, expect, it } from 'vitest';
import { lit, one, rows } from '../support/stack.js';
import { carrierSends } from './helpers.js';
import {
  coldProblems,
  describeBatch,
  eventualOutcomes,
  type Outcome,
  runAtOnce,
  type ScenarioRun,
  scenarios,
  warmProblems,
} from './scenario-runs.js';

const base = process.env.CONSOLE_URL?.replace(/\/$/, '');
const ids = scenarios.map((s) => s.id);
const trace = process.env.SCENARIO_TRACE === '1';
/** Reports and isolation read the database through `docker compose exec`, slow on a busy host. */
const REPORT_MS = 120_000;

/** Each visitor's tenant is their own: distinct, and holding no other scenario's events. */
function expectIsolated(runs: ScenarioRun[]) {
  expect(new Set(runs.map((r) => r.tenant)).size).toBe(ids.length);
  const scenarioOf = runs.map((r) => `(${lit(r.tenant)}, ${lit(r.id)})`).join(', ');
  const foreign = rows<{ tenant_id: string; n: number }>(
    `SELECT e.tenant_id, count(*)::int AS n FROM events e JOIN (VALUES ${scenarioOf}) AS v(tenant_id, scenario_id)
       ON v.tenant_id = e.tenant_id
     WHERE e.payload->>'scenario_id' IS NOT NULL AND e.payload->>'scenario_id' <> v.scenario_id
     GROUP BY e.tenant_id`,
  );
  expect(foreign).toEqual([]);
}

const tenantOf = (runs: ScenarioRun[], id: string) => runs.find((r) => r.id === id)?.tenant;

/** First text: from the missed call being stored to the carrier (the GHL mock) creating the text-back. */
async function firstText(tenant: string | undefined) {
  // On the mock's own clock (its request log stamps the moment the message existed), as the client documents
  // state it; n8n's own record of the acceptance is printed beside it.
  const stored = one<{ at: string; recorded: number | null }>(
    `SELECT (SELECT min(received_at) FROM inbox WHERE tenant_id = '${tenant}') AS at,
            extract(epoch FROM (SELECT min(accepted_at) FROM messages WHERE tenant_id = '${tenant}' AND direction = 'outbound')
                             - (SELECT min(received_at) FROM inbox WHERE tenant_id = '${tenant}'))::float AS recorded`,
  );
  const created = (await carrierSends(String(tenant)))
    .filter((r) => r.status < 300)
    .map((r) => Date.parse(r.at))
    .sort((a, b) => a - b)[0];
  return {
    carrier: created === undefined ? null : (created - Date.parse(stored.at)) / 1000,
    recorded: stored.recorded,
  };
}

/** Scenario 3's figures: the enrolment, send, window and suppression numbers the ROI report quotes. */
function expectCampaignFigures(tenant: string | undefined) {
  const enq = one<{ p: Record<string, number> }>(
    `SELECT payload AS p FROM events WHERE tenant_id = '${tenant}' AND type = 'campaign.enqueued'`,
  ).p;
  expect(enq).toMatchObject({ candidates: 50, enrolled: 35, quoted_value_cents: 7170500 });
  const sent = rows(`SELECT 1 FROM events WHERE tenant_id = '${tenant}' AND type = 'campaign.touch_sent'`);
  expect(sent).toHaveLength(13);
  expect(
    one<{ n: number }>(
      `SELECT count(*)::int AS n FROM outbox WHERE tenant_id = '${tenant}' AND status = 'held' AND hold_reason = 'unknown_timezone'`,
    ).n,
  ).toBe(1);
  expect(
    rows(`SELECT 1 FROM messages m JOIN suppressions s ON s.tenant_id = m.tenant_id AND s.contact_id = m.contact_id
          WHERE m.tenant_id = '${tenant}' AND m.direction = 'outbound'`),
  ).toHaveLength(0);
}

describe.skipIf(!base)('all eight scenarios through the console', () => {
  let cold: ScenarioRun[] = [];
  const coldOutcomes = new Map<string, Outcome[]>();
  beforeAll(async () => {
    cold = await runAtOnce(base as string, ids);
    for (const run of cold) coldOutcomes.set(run.id, await eventualOutcomes(run));
  }, 360_000);

  it(
    'reach every outcome straight after n8n starts, eight visitors at once',
    () => {
      const problems = cold.flatMap((run) => coldProblems(run, coldOutcomes.get(run.id) ?? []));
      const report = describeBatch('first runs after n8n started', cold, {
        outcomes: coldOutcomes,
        timelines: trace || problems.length > 0,
      });
      console.log(report);
      expect(problems, report).toEqual([]);
    },
    REPORT_MS,
  );

  it(
    'keep each visitor in their own tenant straight after n8n starts',
    () => expectIsolated(cold),
    REPORT_MS,
  );

  describe('once every workflow has run', () => {
    let warm: ScenarioRun[] = [];
    beforeAll(async () => {
      warm = await runAtOnce(base as string, ids);
    }, 300_000);

    it(
      'pass with every step sent and every observation green, eight visitors at once',
      () => {
        const problems = warm.flatMap(warmProblems);
        const report = describeBatch('runs on a warm n8n, fresh tenants', warm, {
          timelines: trace || problems.length > 0,
        });
        console.log(report);
        expect(warm.map((r) => r.id)).toEqual(ids);
        expect(problems, report).toEqual([]);
      },
      REPORT_MS,
    );

    it('keep each visitor in their own tenant', () => expectIsolated(warm), REPORT_MS);

    it('produce the figures the client documents quote', async () => {
      // The batches above share n8n with seven other visitors. The first-text figure is taken from one more
      // missed call on its own, once those workflows have run: a running install pays the first-execution
      // cost once, and the hosted demo warms n8n before admitting visitors. The first run after boot is
      // printed beside it.
      const afterBoot = await firstText(tenantOf(cold, 's1-missed-call-booking'));
      const [solo] = await runAtOnce(base as string, ['s1-missed-call-booking']);
      if (!solo) throw new Error('the s1 run did not start');
      expect(solo.card.status, describeBatch('one more missed call', [solo], { timelines: true })).toBe(
        'passed',
      );
      const steady = await firstText(solo.tenant);
      console.log(
        `missed call to first text at the carrier: ${steady.carrier?.toFixed(2)} s (n8n recorded acceptance ${steady.recorded?.toFixed(2)} s); first run after boot: ${afterBoot.carrier?.toFixed(2)} s (recorded ${afterBoot.recorded?.toFixed(2)} s)`,
      );
      expect(afterBoot.carrier).not.toBeNull();
      expect(steady.carrier).not.toBeNull();
      expect(steady.carrier).toBeGreaterThan(0);
      // A miss prints the solo run's trace: which execution the time went to (queue, start, work).
      const why =
        (steady.carrier ?? 0) >= 2 ? describeBatch('one more missed call', [solo], { timelines: true }) : '';
      expect(steady.carrier, why).toBeLessThan(2);
      expectCampaignFigures(tenantOf(cold, 's3-stale-quote-reactivation'));
      expectCampaignFigures(tenantOf(warm, 's3-stale-quote-reactivation'));
    }, 300_000);
  });
});
