// Scenario runs through the console for tests/e2e/scenarios.test.ts: a batch of visitors at once, the
// deadline-free check of what each run produced, and the timing report that explains a miss.
//
// Two different questions are asked of a run. The run card answers "did every effect happen within its
// deadline", which is what the fixture promises a visitor of a warm install. `eventualOutcomes` answers "did
// every effect happen, exactly as often as it should, and nothing that must not": the same observations read
// straight from the database and the mocks with no clock, which is what a cold install straight after boot
// must still get right while n8n loads node types and compiles Code nodes on first use.
import type { ConsoleEvent } from '../../contracts/events.js';
import { eventMatches, type Obs, STATE_POLL_MS } from '../../src/console/scenarios/observations.js';
import { loadScenarios } from '../agent/scenario-runner.js';
import { admin, lit, poll, rows, sql } from '../support/stack.js';
import { type CheckRow, type RunCard, Visitor } from './visitor.js';

export type Scenario = ReturnType<typeof loadScenarios>['scenarios'][number];
export const scenarios = loadScenarios().scenarios;
export const scenario = (id: string): Scenario => {
  const s = scenarios.find((x) => x.id === id);
  if (!s) throw new Error(`scenario ${id} missing from fixtures/scenarios.json`);
  return s;
};

export type ScenarioRun = { id: string; tenant: string; card: RunCard };

/** Runs the scenarios the way visitors do: one browser session each, all clicked at once. */
export async function runAtOnce(base: string, ids: string[], timeoutMs = 240_000): Promise<ScenarioRun[]> {
  return Promise.all(
    ids.map(async (id) => {
      const v = new Visitor(base);
      await v.open();
      const tenant = await v.click(id);
      return { id, tenant, card: await v.finish(timeoutMs) };
    }),
  );
}

// ---- outcomes without a clock -------------------------------------------------------------------------------

/** One observation judged on the tenant's final state; `at_ms` is when an event check's expected occurrence
 *  was stored (the count-th match, or the first), on the run's clock. */
export type Outcome = { index: number; kind: Obs['kind']; ok: boolean; detail: string; at_ms?: number };

/** After the card's verdict, how long a cold run's effects may take to arrive before the final read. */
const COLD_SETTLE_MS = 30_000;

/**
 * How much later than its deadline an effect may be on n8n's first executions after boot. The first run of a
 * workflow loads its node types and compiles its Code nodes, which costs a few seconds once; this allows for
 * that and no more, so a first pass that is slower than a cold start explains still fails. The tightest
 * deadline it applies to is scenario 2's 8 s emergency rule, whose 4 s quiet period leaves the least room.
 * State checks get it on top of their sampling allowance, and the runner keeps sampling them through it.
 */
export const FIRST_RUN_ALLOWANCE_MS = 5000;

const tenantEvents = (tenant: string) =>
  rows<ConsoleEvent>(`SELECT * FROM events WHERE tenant_id = ${lit(tenant)} ORDER BY event_id`);

/** A scenario SQL check, read-only, with the tenant in place of $1 (the runner binds it as a parameter). */
function sqlHolds(tenant: string, query: string): boolean {
  const q = query.trim().replace(/;$/, '').replaceAll('$1', lit(tenant));
  return sql(`BEGIN READ ONLY; SELECT ok FROM (${q}) q LIMIT 1; COMMIT;`) === 't';
}

async function evaluate(tenant: string, expect: Obs[], startedAt: number): Promise<Outcome[]> {
  const events = tenantEvents(tenant);
  const matching = (type: string, where?: Record<string, unknown>) =>
    events.filter((e) => eventMatches(e, type, where));
  const count = (type: string, where?: Record<string, unknown>) => matching(type, where).length;
  return Promise.all(
    expect.map(async (obs, index): Promise<Outcome> => {
      switch (obs.kind) {
        case 'event': {
          const hits = matching(obs.type, obs.where);
          const n = hits.length;
          const want = obs.count === undefined ? 'at least once' : `exactly ${obs.count}×`;
          const expected = hits[Math.max(0, (obs.count ?? 1) - 1)];
          return {
            index,
            kind: obs.kind,
            ok: obs.count === undefined ? n > 0 : n === obs.count,
            detail: `${obs.type} seen ${n}×, want ${want}`,
            ...(expected ? { at_ms: Date.parse(expected.created_at) - startedAt } : {}),
          };
        }
        case 'absent': {
          const n = count(obs.type, obs.where);
          return { index, kind: obs.kind, ok: n === 0, detail: `${obs.type} seen ${n}×, want never` };
        }
        case 'sql': {
          const ok = sqlHolds(tenant, obs.query);
          return {
            index,
            kind: obs.kind,
            ok,
            detail: `sql ${ok ? 'holds' : 'does not hold'}: ${obs.note ?? obs.query.slice(0, 80)}`,
          };
        }
        case 'mock': {
          const res = await admin(tenant, '/expect', { vendor: obs.vendor, expect: obs.expect });
          return {
            index,
            kind: obs.kind,
            ok: res.ok === true,
            detail: `${obs.vendor} mock ${res.ok === true ? 'shows' : 'lacks'} ${JSON.stringify(obs.expect)}`,
          };
        }
      }
    }),
  );
}

/**
 * Every expected observation, judged on what the tenant ends up with rather than when: waits up to `settleMs`
 * for the positive ones, then reads everything once more so exact counts and absences see the latest state.
 */
export async function eventualOutcomes(run: ScenarioRun, settleMs = COLD_SETTLE_MS): Promise<Outcome[]> {
  const { expect } = scenario(run.id);
  const startedAt = Date.parse(run.card.started_at);
  await poll(
    async () => (await evaluate(run.tenant, expect, startedAt)).every((o) => o.ok || o.kind === 'absent'),
    settleMs,
    1000,
  );
  return evaluate(run.tenant, expect, startedAt);
}

/** Whether a failed check on the card only says the effect was late or not there yet, not that it was wrong. */
export function missedDeadlineOnly(check: CheckRow, obs: Obs): boolean {
  if (check.status !== 'failed' || !check.note) return false;
  if (/^late: /.test(check.note) || check.note === 'not seen in time' || check.note === 'not true in time')
    return true;
  const seen = /^seen (\d+)×$/.exec(check.note);
  return seen !== null && obs.kind === 'event' && obs.count !== undefined && Number(seen[1]) < obs.count;
}

const stepProblems = (card: RunCard): string[] =>
  card.steps
    .filter((st) => st.status !== 'sent')
    .map((st) => `step ${st.index + 1} ${st.status} ${st.http ?? ''} ${st.error ?? ''}`.trim());

const checkProblem = (c: CheckRow) =>
  `check ${c.index} ${c.status}: ${c.label}${c.note ? ` (${c.note})` : ''}`;

/**
 * A check that missed only its deadline on a first run after boot, held to the first-run allowance: an event
 * by the time its expected occurrence was stored, a state check by the look that first saw it true. A state
 * check is late only when a look that began after the ceiling still saw it false; looks further apart than
 * that across the ceiling are a sampling problem, reported as one.
 */
function firstRunLateness(c: CheckRow, obs: Obs, outcome: Outcome | undefined): string | undefined {
  if (!('within_ms' in obs)) return undefined;
  const state = obs.kind === 'sql' || obs.kind === 'mock';
  const at = state ? c.at_ms : outcome?.at_ms;
  if (at === undefined) return state ? `check ${c.index} not true while the run lasted` : undefined;
  const ceiling = obs.within_ms + (state ? STATE_POLL_MS : 0) + FIRST_RUN_ALLOWANCE_MS;
  if (at <= ceiling) return undefined;
  if (state && (c.last_false_ms ?? -1) < ceiling)
    return `check ${c.index} could not be judged against the first-run allowance: not looked at between ${(c.last_false_ms ?? 0) / 1000} s and ${at / 1000} s`;
  return `check ${c.index} at ${at / 1000} s against ${obs.within_ms / 1000} s: later than the first-run allowance of ${FIRST_RUN_ALLOWANCE_MS / 1000} s`;
}

/**
 * What is wrong with a cold run: a step the stack refused or never sent, a check that failed for a reason
 * other than its deadline (a duplicate, a forbidden effect, a state that stopped holding, an unavailable
 * check), a check later than its deadline by more than the first-run allowance, or an outcome that is still
 * missing or wrong once the run has settled.
 */
export function coldProblems(run: ScenarioRun, outcomes: Outcome[]): string[] {
  const { expect } = scenario(run.id);
  const problems = stepProblems(run.card);
  for (const c of run.card.checks) {
    const obs = expect[c.index];
    if (c.status === 'passed') continue;
    if (obs && missedDeadlineOnly(c, obs)) {
      const late = firstRunLateness(
        c,
        obs,
        outcomes.find((o) => o.index === c.index),
      );
      if (late) problems.push(late);
      continue;
    }
    problems.push(checkProblem(c));
  }
  for (const o of outcomes) if (!o.ok) problems.push(`outcome ${o.index}: ${o.detail}`);
  return problems.map((p) => `${run.id}: ${p}`);
}

/** What is wrong with a run on a warm n8n: anything short of every step sent and every check passed in time. */
export function warmProblems(run: ScenarioRun): string[] {
  const problems = run.card.status === 'passed' ? [] : [`run ${run.card.status}`];
  problems.push(...stepProblems(run.card));
  for (const c of run.card.checks) if (c.status !== 'passed') problems.push(checkProblem(c));
  return problems.map((p) => `${run.id}: ${p}`);
}

// ---- reports ------------------------------------------------------------------------------------------------

const secs = (ms: number | null | undefined) =>
  ms === null || ms === undefined ? '-' : `${(ms / 1000).toFixed(1)}s`;

/** One line per check: the time it was satisfied (event: stored timestamp; state: polling look) and its deadline. */
function describeCard(run: ScenarioRun): string {
  const { expect } = scenario(run.id);
  const { card } = run;
  const lines = [`${run.id} [${run.tenant}]: ${card.status} in ${secs(card.duration_ms)}`];
  if (card.error) lines.push(`  could not run: ${card.error}`);
  for (const s of card.steps)
    lines.push(`  step ${s.index + 1} ${s.status} ${s.http ?? ''}${s.error ? ` ${s.error}` : ''} ${s.label}`);
  for (const c of card.checks) {
    const obs = expect[c.index];
    const deadline = obs && 'within_ms' in obs ? ` / ${secs(obs.within_ms)}` : '';
    const mark = c.status === 'passed' ? 'x' : c.status === 'failed' ? '!' : '?';
    const what = obs && 'type' in obs ? `${obs.type}: ` : '';
    lines.push(
      `  [${mark}] #${c.index} ${c.kind} ${what}${c.label} @${secs(c.at_ms)}${deadline}${c.note ? ` (${c.note})` : ''}`,
    );
  }
  return lines.join('\n');
}

type Execution = {
  id: string;
  workflowId: string;
  mode: string;
  status: string;
  createdAt: string;
  startedAt: string | null;
  stoppedAt: string | null;
};

/**
 * The tenant's trace on the run's clock: each event's stored time, the workflow and execution that wrote it,
 * and for each of those executions when n8n queued, started and finished it. That separates a slow start
 * (queue to start), slow work (start to the event) and the console's polling (event to the check's tick).
 */
function describeTimeline(run: ScenarioRun): string {
  const t0 = Date.parse(run.card.started_at);
  const rel = (iso: string | null) => (iso ? secs(Date.parse(iso) - t0) : '-');
  const events = tenantEvents(run.tenant);
  const ids = [...new Set(events.map((e) => e.execution_id).filter((x): x is string => Boolean(x)))];
  const executions = ids.length
    ? rows<Execution>(
        `SELECT id::text, "workflowId", mode, status, "createdAt", "startedAt", "stoppedAt" FROM execution_entity
         WHERE id::text IN (${ids.map(lit).join(', ')}) ORDER BY id`,
        'n8n',
      )
    : [];
  const lines = [`${run.id} timeline (from the run's start, ${run.card.started_at}):`];
  for (const e of events)
    lines.push(
      `  ${rel(e.created_at).padStart(7)} ${e.type.padEnd(30)} ${e.workflow_id ?? ''} #${e.execution_id ?? ''}`,
    );
  for (const x of executions)
    lines.push(
      `  exec #${x.id} ${x.workflowId} ${x.mode} ${x.status}: queued ${rel(x.createdAt)}, started ${rel(x.startedAt)}, stopped ${rel(x.stoppedAt)}`,
    );
  return lines.join('\n');
}

/** The full report for a batch: each card, its eventual outcomes when known, and the timelines when wanted. */
export function describeBatch(
  label: string,
  runs: ScenarioRun[],
  opts: { outcomes?: Map<string, Outcome[]>; timelines?: boolean } = {},
): string {
  const parts = [`== ${label}`];
  for (const run of runs) {
    parts.push(describeCard(run));
    for (const o of opts.outcomes?.get(run.id) ?? [])
      parts.push(`  outcome #${o.index} ${o.ok ? 'ok' : 'WRONG'}: ${o.detail}`);
    if (opts.timelines) parts.push(describeTimeline(run));
  }
  return parts.join('\n');
}
