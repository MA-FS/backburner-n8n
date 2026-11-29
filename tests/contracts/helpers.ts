// Test helpers: an in-process vendor-mock app, per-test tenants, and a local HTTP receiver that stands in
// for n8n (webhook deliveries and status callbacks).
import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { type PackName, resolvePack } from '../../fixtures/seed/packs.js';
import { config } from '../../src/lib/config.js';
import type { updateServicem8Job } from '../../src/sandbox/vendors/controls.js';
import { getTenant, nowFor, type RequestLogEntry } from '../../src/sandbox/vendors/core.js';
import { vendorMocks } from '../../src/sandbox/vendors/index.js';
import { closeServer, listenOnLoopback } from './loopback.js';

export const app = vendorMocks();
export const newTenant = (prefix = 't') => `${prefix}-${randomBytes(4).toString('hex')}`;

export const TOKENS = {
  ghl: 'Bearer ghl-local-private-integration-token',
  servicem8: 'smk-local-demo-key',
  twilio: `Basic ${Buffer.from('AC00000000000000000000000000000000:twilio-local-auth-token').toString('base64')}`,
  hubspot: 'Bearer pat-local-demo-token',
  retell: 'Bearer retell-local-api-key',
};

type Init = {
  method?: string;
  body?: unknown;
  form?: Record<string, string>;
  headers?: Record<string, string>;
};

/** A mock's reply: `json` is the parsed body (the raw text when the body is not JSON), typed by the caller. */
export type Reply<T> = { status: number; headers: Headers; json: T };

/**
 * Calls a mock route, e.g. call<GhlUpsert>(tenant, 'ghl', '/contacts/upsert', {method: 'POST', body}).
 * `T` is the reply body the caller expects; it is not checked at runtime.
 */
export async function call<T = unknown>(
  tenant: string,
  vendor: string,
  path: string,
  init: Init = {},
): Promise<Reply<T>> {
  const headers: Record<string, string> = {
    'x-backburner-tenant': tenant,
    // The admin routes need the ops token; pass `x-backburner-ops-token: ''` to test a refusal.
    ...(vendor === '_admin' ? { 'x-backburner-ops-token': config.opsToken } : {}),
    ...(init.headers ?? {}),
  };
  let body: string | undefined;
  if (init.form) {
    headers['content-type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(init.form).toString();
  } else if (init.body !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.body);
  }
  const res = await app.request(`/${vendor}${path}`, {
    method: init.method ?? (body ? 'POST' : 'GET'),
    headers,
    body,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json: json as T };
}

export const ghl = <T = unknown>(tenant: string, path: string, init: Init = {}, version = '2021-07-28') =>
  call<T>(tenant, 'ghl', path, {
    ...init,
    headers: { authorization: TOKENS.ghl, version, ...(init.headers ?? {}) },
  });
export const admin = <T = unknown>(tenant: string, path: string, init: Init = {}) =>
  call<T>(tenant, '_admin', path, init);

/** Admin reply that only reports success (seed, action, fault, limits). */
export type AdminOk = { ok: boolean };

/** Admin GET /state: the tenant's records, by vendor then object type (`S` names the ones a test reads). */
export type AdminState<S = Record<string, Record<string, unknown[]>>> = {
  tenant: string;
  now: string;
  state: S;
};

export type { AdminExpectation } from '../support/stack.js';

/** Admin GET /requests: the tenant's recent vendor requests. */
export type AdminRequests = { requests: RequestLogEntry[] };

/** Admin PATCH /servicem8/job/:uuid: the changed job and the thin webhooks it fired. */
export type AdminJobChange = AdminOk & Awaited<ReturnType<typeof updateServicem8Job>>;

/** Admin GET /servicem8/utilisation: booked share of the next business days. */
export type AdminUtilisation = { now: string; business_days: number; utilisation: number };

export type Received = { method: string; url: string; headers: IncomingMessage['headers']; body: string };

/** A local HTTP server that records every request and answers 200 (or a chosen status). */
export async function receiver(status = 200) {
  const received: Received[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      received.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      res.writeHead(status, { 'content-type': 'text/plain' }).end('ok');
    });
  });
  const base = await listenOnLoopback(server);
  return {
    received,
    base,
    close: () => closeServer(server),
    waitFor: async (n: number, ms = 5000) => {
      const until = Date.now() + ms;
      while (received.length < n && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
      return received;
    },
  };
}

/**
 * Loads a demo pack's vendor records into the tenant's mocks at the tenant's demo clock (what the `seed`
 * action does, minus the app-database half, which these unit tests run without). Returns the resolved pack.
 */
export async function seedMocks(tenant: string, pack: PackName, args: Record<string, unknown> = {}) {
  const p = resolvePack(pack, { tenantId: tenant, asOf: nowFor(getTenant(tenant)), args });
  const res = await admin<AdminOk>(tenant, '/seed', { body: { servicem8: p.servicem8, ghl: p.ghl } });
  if (!res.json.ok) throw new Error(`seed failed: ${JSON.stringify(res.json)}`);
  return p;
}
