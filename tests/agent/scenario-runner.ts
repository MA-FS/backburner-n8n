// Headless runner for fixtures/scenarios.json against a running stack: sends each step on its schedule
// (signed exactly as the vendor signs; the pacing, reply gates and answer budgets are the console's, from
// src/console/scenarios/schedule.ts), then polls the app database until every observation holds or its
// deadline passes. Used by tests/agent/scenarios.e2e.test.ts and `npx tsx tests/agent/scenario-runner.ts s1`.
//
// Each scenario runs in a fresh tenant with copies of the `local` client_config rows, so runs never collide.
// Environment: the stack endpoints (PORT_OFFSET, N8N_PORT, ...; see tests/support/stack.ts),
// COMPOSE_PROJECT_NAME (for `docker compose exec`), SCENARIO_GHL_BASE_URL (optional: point the tenant's GHL
// base URL at another mock), KEEP_TENANT (keep the tenant afterwards to inspect it).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ScenarioFile, ScenarioFile as ScenarioFileSchema } from '../../contracts/scenarios.js';
import { deadlineMs, GRACE_MS } from '../../src/console/scenarios/observations.js';
import { CHECK_EVERY_MS, dispatchSteps } from '../../src/console/scenarios/schedule.js';
import { signGhl, signRetell } from '../../src/sandbox/vendors/signing.js';
import { admin, createTenant, dropTenants, lit, N8N, rows } from '../support/stack.js';

type Scenario = ScenarioFile['scenarios'][number];
type Step = Scenario['steps'][number];
type Observation = Scenario['expect'][number];

const root = join(import.meta.dirname, '../..');

export function loadScenarios(): ScenarioFile {
  return ScenarioFileSchema.parse(JSON.parse(readFileSync(join(root, 'fixtures/scenarios.json'), 'utf8')));
}

function fill(value: unknown, tenant: string, startedAt: number): unknown {
  if (typeof value === 'string') {
    return value
      .replaceAll('{{tenant_id}}', tenant)
      .replace(/\{\{now\+(\d+)s\}\}/g, (_, s: string) => new Date(startedAt + Number(s) * 1000).toISOString())
      .replaceAll('{{now}}', new Date().toISOString());
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, tenant, startedAt));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, tenant, startedAt)]));
  return value;
}

/** The longest one database read may take (they are synchronous, so each is bounded on its own). */
const READ_MS = 5_000;

function secretFor(tenant: string, clientId: string, key: string): string {
  const [row] = rows<{ v: string }>(
    `SELECT settings->'webhook_secrets'->>${lit(key)} AS v FROM client_config WHERE tenant_id = ${lit(tenant)} AND client_id = ${lit(clientId)}`,
    'app',
    READ_MS,
  );
  return row?.v ?? '';
}

/** One step: its HTTP status, or null when it was not sent (`body` then says why). */
export type StepResult = { step: number; status: number | null; body: string };

async function send(
  step: Step,
  index: number,
  scenario: Scenario,
  tenant: string,
  startedAt: number,
  sent: string[],
  timeoutMs: number,
): Promise<StepResult> {
  if (step.kind !== 'webhook') throw new Error(`step kind ${step.kind} is not supported by this runner yet`);
  let raw: string;
  if (step.replay_of !== undefined) raw = sent[step.replay_of] as string;
  else if (step.fixture) raw = readFileSync(join(root, 'fixtures/vendors', step.fixture), 'utf8').trim();
  else raw = JSON.stringify(step.payload ?? {});
  if (step.replay_of === undefined) raw = JSON.stringify(fill(JSON.parse(raw), tenant, startedAt));
  sent[index] = raw;
  const headers: Record<string, string> = {
    'content-type': step.content_type,
    'x-backburner-tenant': tenant,
  };
  if (step.vendor === 'ghl') Object.assign(headers, signGhl(raw));
  if (step.vendor === 'retell')
    Object.assign(
      headers,
      signRetell(raw, Date.now(), secretFor(tenant, scenario.client_id, 'retell_api_key')),
    );
  const res = await fetch(`${N8N}/webhook/${step.path}`, {
    method: 'POST',
    headers,
    body: raw,
    signal: AbortSignal.timeout(timeoutMs),
  });
  return { step: index, status: res.status, body: (await res.text()).slice(0, 300) };
}

type EventRow = { type: string; payload: Record<string, unknown>; summary: string; created_at: string };

const eventRows = (tenant: string) =>
  rows<EventRow>(
    `SELECT type, payload, summary, created_at FROM events WHERE tenant_id = ${lit(tenant)} ORDER BY event_id`,
    'app',
    READ_MS,
  );

function matches(e: EventRow, where?: Record<string, unknown>): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    const actual = k in e.payload ? e.payload[k] : (e as Record<string, unknown>)[k];
    return JSON.stringify(actual) === JSON.stringify(v);
  });
}

export type ObservationResult = { observation: Observation; ok: boolean | null; detail: string };

function check(o: Observation, tenant: string, events: EventRow[]): ObservationResult {
  switch (o.kind) {
    case 'event': {
      const n = events.filter((e) => e.type === o.type && matches(e, o.where)).length;
      const ok = o.count === undefined ? n > 0 : n === o.count;
      return {
        observation: o,
        ok,
        detail: `${n} x ${o.type}${o.where ? ` where ${JSON.stringify(o.where)}` : ''}`,
      };
    }
    case 'absent': {
      const n = events.filter((e) => e.type === o.type && matches(e, o.where)).length;
      return { observation: o, ok: n === 0, detail: `${n} x ${o.type} (must be 0)` };
    }
    case 'sql': {
      const [row] = rows<{ ok: boolean }>(o.query.replaceAll('$1', lit(tenant)), 'app', READ_MS);
      return { observation: o, ok: row?.ok === true, detail: o.note ?? o.query };
    }
    case 'mock':
      return {
        observation: o,
        ok: null,
        detail: `mock state (${o.vendor} ${JSON.stringify(o.expect)}) not checked by this runner`,
      };
  }
}

export type ScenarioResult = {
  id: string;
  tenant: string;
  steps: StepResult[];
  observations: ObservationResult[];
  events: Array<Pick<EventRow, 'type' | 'summary'>>;
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

export async function runScenario(
  scenario: Scenario,
  opts: { ghlBaseUrl?: string } = {},
): Promise<ScenarioResult> {
  const tenant = createTenant(
    `e2e-${scenario.id.split('-')[0]}`,
    opts.ghlBaseUrl ? { vendorBaseUrls: { ghl: opts.ghlBaseUrl } } : {},
  );
  try {
    // Same demo clock as the console: the moment the recordings were made (send windows, calendar slots).
    const clock = loadScenarios().demo_clock;
    if (clock) await admin(tenant, '/clock', { now: clock });
    const startedAt = Date.now();
    const sent: string[] = [];
    const steps: StepResult[] = [];
    await dispatchSteps(scenario.steps, scenario.expect, {
      startedAt,
      now: Date.now,
      sleep,
      stopped: () => false,
      repliesStoredBy: async (by) =>
        eventRows(tenant).filter(
          (e) =>
            e.type === 'sms.sent' &&
            matches(e, { to: scenario.customer_phone }) &&
            Date.parse(e.created_at) <= by,
        ).length,
      skip: (i, reason) => steps.push({ step: i, status: null, body: reason }),
      send: async (i, timeoutMs) => {
        const step = scenario.steps[i];
        if (step) steps.push(await send(step, i, scenario, tenant, startedAt, sent, timeoutMs));
      },
    });
    // Every observation has its verdict by its deadline, and the last step's effects get a grace to show.
    const pollUntil = Math.max(startedAt + deadlineMs(scenario.expect), Date.now() + GRACE_MS);
    let results: ObservationResult[] = [];
    let events: EventRow[] = [];
    for (;;) {
      events = eventRows(tenant);
      results = scenario.expect.map((o) => check(o, tenant, events));
      const positive = results.filter((r) => r.observation.kind !== 'absent' && r.ok !== null);
      if (positive.every((r) => r.ok) || Date.now() >= pollUntil) break;
      await sleep(Math.min(CHECK_EVERY_MS, pollUntil - Date.now()));
    }
    // Give stragglers a moment so "absent" and exact counts are not checked too early.
    await sleep(2000);
    events = eventRows(tenant);
    results = scenario.expect.map((o) => check(o, tenant, events));
    return {
      id: scenario.id,
      tenant,
      steps,
      observations: results,
      events: events.map(({ type, summary }) => ({ type, summary })),
    };
  } finally {
    dropTenants([tenant]);
  }
}

// CLI: npx tsx tests/agent/scenario-runner.ts s1 s7 ...
if (process.argv[1]?.endsWith('scenario-runner.ts')) {
  const wanted = process.argv.slice(2);
  const file = loadScenarios();
  for (const s of file.scenarios.filter((x) => wanted.some((w) => x.id.startsWith(w)))) {
    const r = await runScenario(s, { ghlBaseUrl: process.env.SCENARIO_GHL_BASE_URL });
    console.log(`\n== ${r.id} (tenant ${r.tenant})`);
    for (const st of r.steps)
      console.log(
        `  step ${st.step}: ${st.status === null ? '' : `HTTP ${st.status} `}${st.body.slice(0, 80)}`,
      );
    for (const o of r.observations)
      console.log(`  ${o.ok === null ? 'SKIP' : o.ok ? 'ok  ' : 'FAIL'} ${o.observation.kind}: ${o.detail}`);
    console.log('  trace:');
    for (const e of r.events) console.log(`    ${e.type.padEnd(28)} ${e.summary}`);
  }
}
