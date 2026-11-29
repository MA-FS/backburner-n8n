// The client the stack suites use to drive a running stack (./scripts/stack.sh up): n8n's webhooks, the app
// database through `docker compose exec`, and the sandbox's vendor mocks and admin API. The campaign and e2e
// suites, the headless agent runner and the shared sub-workflow checks all go through it. Every caller works
// in its own tenant, so runs never see each other's data.
//
// Endpoints: N8N_URL and SANDBOX_URL win, then N8N_PORT and CONSOLE_PORT, then the PORT_OFFSET defaults that
// scripts/stack.sh uses. `docker compose` takes COMPOSE_PROJECT_NAME from the environment.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { type PackName, resolvePack } from '../../fixtures/seed/packs.js';
import { readWorkflow, WORKFLOWS_DIR } from '../../n8n/tools/workflow-json.js';
import { LOCAL_OPS_TOKEN } from '../../src/lib/config.js';
import type { evaluateExpectation } from '../../src/sandbox/vendors/controls.js';

const root = join(import.meta.dirname, '../..');
const offset = Number(process.env.PORT_OFFSET ?? 0);
const loopback = (port: string | number) => `http://127.0.0.1:${port}`;
export const N8N = process.env.N8N_URL ?? loopback(process.env.N8N_PORT ?? 5678 + offset);
export const SANDBOX = process.env.SANDBOX_URL ?? loopback(process.env.CONSOLE_PORT ?? 3000 + offset);
export const OPS_TOKEN = process.env.OPS_WEBHOOK_TOKEN ?? LOCAL_OPS_TOKEN;

/** Integration tests only run against a live stack: STACK_TESTS=1 npm test. */
export const stackUp = process.env.STACK_TESTS === '1';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- the database -------------------------------------------------------------------------------------------

/**
 * `docker compose <args>` in the project root. A non-zero exit throws with the command's stderr; with
 * `timeoutMs`, so does a command that has not finished by then (it is killed).
 */
export function compose(args: string[], input?: string, timeoutMs?: number): string {
  return execFileSync('docker', ['compose', ...args], {
    cwd: root,
    input,
    encoding: 'utf8',
    env: process.env,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' as const } : {}),
  });
}

/**
 * psql on a stack database, statements on stdin. Statements run in order, each in its own transaction; with
 * ON_ERROR_STOP the first error stops the script and throws (statements before it stay committed).
 */
function psql(format: string[], input: string, db: 'app' | 'n8n' = 'app', timeoutMs?: number): string {
  const args = ['exec', '-T', 'postgres', 'psql', '-U', db, '-d', db, '-X', '-q', '-v', 'ON_ERROR_STOP=1'];
  return compose([...args, ...format, '-f', '-'], input, timeoutMs).trim();
}

/** SQL quoting for a string literal. */
export const lit = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** Run SQL statements on the app database; returns psql's unaligned, tuples-only output (raw mode). */
export const sql = (statements: string): string => psql(['-tA'], statements);

const asJson = (query: string) =>
  `SELECT coalesce(json_agg(t), '[]'::json) FROM (${query.trim().replace(/;$/, '')}) t;`;

/**
 * Rows of one SELECT as objects (JSON mode). Data-modifying CTEs cannot be wrapped: use `sql` or `csvRows`.
 * With `timeoutMs`, a read that takes longer throws.
 */
export function rows<T = Record<string, unknown>>(
  query: string,
  db: 'app' | 'n8n' = 'app',
  timeoutMs?: number,
): T[] {
  return JSON.parse(psql(['-tA'], asJson(query), db, timeoutMs) || '[]') as T[];
}

export const one = <T = Record<string, unknown>>(query: string): T => rows<T>(query)[0] as T;

/** Rows of any statement's own result, every value a string (CSV mode, for data-modifying statements). */
export function csvRows<T = Record<string, string>>(statement: string): T[] {
  const [header, ...lines] = psql(['-A', '--csv'], `${statement};`).split('\n');
  const cols = (header ?? '').split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], v]))) as T[];
}

/** Run one Postgres node's query from a committed workflow with literal parameters, as n8n formats them. */
export function workflowSql<T = Record<string, string>>(
  workflowId: string,
  nodeName: string,
  params: Array<string | number | null>,
): T[] {
  const wf = readWorkflow(join(WORKFLOWS_DIR, `${workflowId}.json`));
  const query = wf.nodes.find((n) => n.name === nodeName)?.parameters.query;
  if (query === undefined) throw new Error(`${workflowId} has no Postgres node "${nodeName}"`);
  let filled = query;
  for (let i = params.length; i >= 1; i--) {
    const v = params[i - 1];
    filled = filled.replaceAll(
      `$${i}`,
      v === null || v === undefined ? 'NULL' : typeof v === 'number' ? String(v) : lit(v),
    );
  }
  return csvRows<T>(filled);
}

// ---- tenants ------------------------------------------------------------------------------------------------

type Vendor = 'ghl' | 'servicem8' | 'twilio' | 'hubspot';

/**
 * A fresh tenant with copies of the local demo clients, as the console makes one for a visitor. Options are
 * merged into every copied client: `vendorBaseUrls` into settings.vendor_base_urls, `hours` and `settings`
 * into those columns.
 */
export function createTenant(
  prefix = 'test',
  opts: {
    vendorBaseUrls?: Partial<Record<Vendor, string>>;
    hours?: Record<string, unknown>;
    settings?: Record<string, unknown>;
  } = {},
): string {
  const tenant = `${prefix}-${randomBytes(4).toString('hex')}`;
  const json = (v: unknown) => `${lit(JSON.stringify(v ?? {}))}::jsonb`;
  sql(`
    INSERT INTO tenants (tenant_id, kind, expires_at) VALUES (${lit(tenant)}, 'visitor', now() + interval '2 hours');
    INSERT INTO client_config
    SELECT (jsonb_populate_record(c, jsonb_build_object(
      'tenant_id', ${lit(tenant)},
      'hours', c.hours || ${json(opts.hours)},
      'settings', c.settings
        || jsonb_build_object('vendor_base_urls', (c.settings->'vendor_base_urls') || ${json(opts.vendorBaseUrls)})
        || ${json(opts.settings)}))).*
    FROM client_config c WHERE c.tenant_id = 'local';`);
  return tenant;
}

/** Deletes the tenants (and, by cascade, everything they own), unless KEEP_TENANT is set to inspect them. */
export function dropTenants(tenants: string[]): void {
  if (!tenants.length) return;
  if (process.env.KEEP_TENANT) {
    console.log(`kept tenants: ${tenants.join(', ')}`);
    return;
  }
  // A workflow may still be writing to one of them: a delete Postgres aborts for a deadlock is run again.
  for (let attempt = 1; ; attempt++) {
    try {
      sql(`DELETE FROM tenants WHERE tenant_id IN (${tenants.map(lit).join(', ')});`);
      return;
    } catch (err) {
      if (attempt >= 3 || !String((err as Error).message).includes('deadlock detected')) throw err;
    }
  }
}

/** Pin the tenant's demo clock in the workflows' database (the scenario runner's `clock` action). */
export function setClock(tenant: string, iso: string): void {
  sql(`UPDATE tenants SET meta = meta || jsonb_build_object('clock_now', ${lit(iso)}::timestamptz, 'clock_set_at', now())
       WHERE tenant_id = ${lit(tenant)};`);
}

export const events = (tenant: string, type?: string) =>
  rows<{ type: string; summary: string; payload: Record<string, unknown>; contact_id: string | null }>(
    `SELECT type, summary, payload, contact_id FROM events WHERE tenant_id = ${lit(tenant)}
     ${type ? `AND type = ${lit(type)}` : ''} ORDER BY event_id`,
  );

// ---- HTTP ------------------------------------------------------------------------------------------------------

/**
 * Sends a request, and once more when it landed on a keep-alive socket the server had already closed (n8n closes
 * idle ones after Node's default 5 s; this repo's server keeps them 65 s, see src/lib/listen.ts). Only for
 * requests that are safe to repeat.
 */
export async function fetchResending(url: string, init: () => RequestInit): Promise<Response> {
  return fetch(url, init()).catch((err: Error & { cause?: { code?: string } }) => {
    if (err.cause?.code === 'UND_ERR_SOCKET') return fetch(url, init());
    throw err;
  });
}

// ---- the sandbox ---------------------------------------------------------------------------------------------

/** What `POST /expect` answers: whether the expectation held, and the mock records that matched it. */
export type AdminExpectation = ReturnType<typeof evaluateExpectation>;

/**
 * Calls the sandbox admin API for a tenant (faults, holds, clock, seed, deliver, expect, request log). Each
 * route answers its own JSON shape; a caller that reads fields names it as `T`.
 */
export async function admin<T extends object = Record<string, unknown>>(
  tenant: string,
  path: string,
  body: Record<string, unknown> = {},
  method = 'POST',
): Promise<T> {
  // A delivery is a vendor webhook: never sent twice. The other admin calls set state and can be repeated.
  const url = `${SANDBOX}/vendors/_admin${path}`;
  const init = (): RequestInit => ({
    method,
    headers: {
      'content-type': 'application/json',
      'x-backburner-tenant': tenant,
      'x-backburner-ops-token': OPS_TOKEN,
    },
    body: method === 'GET' ? undefined : JSON.stringify({ tenant, ...body }),
  });
  const res = path === '/deliver' ? await fetch(url, init()) : await fetchResending(url, init);
  const json: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json as T;
}

/** Load a seed pack: vendor records into the mocks, app rows into Postgres (the runner's `seed` action). */
export async function seed(tenant: string, pack: PackName, asOf: Date, args?: Record<string, unknown>) {
  const p = resolvePack(pack, { tenantId: tenant, asOf, args });
  if (p.sql) sql(p.sql);
  await admin(tenant, '/seed', { servicem8: p.servicem8, ghl: p.ghl });
  return p;
}

/** Add or replace ServiceM8 records in the mock for one tenant. */
export const loadServiceM8 = (tenant: string, servicem8: Record<string, Array<Record<string, unknown>>>) =>
  admin(tenant, '/seed', { servicem8, ghl: { contacts: [], opportunities: [] } });

// ---- n8n -----------------------------------------------------------------------------------------------------

/** POST a JSON body to n8n (ops webhooks are safe to repeat). */
async function post(url: string, headers: Record<string, string>, body: string, timeoutMs: number) {
  const res = await fetchResending(url, () => ({
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    signal: AbortSignal.timeout(timeoutMs),
  }));
  return { status: res.status, text: await res.text() };
}

const parse = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

/** POST an ops webhook (ops token and tenant header) and return its status and parsed body. */
export async function opsRequest(path: string, tenant: string, body: unknown) {
  const res = await post(
    `${N8N}/webhook/${path}`,
    { 'x-backburner-ops-token': OPS_TOKEN, 'x-backburner-tenant': tenant },
    JSON.stringify(body),
    120_000,
  );
  return { status: res.status, body: parse(res.text) };
}

/** POST an ops webhook and return its JSON response; a non-2xx answer throws. */
export async function ops<T = Record<string, unknown>>(
  path: string,
  tenant: string,
  body: unknown,
): Promise<T> {
  const res = await opsRequest(path, tenant, body);
  if (res.status >= 300) throw new Error(`${path}: ${res.status} ${JSON.stringify(res.body).slice(0, 500)}`);
  return res.body as T;
}

/**
 * Run a workflow headlessly through ops/call-workflow. Returns the HTTP status and the single output item
 * (n8n answers with an array of items), or the error body when the execution failed.
 */
export async function runWorkflow(workflowId: string, inputs: Record<string, unknown>) {
  const res = await opsRequest('ops/call-workflow', String(inputs.tenant_id ?? 'local'), {
    workflow_id: workflowId,
    inputs,
  });
  return { status: res.status, output: Array.isArray(res.body) ? (res.body[0] as unknown) : res.body };
}

/** Run a sub-workflow headlessly and return its single output item; a failed execution throws. */
export async function callWorkflow<T = Record<string, unknown>>(
  workflowId: string,
  inputs: Record<string, unknown>,
): Promise<T> {
  const res = await runWorkflow(workflowId, inputs);
  if (res.status >= 300)
    throw new Error(
      `ops/call-workflow ${workflowId}: ${res.status} ${JSON.stringify(res.output).slice(0, 500)}`,
    );
  return res.output as T;
}

/** POST a vendor webhook as the vendor would (raw JSON body). */
export async function webhook(path: string, tenant: string, body: unknown, query = ''): Promise<Response> {
  return fetch(`${N8N}/webhook/${path}${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-backburner-tenant': tenant },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(60_000),
  });
}

/**
 * Waits until n8n has registered its production webhooks, which happens a few seconds after it reports
 * healthy. The ops webhook refuses a request without its token and does nothing; 404 means not registered.
 */
export async function webhooksRegistered(timeoutMs = 120_000): Promise<void> {
  const registered = await poll(
    async () => {
      const res = await fetch(`${N8N}/webhook/ops/call-workflow`, { method: 'POST', body: '{}' }).catch(
        () => null,
      );
      await res?.arrayBuffer().catch(() => undefined);
      return res !== null && res.status !== 404;
    },
    timeoutMs,
    2000,
  );
  if (!registered) throw new Error(`n8n production webhooks not registered within ${timeoutMs} ms`);
}

// ---- waiting -------------------------------------------------------------------------------------------------

/**
 * Polls `check` until it returns a truthy value or `timeoutMs` has passed, and returns its last value either
 * way. Only for a settle window, where running out is not itself a failure; anything awaited uses `eventually`.
 */
export async function poll<T>(check: () => T | Promise<T>, timeoutMs: number, everyMs = 500): Promise<T> {
  const until = Date.now() + timeoutMs;
  let last = await check();
  while (!last && Date.now() < until) {
    await sleep(everyMs);
    last = await check();
  }
  return last;
}

/** Polls `check` until it returns a truthy value and returns it; running out of time throws, naming the check. */
export async function eventually<T>(
  check: () => T | Promise<T>,
  timeoutMs = 20_000,
  everyMs = 500,
): Promise<NonNullable<T>> {
  const last = await poll(check, timeoutMs, everyMs);
  if (last) return last;
  const what = String(check).replace(/\s+/g, ' ').slice(0, 200);
  throw new Error(
    `timed out after ${timeoutMs / 1000} s waiting for ${what} (last value: ${JSON.stringify(last)})`,
  );
}

/**
 * Watches `check` for the whole window and returns the first value that fails `ok`, or the last value when
 * every look passed. For "nothing more happens": a duplicate that turns up late is caught at once.
 */
export async function throughout<T>(check: () => T, ok: (v: T) => boolean, windowMs: number, everyMs = 1000) {
  const until = Date.now() + windowMs;
  let v = check();
  while (ok(v) && Date.now() < until) {
    await sleep(Math.min(everyMs, Math.max(0, until - Date.now())));
    v = check();
  }
  return v;
}

// ---- campaign fixtures --------------------------------------------------------------------------------------

const STATE_TZ: Record<string, string> = {
  VIC: 'Australia/Melbourne',
  QLD: 'Australia/Brisbane',
  NSW: 'Australia/Sydney',
  WA: 'Australia/Perth',
};

/** One enrolled contact with one marketing touch due at `due` (for send-time gate tests). Returns ids. */
export function seedTouch(
  tenant: string,
  opts: {
    phone: string;
    state?: string | null;
    due: string;
    client?: string;
    channel?: 'sms' | 'email';
    purpose?: 'marketing' | 'transactional';
    campaign?: string;
    consent?: { basis: 'express' | 'inferred' | 'withdrawn'; daysAgo: number };
    sourceRef?: string;
  },
): { contact_id: string; enrollment_id: string | null; outbox_id: number } {
  const client = opts.client ?? 'stringybark-plumbing';
  const tz = opts.state ? `'${STATE_TZ[opts.state]}'` : 'NULL';
  const state = opts.state ? `'${opts.state}'` : 'NULL';
  const channel = opts.channel ?? 'sms';
  const purpose = opts.purpose ?? 'marketing';
  const campaign = opts.campaign ?? 'stale-quote';
  const consent = opts.consent ?? { basis: 'inferred', daysAgo: 30 };
  const ref = opts.sourceRef ?? `test-${randomBytes(3).toString('hex')}`;
  const email = `${ref}@example.com`;
  const enrol = purpose === 'marketing';
  return JSON.parse(
    sql(`
    WITH c AS (
      INSERT INTO contacts (tenant_id, client_id, phone_e164, email, first_name, state, timezone)
      VALUES ('${tenant}', '${client}', '${opts.phone}', '${email}', 'Test', ${state}, ${tz})
      ON CONFLICT (tenant_id, client_id, phone_e164) WHERE phone_e164 IS NOT NULL DO UPDATE SET updated_at = now()
      RETURNING contact_id
    ),
    ce AS (
      INSERT INTO consent_events (tenant_id, contact_id, channel, basis, source, occurred_at)
      SELECT '${tenant}', contact_id, ch, '${consent.basis}', 'test', now() - interval '${consent.daysAgo} days'
      FROM c CROSS JOIN unnest(ARRAY['sms', 'email']) ch RETURNING 1
    ),
    e AS (
      INSERT INTO enrollments (tenant_id, client_id, contact_id, campaign, source_ref, status, enrolled_at)
      SELECT '${tenant}', '${client}', contact_id, '${campaign}', '${ref}', 'active', now() - interval '1 day'
      FROM c WHERE ${enrol} RETURNING enrollment_id
    ),
    o AS (
      INSERT INTO outbox (tenant_id, client_id, contact_id, enrollment_id, business_key, channel, purpose, template, payload, due_at)
      SELECT '${tenant}', '${client}', c.contact_id, (SELECT enrollment_id FROM e), '${campaign}:${ref}:step-1',
             '${channel}', '${purpose}', ${purpose === 'marketing' ? `'${campaign}/${channel}-${channel === 'sms' ? 1 : 2}'` : `'review-request/sms-1'`},
             jsonb_build_object('first_name', 'Test', 'job_summary', 'hot water system', 'record_month', 'October',
                                'campaign', '${campaign}', 'step', 1), '${opts.due}'::timestamptz
      FROM c RETURNING outbox_id
    )
    SELECT json_build_object('contact_id', (SELECT contact_id FROM c), 'enrollment_id', (SELECT enrollment_id FROM e),
                             'outbox_id', (SELECT outbox_id FROM o), 'consents', (SELECT count(*) FROM ce));`),
  );
}

export const touch = (outboxId: number) =>
  one<{
    status: string;
    hold_reason: string | null;
    due_at: string;
    attempt: number;
    outcome: Record<string, unknown> | null;
  }>(
    `SELECT status, hold_reason, to_char(due_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS due_at, attempt, outcome
     FROM outbox WHERE outbox_id = ${outboxId}`,
  );

/**
 * Run one drain for the tenant at a fixed instant. The tenant's demo clock moves there too: the drain's
 * `as_of` only steers its own gates, and sub-send-sms re-checks the window on the tenant's business time.
 */
export const drain = (tenant: string, asOf: string) => {
  setClock(tenant, asOf);
  return ops<{
    marketing_sent: number;
    held: number;
    cancelled: number;
    paused: number;
    by_reason: Record<string, number>;
  }>('ops/outbox-drain', tenant, { as_of: asOf });
};

// The scheduled drain claims due touches in every tenant every minute, so it can take a test's touch at any
// moment. A test that builds a scene around a touch seeds it as NOT_YET due and makes it due (or expires its
// lease) as the last step, and after draining waits until whichever drain claimed it has finished.
export const NOT_YET = '2099-01-01T00:00:00Z';

/** Makes seeded touches due once their scene is complete. */
export const makeDue = (outboxIds: number[], due: string) =>
  sql(`UPDATE outbox SET due_at = ${lit(due)}::timestamptz WHERE outbox_id IN (${outboxIds.join(', ')});`);

/**
 * Run one drain at `asOf` that the scheduled drain cannot overlap, so its own answer can be asserted. The
 * scheduled drain judges what is due by each tenant's demo clock: this sets it a day before `asOf`, then makes
 * the touches (seeded NOT_YET) due at `due`, so only this drain sees them as due. For touches that are held or
 * cancelled rather than sent (sub-send-sms checks the send window on the tenant's clock).
 */
export const drainAlone = (tenant: string, asOf: string, touches: { ids: number[]; due: string }) => {
  setClock(tenant, new Date(Date.parse(asOf) - 86_400_000).toISOString());
  makeDue(touches.ids, touches.due);
  return ops<Awaited<ReturnType<typeof drain>>>('ops/outbox-drain', tenant, { as_of: asOf });
};

/**
 * Waits until no touch of the tenant is mid-send, whichever drain (the test's or the scheduled one) has it.
 * Throws, listing the touches still leased, if that takes longer than `timeoutMs`.
 */
export async function settled(tenant: string, timeoutMs = 60_000): Promise<void> {
  const leased = () =>
    rows<{ outbox_id: number; lease_until: string }>(
      `SELECT outbox_id, lease_until FROM outbox WHERE tenant_id = ${lit(tenant)} AND status = 'leased'`,
    );
  if (await poll(() => leased().length === 0, timeoutMs, 250)) return;
  throw new Error(
    `touches of ${tenant} still leased after ${timeoutMs / 1000} s: ${JSON.stringify(leased())}`,
  );
}
