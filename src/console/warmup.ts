// Warms n8n after it starts, before a visitor needs it.
//
// The first execution of each workflow after n8n boots is several times slower than later ones (node types
// load and Code nodes compile on first use), enough for a scenario's checks to miss their deadlines. So the
// console watches the health of n8n and the sandbox and, whenever both come up (console start, or after a
// restart or redeploy of either), runs every scenario once in throwaway sessions and then deletes them. Those
// sessions are kind 'warmup': they never take a visitor slot. A warm-up in which nothing passed runs again.
//
// While n8n is down or warming, warmupStatus() says so and the page shows a short "getting ready" state with
// the scenario buttons disabled, instead of letting a visitor start a run that would miss its deadlines.
import { scenarios } from './scenarios/catalog.js';
import { runFor, startRun, stopRun } from './scenarios/runner.js';
import { admitSession, endSession } from './sessions.js';
import { settings } from './settings.js';

const POLL_MS = 5_000;
const SETTLE_MS = 8_000; // production webhooks register a few seconds after n8n reports healthy
const RUN_LIMIT_MS = 180_000;
/** First guess at a warm-up's length; replaced by the last measured one. */
const FIRST_GUESS_MS = 70_000;

export type WarmupStatus =
  | { state: 'ready' }
  | { state: 'waiting_for_n8n' }
  | { state: 'warming'; startedAt: number; expectedMs: number };

let n8nUp: boolean | undefined;
let failures = 0;
let warming = false;
let again = false;
let started = false;
let warmingSince = 0;
let lastDurationMs = FIRST_GUESS_MS;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * What a visitor should be told. Always ready when the watcher is not running (local stacks, tests): only a
 * console that warms n8n holds visitors back.
 */
export function warmupStatus(): WarmupStatus {
  if (!started) return { state: 'ready' };
  if (warming) return { state: 'warming', startedAt: warmingSince, expectedMs: SETTLE_MS + lastDurationMs };
  if (n8nUp !== true || again) return { state: 'waiting_for_n8n' };
  return { state: 'ready' };
}

async function healthy(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    await res.arrayBuffer().catch(() => undefined);
    return res.ok;
  } catch {
    return false;
  }
}

/** A run needs n8n and the sandbox (mocks, signer, clock); the warm-up waits for both. */
async function n8nHealthy(): Promise<boolean> {
  const [n8n, sandbox] = await Promise.all([
    healthy(`${settings.n8nUrl}/healthz`),
    healthy(`${settings.sandboxUrl}/healthz`),
  ]);
  return n8n && sandbox;
}

/** Runs every scenario once, in parallel, in warm-up sessions that are deleted afterwards. */
export async function warmUp(): Promise<{ passed: number; total: number; seconds: number }> {
  const t0 = Date.now();
  const list = scenarios();
  const results = await Promise.all(
    list.map(async (scenario) => {
      const admitted = await admitSession('warmup', null, 'scenario', { scenario_id: scenario.id });
      if (!admitted.ok) return false;
      const { session } = admitted;
      try {
        startRun(session.tenantId, scenario);
        const deadline = Date.now() + RUN_LIMIT_MS;
        while (runFor(session.tenantId)?.status === 'running' && Date.now() < deadline) await sleep(1000);
        return runFor(session.tenantId)?.status === 'passed';
      } finally {
        stopRun(session.tenantId);
        await endSession(session.sid).catch(() => {});
      }
    }),
  );
  return {
    passed: results.filter(Boolean).length,
    total: list.length,
    seconds: Math.round((Date.now() - t0) / 1000),
  };
}

type TickDeps = { healthy: () => Promise<boolean>; run: typeof warmUp; settleMs: number };
const LIVE: TickDeps = { healthy: () => n8nHealthy(), run: () => warmUp(), settleMs: SETTLE_MS };

/** One look at n8n's health, warming it when it has just come up. Exported for tests (with stand-ins). */
export async function warmupTick(deps: TickDeps = LIVE): Promise<void> {
  const healthy = await deps.healthy();
  // One slow health check under load is not a restart: n8n counts as down after two misses in a row.
  failures = healthy ? 0 : failures + 1;
  const up = healthy || (n8nUp === true && failures < 2);
  const cameUp = up && n8nUp !== true;
  n8nUp = up;
  if (cameUp && warming) again = true; // n8n restarted mid warm-up: run it once more afterwards
  if (warming || !up || !(cameUp || again)) return;
  again = false;
  warming = true;
  warmingSince = Date.now();
  try {
    await sleep(deps.settleMs);
    const r = await deps.run();
    // A cold n8n is expected to miss some deadlines here; that is the point of running it first. A run in
    // which nothing passed warmed nothing (the stack went away mid-run): do it again on the next tick.
    if (r.passed === 0) again = true;
    else lastDurationMs = Math.max(20_000, r.seconds * 1000);
    console.log(`[console] n8n warm-up: ${r.passed}/${r.total} scenarios passed in ${r.seconds}s`);
  } catch (err) {
    // Nothing was warmed: hold visitors back and run it again on the next tick.
    again = true;
    console.error(`[console] n8n warm-up failed: ${(err as Error).message}`);
  } finally {
    warming = false;
  }
}

/** Starts watching n8n. Call once per console process. */
export function startWarmupWatch(): void {
  started = true;
  const timer = setInterval(() => void warmupTick(), POLL_MS);
  timer.unref();
  void warmupTick();
}

/** Test hook: put the watcher into a given state without n8n. */
export function setWarmupStateForTests(s: { started: boolean; up?: boolean; warming?: boolean }): void {
  started = s.started;
  n8nUp = s.up;
  warming = s.warming ?? false;
  warmingSince = Date.now();
  again = false;
}
