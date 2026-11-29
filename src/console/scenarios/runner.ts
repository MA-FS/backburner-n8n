// Scenario runner. Sends a scenario's steps to the stack at their offsets (signed vendor webhooks to fixed
// n8n paths, ops webhooks with the ops token, sandbox admin actions), then ticks off the expected
// observations as the workflows produce them. It only ever calls paths named in fixtures/scenarios.json.
import { TENANT_HEADER } from '../../../contracts/common.js';
import { pool, withTransaction } from '../../lib/db.js';
import { within } from '../../lib/within.js';
import { eventsFor, publish } from '../feed.js';
import { recordSent } from '../phone.js';
import { settings } from '../settings.js';
import { readVendorFixture, type ScenarioDef, type StepDef, scenarioFile } from './catalog.js';
import { type DeliveryBody, decodeBody, deliverWebhook, SignerUnavailable } from './delivery.js';
import {
  applyStateResult,
  type CheckState,
  deadlineMs,
  evaluateEventChecks,
  eventMatches,
  initialChecks,
  runSettled,
  type StateResult,
  stateChecksToEvaluate,
  unjudgedAtEnd,
} from './observations.js';
import { fill, hasPlaceholder } from './placeholders.js';
import { ANSWER_MS, CHECK_EVERY_MS, checkerBudgetMs, dispatchSteps } from './schedule.js';

export type StepStatus = 'waiting' | 'running' | 'sent' | 'failed' | 'skipped' | 'unavailable';

export type StepState = {
  index: number;
  at_ms: number;
  label: string;
  note?: string;
  status: StepStatus;
  http?: number;
  error?: string;
};

export type RunStatus = 'running' | 'passed' | 'failed' | 'partial' | 'stopped';

export type Run = {
  tenantId: string;
  scenario: ScenarioDef;
  /** When the first step was due, after setup: step offsets and check deadlines count from here. */
  startedAt: number;
  status: RunStatus;
  steps: StepState[];
  checks: CheckState[];
  finishedAt?: number;
  /** Why the run stopped outside its steps and checks (setup failed, the runner crashed). */
  error?: string;
};

type Sent = { raw: string; contentType: string };

const runs = new Map<string, Run>();
const controls = new Map<string, { stopped: boolean; clockOffsetMs: number; sent: Map<number, Sent> }>();

export const runFor = (tenantId: string): Run | undefined => runs.get(tenantId);
export const runTenants = (): string[] => [...new Set([...runs.keys(), ...controls.keys()])];

export function stopRun(tenantId: string): void {
  const ctl = controls.get(tenantId);
  if (ctl) ctl.stopped = true;
  const run = runs.get(tenantId);
  if (run && run.status === 'running') run.status = 'stopped';
  runs.delete(tenantId);
  controls.delete(tenantId);
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

/** A plain-English label for each step, as the visitor would describe it. */
export function stepLabel(step: StepDef, all: StepDef[]): string {
  if (step.kind === 'webhook') {
    if (step.replay_of !== undefined) {
      const orig = all[step.replay_of];
      return `${vendorName(step.vendor)} redelivers step ${step.replay_of + 1}${orig && orig.kind === 'webhook' ? ' (same bytes)' : ''}`;
    }
    const p = (step.payload ?? {}) as Record<string, unknown>;
    if (step.vendor === 'ghl' && String(p.messageType).toUpperCase() === 'CALL')
      return 'Customer calls; nobody answers';
    if (step.vendor === 'ghl' && typeof p.body === 'string') return `Customer texts “${p.body}”`;
    if (step.vendor === 'servicem8') return 'ServiceM8 sends a job-updated webhook';
    if (step.vendor === 'retell') return 'Retell sends the analysed voice call';
    return `${vendorName(step.vendor)} webhook → ${step.path}`;
  }
  if (step.kind === 'ops') {
    if (step.path === 'ops/reactivation-enqueue') return 'Start the reactivation campaign';
    if (step.path === 'ops/outbox-drain')
      return step.payload.as_of ? 'Next day: drain the outbox' : 'Drain the outbox now';
    return `Ops webhook → ${step.path}`;
  }
  if (step.action === 'fault') {
    const seq = Array.isArray(step.args.sequence) ? (step.args.sequence as number[]).join(', ') : '';
    return `Make ${String(step.args.vendor ?? 'the vendor').toUpperCase()} fail: ${seq}`;
  }
  if (step.action === 'clock') return `Set the demo clock to ${String(step.args.now ?? '')}`;
  return `Load demo data: ${String(step.args.pack ?? 'seed')}`;
}

const vendorName = (v: string) =>
  ({ ghl: 'GHL', twilio: 'Twilio', servicem8: 'ServiceM8', retell: 'Retell', web_form: 'Web form' })[v] ?? v;

async function emitConsoleEvent(
  tenantId: string,
  clientId: string | null,
  type: 'scenario.started' | 'scenario.completed',
  summary: string,
  payload: Record<string, unknown>,
): Promise<void> {
  await pool
    .query(
      `INSERT INTO events (tenant_id, client_id, type, summary, node, payload) VALUES ($1, $2, $3, $4, 'Demo console', $5::jsonb)`,
      [tenantId, clientId, type, summary.slice(0, 200), JSON.stringify(payload)],
    )
    .catch((err: Error) => console.error(`[console] could not write ${type}: ${err.message}`));
}

/** Setup before the run's clock starts (pinning the demo clock) may take as long as a sandbox step. */
const SETUP_TIMEOUT_MS = ANSWER_MS.sandbox;

async function post(
  url: string,
  body: string,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<number> {
  const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}

/** Texts the scenario's customer has had that were stored at or before `by` (epoch ms). */
async function repliesStoredBy(run: Run, by: number): Promise<number> {
  const events = await eventsFor(run.tenantId, 0, 2000);
  return events.filter(
    (e) => eventMatches(e, 'sms.sent', { to: run.scenario.customer_phone }) && Date.parse(e.created_at) <= by,
  ).length;
}

/** Sends one step, waiting at most `timeoutMs` for its answer. */
async function runStep(run: Run, step: StepDef, state: StepState, timeoutMs: number): Promise<void> {
  const ctl = controls.get(run.tenantId);
  if (!ctl) return;
  const ctx = { tenantId: run.tenantId, now: () => new Date(Date.now() + ctl.clockOffsetMs) };
  const base = { [TENANT_HEADER]: run.tenantId };

  if (step.kind === 'webhook') {
    let body: DeliveryBody;
    if (step.replay_of !== undefined) {
      const orig = ctl.sent.get(step.replay_of);
      if (!orig) throw new Error(`step ${step.replay_of + 1} was not sent, nothing to redeliver`);
      body = { raw: orig.raw };
    } else if (step.payload) {
      body = { payload: step.payload };
    } else if (step.fixture) {
      readVendorFixture(step.fixture); // refuses paths outside fixtures/vendors/
      body = { fixture: step.fixture };
    } else throw new Error('step has neither payload nor fixture');
    const res = await deliverWebhook(
      step.vendor,
      step.path,
      body,
      step.content_type,
      run.tenantId,
      timeoutMs,
    );
    if (hasPlaceholder(res.raw)) throw new Error('unknown placeholder left in payload');
    ctl.sent.set(state.index, { raw: res.raw, contentType: step.content_type });
    if (step.replay_of === undefined) noteOnPhone(run, step, decodeBody(res.raw, step.content_type));
    state.http = res.status;
    state.status = state.http < 300 ? 'sent' : 'failed';
    if (state.http >= 300)
      state.error = state.http === 404 ? 'workflow not active on this path' : `HTTP ${state.http}`;
    return;
  }

  if (step.kind === 'ops') {
    const body = JSON.stringify(fill(step.payload, ctx));
    state.http = await post(
      `${settings.n8nUrl}/webhook/${step.path}`,
      body,
      { 'content-type': 'application/json', 'x-backburner-ops-token': settings.opsToken, ...base },
      timeoutMs,
    );
    state.status = state.http < 300 ? 'sent' : 'failed';
    if (state.http >= 300)
      state.error = state.http === 404 ? 'workflow not active on this path' : `HTTP ${state.http}`;
    return;
  }

  // sandbox admin action
  if (step.action === 'clock' && typeof step.args.now === 'string') {
    ctl.clockOffsetMs = Date.parse(step.args.now) - Date.now();
  }
  const body = JSON.stringify({ tenant_id: run.tenantId, ...fill(step.args, ctx) });
  state.http = await post(
    `${settings.sandboxUrl}/vendors/_admin/${step.action}`,
    body,
    { 'content-type': 'application/json', 'x-backburner-ops-token': settings.opsToken, ...base },
    timeoutMs,
  );
  if (state.http === 404) {
    state.status = 'unavailable';
    state.error = 'sandbox action not available';
  } else {
    state.status = state.http < 300 ? 'sent' : 'failed';
    if (state.http >= 300) state.error = `HTTP ${state.http}`;
  }
}

function noteOnPhone(run: Run, step: StepDef & { kind: 'webhook' }, payload: Record<string, unknown>): void {
  const at = Date.now();
  if (step.vendor === 'ghl' && payload.from === run.scenario.customer_phone) {
    const isCall = String(payload.messageType).toUpperCase() === 'CALL';
    recordSent(run.tenantId, {
      key: String(payload.messageId ?? `step-${at}`),
      at,
      kind: isCall ? 'call' : 'sms',
      body: isCall ? 'Missed call' : String(payload.body ?? ''),
    });
  } else if (step.vendor === 'retell') {
    recordSent(run.tenantId, {
      key: `voice-${at}`,
      at,
      kind: 'voice',
      body: 'Phone call with the voice agent',
    });
  }
}

/** The verdict a look answered with; anything but true or false makes the look a missed one. */
function verdict(ok: unknown): boolean {
  if (typeof ok !== 'boolean') throw new Error('the look answered without a true or false `ok`');
  return ok;
}

/** Runs a scenario's SQL observation read-only, with a short statement timeout. */
async function checkSql(tenantId: string, query: string): Promise<boolean> {
  return withTransaction(
    async (db) => {
      await db.query("SET LOCAL statement_timeout = '3s'");
      const { rows } = await db.query<{ ok: unknown }>(query, [tenantId]);
      return verdict(rows[0]?.ok);
    },
    { readOnly: true },
  );
}

async function checkMock(
  tenantId: string,
  vendor: string,
  expect: Record<string, unknown>,
): Promise<boolean | 'unavailable'> {
  const res = await fetch(`${settings.sandboxUrl}/vendors/_admin/expect`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-backburner-ops-token': settings.opsToken,
      [TENANT_HEADER]: tenantId,
    },
    body: JSON.stringify({ tenant_id: tenantId, vendor, expect }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return 'unavailable';
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return verdict(((await res.json()) as { ok?: unknown }).ok);
}

/**
 * The longest one look may take. A look that takes longer, or fails in any way (the database cancels it at its
 * statement timeout, a connection drops, the mock answers an error or no verdict), is a missed look: it
 * decides nothing, and the next tick looks again (observations.ts).
 */
const LOOK_MS = 3000;

/**
 * One tick: the events and every state check looked at together, each look stamped with when the tick began,
 * so how long the database takes to answer never moves a check's time.
 */
async function tickChecks(run: Run, stepsDone: boolean): Promise<void> {
  const elapsed = Date.now() - run.startedAt;
  const states = stateChecksToEvaluate(run.checks, elapsed);
  const lookAt = async (obs: CheckState['obs']): Promise<StateResult> =>
    obs.kind === 'sql'
      ? checkSql(run.tenantId, obs.query)
      : obs.kind === 'mock'
        ? checkMock(run.tenantId, obs.vendor, obs.expect)
        : false;
  const [events, results] = await Promise.all([
    within(eventsFor(run.tenantId, 0, 2000), LOOK_MS).catch(() => undefined),
    Promise.all(states.map((c) => within(lookAt(c.obs), LOOK_MS).catch(() => undefined))),
  ]);
  if (events) {
    const done = stepsDone && elapsed > deadlineMs(run.scenario.expect);
    evaluateEventChecks(run.checks, events, run.startedAt, elapsed, done);
  }
  for (const [i, check] of states.entries()) {
    const result = results[i];
    if (result !== undefined) applyStateResult(check, result, elapsed);
  }
}

/**
 * Pins a fresh workspace to the demo clock (fixtures/scenarios.json `demo_clock`): the moment the replay
 * recordings were made, so send windows, "today" and calendar slots match them on any day and at any hour.
 * Returns the offset from real time.
 */
export async function pinDemoClock(tenantId: string, at = scenarioFile().demo_clock): Promise<number> {
  if (!at) return 0;
  const res = await fetch(`${settings.sandboxUrl}/vendors/_admin/clock`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-backburner-ops-token': settings.opsToken,
      [TENANT_HEADER]: tenantId,
    },
    body: JSON.stringify({ tenant: tenantId, now: at }),
    // Setup comes before the run's clock starts, so a busy sandbox may take as long as a step may.
    signal: AbortSignal.timeout(SETUP_TIMEOUT_MS),
  });
  await res.arrayBuffer().catch(() => undefined);
  if (!res.ok) throw new Error(`could not set the demo clock: HTTP ${res.status}`);
  return Date.parse(at) - Date.now();
}

/**
 * The workspace's business time: its pinned clock once a run or chat has set one, otherwise the demo clock
 * the next run will pin (real time when the scenario file has none).
 */
export async function demoNowFor(tenantId: string): Promise<string> {
  const { rows } = await pool.query<{ now: Date | null }>(
    `SELECT CASE WHEN meta ? 'clock_now' THEN demo_now(tenant_id) END AS now FROM tenants WHERE tenant_id = $1`,
    [tenantId],
  );
  const pinned = rows[0]?.now;
  if (pinned) return new Date(pinned).toISOString();
  return scenarioFile().demo_clock ?? new Date().toISOString();
}

/** Starts a run in the background. The caller has already created the fresh workspace tenant. */
export function startRun(tenantId: string, scenario: ScenarioDef): Run {
  stopRun(tenantId);
  const run: Run = {
    tenantId,
    scenario,
    startedAt: Date.now(),
    status: 'running',
    steps: scenario.steps.map((s, index) => ({
      index,
      at_ms: s.at_ms,
      label: stepLabel(s, scenario.steps),
      status: 'waiting',
      ...(s.note ? { note: s.note } : {}),
    })),
    checks: initialChecks(scenario.expect),
  };
  runs.set(tenantId, run);
  const ctl = { stopped: false, clockOffsetMs: 0, sent: new Map<number, Sent>() };
  controls.set(tenantId, ctl);
  const changed = () => publish(tenantId, { kind: 'refresh', target: 'run' });

  void (async () => {
    ctl.clockOffsetMs = await pinDemoClock(tenantId);
    await emitConsoleEvent(
      tenantId,
      scenario.client_id,
      'scenario.started',
      `Scenario ${scenario.number}: ${scenario.title}`,
      {
        scenario_id: scenario.id,
        steps: scenario.steps.length,
        checks: scenario.expect.length,
      },
    );
    // The run's clock starts here, with the first step due: deadlines measure the workflows, so harness setup
    // (pinning the demo clock, recording the start) never counts against them.
    run.startedAt = Date.now();
    changed();
    // When (on the run's clock) the last step was sent or skipped; undefined while some are still to go.
    let lastStepAt: number | undefined;
    // The checker stops by the time every check has had its verdict however the steps went: the steps are
    // all sent or skipped by the execution budget, and the last state check is looked at one grace after it.
    const checkUntil = checkerBudgetMs(scenario.steps, scenario.expect);
    const overdue = () => Date.now() - run.startedAt > checkUntil;
    const checker = (async () => {
      while (!ctl.stopped) {
        const tickAt = Date.now();
        const stepsAt = lastStepAt; // as this tick began
        await tickChecks(run, stepsAt !== undefined).catch((err: Error) =>
          console.error(`[console] check tick: ${err.message}`),
        );
        changed();
        const settled = runSettled(run.checks, stepsAt, tickAt - run.startedAt);
        if (settled || overdue()) break;
        // Ticks start on a fixed beat, however long the last one took.
        await sleep(tickAt + CHECK_EVERY_MS - Date.now());
      }
    })();

    await dispatchSteps(scenario.steps, scenario.expect, {
      startedAt: run.startedAt,
      now: Date.now,
      sleep,
      stopped: () => ctl.stopped,
      repliesStoredBy: (by) => repliesStoredBy(run, by),
      skip: (i, reason) => {
        const state = run.steps[i];
        if (!state) return;
        state.status = 'skipped';
        state.error = reason;
        changed();
      },
      send: async (i, timeoutMs) => {
        const state = run.steps[i];
        const step = scenario.steps[i];
        if (!state || !step) return;
        state.status = 'running';
        changed();
        try {
          await runStep(run, step, state, timeoutMs);
        } catch (err) {
          state.status = err instanceof SignerUnavailable ? 'unavailable' : 'failed';
          state.error = err instanceof Error ? err.message.slice(0, 160) : String(err);
        }
        publish(tenantId, { kind: 'refresh', target: 'phone' });
        changed();
      },
    });
    if (ctl.stopped) return;
    lastStepAt = Date.now() - run.startedAt;
    await checker;
    if (ctl.stopped) return;
    for (const c of run.checks) {
      unjudgedAtEnd(c, lastStepAt);
      if (c.status === 'pending') {
        c.status = 'failed';
        c.note = 'not seen in time';
      }
    }
    const failed = run.checks.filter((c) => c.status === 'failed').length;
    const unavailable = run.checks.filter((c) => c.status === 'unavailable').length;
    const passed = run.checks.filter((c) => c.status === 'passed').length;
    const stepsFailed = run.steps.some((st) => st.status === 'failed' || st.status === 'skipped');
    const stepsUnavailable = run.steps.some((st) => st.status === 'unavailable');
    run.status =
      failed > 0 || stepsFailed ? 'failed' : unavailable > 0 || stepsUnavailable ? 'partial' : 'passed';
    run.finishedAt = Date.now();
    await emitConsoleEvent(
      tenantId,
      scenario.client_id,
      'scenario.completed',
      `Scenario ${scenario.number} finished: ${passed} of ${run.checks.length} checks passed`,
      {
        scenario_id: scenario.id,
        status: run.status,
        passed,
        failed,
        unavailable,
        duration_ms: run.finishedAt - run.startedAt,
      },
    );
    changed();
  })().catch((err: Error) => {
    console.error(`[console] scenario ${scenario.id} crashed: ${err.message}`);
    run.status = 'failed';
    run.error = err.message.slice(0, 160);
    run.finishedAt ??= Date.now();
    changed();
  });
  return run;
}
