// One Hono app per vendor, built from the vendor's route table. Every route carries the URL of the vendor doc it
// mirrors, and every request runs the same pipeline: injected fault, auth, vendor preflight, documented rate
// limits, handler, request log.
import type { Context } from 'hono';
import { Hono } from 'hono';
import {
  getTenant,
  nowFor,
  type RequestLogEntry,
  type TenantState,
  tenantOf,
  type VendorId,
} from './core.js';
import { type FaultStep, faultDelay, parseFaultHeader, takeFault, waitAtHold } from './faults.js';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export type MockCtx = {
  c: Context;
  tenant: TenantState;
  now: Date;
  params: Record<string, string>;
  route: RouteDef;
  /** Parsed body: JSON, or form fields for form-encoded requests ({} when empty). */
  body: Record<string, unknown>;
  rawBody: string;
  /** Repeated form fields keep every value (Twilio's MediaUrl, for example). */
  form: URLSearchParams | null;
  query: URLSearchParams;
  /** Set by the vendor's auth hook (e.g. the Twilio account the Basic credentials belong to). */
  principal: Record<string, unknown>;
  error: (status: number, message: string, extra?: Record<string, unknown>) => Response;
};

export type RouteDef = {
  method: HttpMethod;
  /** The vendor's documented path below its base URL, with {params}. */
  path: string;
  /** Canonical documentation URL for this endpoint. */
  doc: string;
  summary: string;
  /** Rate-limit buckets this route counts against (vendor-defined names). */
  limits?: string[];
  /** Skip the vendor's auth hook (OAuth token endpoints authenticate with client credentials). */
  public?: boolean;
  handler: (x: MockCtx) => Response | Promise<Response>;
};

export type RateLimit = {
  name: string;
  max: number;
  intervalMs: number;
  /** Response headers for this bucket (limit, remaining, reset ms). */
  headers?: (max: number, remaining: number, resetMs: number) => Record<string, string>;
};

export type VendorDef = {
  id: VendorId;
  title: string;
  /** The real API's base URL the mock stands in for. */
  baseUrl: string;
  docs: string;
  /** Vendor-shaped error body for a status. */
  errorBody: (status: number, message: string, extra?: Record<string, unknown>) => unknown;
  /** Returns an error Response when the request is not authenticated, else a principal object. */
  auth: (x: MockCtx) => Response | Record<string, unknown>;
  /** Extra per-request checks after auth (GoHighLevel's Version header). */
  preflight?: (x: MockCtx) => Response | undefined;
  rateLimits: RateLimit[];
  routes: RouteDef[];
};

const DEFAULT_MESSAGES: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout',
};
const statusText = (s: number) => DEFAULT_MESSAGES[s] ?? 'Error';

/** "/contacts/{contactId}" -> Hono "/contacts/:contactId"; "{uuid}.json" segments keep the suffix. */
function honoPath(path: string): string {
  return path
    .replace(/\{(\w+)\}\.json/g, (_, name) => `:${name}{[^/]+\\.json}`)
    .replace(/\{(\w+)\}/g, (_, name) => `:${name}`);
}

/** A bucket's effective limit for this tenant (an admin override wins) and its window key. */
function bucketOf(t: TenantState, vendor: VendorDef, l: RateLimit) {
  const key = `${vendor.id}:${l.name}`;
  const o = t.limitOverrides.get(key);
  return { key, max: o?.max ?? l.max, intervalMs: o?.intervalMs ?? l.intervalMs };
}

function checkLimits(
  t: TenantState,
  vendor: VendorDef,
  names: string[],
  at: number,
): { headers: Record<string, string>; exceeded?: RateLimit; resetMs?: number } {
  const headers: Record<string, string> = {};
  const buckets = vendor.rateLimits.filter((l) => names.includes(l.name));
  // Check every bucket before counting, so a rejected request is not counted (as GoHighLevel documents).
  for (const l of buckets) {
    const { key, max, intervalMs } = bucketOf(t, vendor, l);
    let w = t.windows.get(key);
    if (!w || at - w.start >= intervalMs) {
      w = { start: at, count: 0 };
      t.windows.set(key, w);
    }
    if (w.count >= max) return { headers, exceeded: l, resetMs: intervalMs - (at - w.start) };
  }
  for (const l of buckets) {
    const { key, max, intervalMs } = bucketOf(t, vendor, l);
    const w = t.windows.get(key) as { start: number; count: number };
    w.count += 1;
    Object.assign(headers, l.headers?.(max, max - w.count, intervalMs - (at - w.start)) ?? {});
  }
  return { headers };
}

/** The vendor-shaped error for an injected fault step, marked with X-Sandbox-Fault. */
function injectedError(c: Context, v: VendorDef, step: FaultStep): Response {
  const headers: Record<string, string> = { 'x-sandbox-fault': String(step.status) };
  if (step.retry_after_s !== undefined) headers['retry-after'] = String(step.retry_after_s);
  return c.json(
    v.errorBody(step.status, statusText(step.status), { injected: true }) as object,
    step.status as 500,
    headers,
  );
}

function log(t: TenantState, entry: RequestLogEntry) {
  t.requests.unshift(entry);
  t.requests.length = Math.min(t.requests.length, 500);
}

async function readBody(
  c: Context,
): Promise<{ raw: string; body: Record<string, unknown>; form: URLSearchParams | null }> {
  if (c.req.method === 'GET' || c.req.method === 'DELETE') return { raw: '', body: {}, form: null };
  const raw = await c.req.text();
  const type = c.req.header('content-type') ?? '';
  if (!raw) return { raw, body: {}, form: null };
  if (type.includes('application/x-www-form-urlencoded')) {
    const form = new URLSearchParams(raw);
    return { raw, body: Object.fromEntries(form), form };
  }
  try {
    const parsed = JSON.parse(raw);
    return { raw, body: parsed && typeof parsed === 'object' ? parsed : { value: parsed }, form: null };
  } catch {
    return { raw, body: { __invalid_json: true }, form: null };
  }
}

/** Builds the Hono app for one vendor: fault -> auth -> preflight -> rate limit -> handler, logged. */
export function mountVendor(v: VendorDef): Hono {
  const app = new Hono();
  for (const route of v.routes) {
    app.on(route.method, honoPath(route.path), async (c) => {
      const tenant = getTenant(tenantOf(c));
      const path =
        new URL(c.req.url).pathname.replace(new RegExp(`^(?:.*?/vendors)?/${v.id}(?=/|$)`), '') || '/';
      const params = Object.fromEntries(
        Object.entries(c.req.param() as Record<string, string>).map(([k, val]) => [
          k,
          val.replace(/\.json$/, ''),
        ]),
      );
      const receivedAt = new Date().toISOString();
      const { raw, body, form } = await readBody(c);
      const x: MockCtx = {
        c,
        tenant,
        now: nowFor(tenant),
        params,
        route,
        body,
        rawBody: raw,
        form,
        query: new URL(c.req.url).searchParams,
        principal: {},
        error: (status, message, extra) =>
          c.json(v.errorBody(status, message, extra) as object, status as 400),
      };
      const finish = (res: Response, fault?: string) => {
        log(tenant, {
          at: new Date().toISOString(),
          received_at: receivedAt,
          vendor: v.id,
          method: route.method,
          path,
          route: `${route.method} ${route.path}`,
          status: res.status,
          fault,
        });
        return res;
      };

      // 1. Injected faults: the per-request header wins over armed sequences.
      const headerStep = parseFaultHeader(c.req.header('x-sandbox-fault'));
      const armed = headerStep ? undefined : takeFault(tenant, v.id, route.method, route, path);
      const step = headerStep ?? armed?.step;
      if (step && !step.after) {
        if (step.hold) await waitAtHold(tenant.id, step.hold);
        if (step.delay_ms) await faultDelay(step.delay_ms);
        if (step.status >= 400)
          return finish(injectedError(c, v, step), armed ? `armed:${armed.fault.id}` : 'header');
      }

      // 2. Authentication (and vendor preflight checks such as GoHighLevel's Version header).
      if (!route.public) {
        const principal = v.auth(x);
        if (principal instanceof Response) return finish(principal);
        x.principal = principal;
      }
      const pre = v.preflight?.(x);
      if (pre) return finish(pre);

      // 3. Documented rate limits, per tenant (each tenant is its own vendor account).
      const limits = checkLimits(tenant, v, route.limits ?? [], Date.now());
      if (limits.exceeded) {
        const res = c.json(
          v.errorBody(429, 'Too Many Requests', { limit: limits.exceeded.name }) as object,
          429,
          {
            ...limits.exceeded.headers?.(limits.exceeded.max, 0, limits.resetMs ?? 0),
          },
        );
        return finish(res, `ratelimit:${limits.exceeded.name}`);
      }

      let res: Response;
      try {
        res = await route.handler(x);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`[vendors/${v.id}] ${route.method} ${route.path}: ${message}`);
        res = x.error(500, 'Internal Server Error');
      }
      for (const [k, val] of Object.entries(limits.headers)) res.headers.set(k, val);
      // An `after` step: the vendor acted, then the answer is held, delayed or replaced by the error.
      if (step?.after) {
        if (step.hold) await waitAtHold(tenant.id, step.hold);
        if (step.delay_ms) await faultDelay(step.delay_ms);
        if (step.status >= 400)
          return finish(injectedError(c, v, step), armed ? `armed-after:${armed.fault.id}` : 'header-after');
      }
      return finish(res);
    });
  }
  app.all('*', (c) =>
    c.json(v.errorBody(404, `No mock for ${c.req.method} ${new URL(c.req.url).pathname}`) as object, 404),
  );
  return app;
}

/** Vendor-route catalogue (for GET /vendors and the docs-coverage test). */
export function catalogue(vendors: VendorDef[]) {
  return vendors.map((v) => ({
    id: v.id,
    title: v.title,
    base_url: v.baseUrl,
    mock_base: `/vendors/${v.id}`,
    docs: v.docs,
    rate_limits: v.rateLimits.map((l) => ({ name: l.name, max: l.max, interval_ms: l.intervalMs })),
    routes: v.routes.map((r) => ({ method: r.method, path: r.path, summary: r.summary, doc: r.doc })),
  }));
}
