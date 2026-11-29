// Fault injection for the mocks, the LLM gateway and the SMTP relay. A fault is armed per tenant on a vendor
// route (POST /vendors/_admin/fault) or sent per request (`X-Sandbox-Fault`), and each matching request
// consumes one step of its sequence. A step can also park the request at a named hold until a test releases
// it, so a test can land inside an exact interval of a workflow.
import type { TenantState, VendorId } from './core.js';
import type { RouteDef } from './mount.js';

/** Pseudo-tenants for faults on callers that cannot send the tenant header: n8n's Anthropic credential and SMTP. */
export const LLM_FAULT_TENANT = '_llm';
export const SMTP_FAULT_TENANT = '_smtp';

/** Longest an injected delay or a hold keeps a request waiting. */
const MAX_WAIT_MS = 120_000;

export type Fault = {
  id: string;
  vendor: VendorId | 'anthropic' | 'smtp';
  /** "POST /conversations/messages" (the documented path, {params} allowed), "POST *" or "*". */
  route: string;
  /** Consumed one per matching request; the fault disarms when empty. */
  sequence: FaultStep[];
  armed_at: string;
};
/**
 * One injected failure. `after: true` runs the real handler first and then replaces its response with the
 * error: the vendor did the work but the caller never heard (a lost response, an ambiguous create).
 */
export type FaultStep = {
  status: number;
  retry_after_s?: number;
  delay_ms?: number;
  after?: boolean;
  /** Park the request at this named point until a test releases it (POST /_admin/release), at most 120 s.
   *  Without `after` it waits before the vendor handles the request; with `after`, once the handler has acted
   *  and before the answer goes back. Tests use it to land inside an exact interval of a workflow. */
  hold?: string;
};

type Parked = { name: string; tenant: string; since: string; release: () => void };
const parked: Parked[] = [];
const released = new Set<string>();

/** Wait at a named hold until it is released (or 120 s pass). A release that found nobody waiting lets the
 *  next arrival through once. */
export function waitAtHold(tenant: string, name: string, maxMs = MAX_WAIT_MS): Promise<void> {
  const key = `${tenant}:${name}`;
  if (released.delete(key)) return Promise.resolve();
  return new Promise((resolve) => {
    const entry: Parked = { name, tenant, since: new Date().toISOString(), release: () => {} };
    const done = () => {
      clearTimeout(timer);
      const i = parked.indexOf(entry);
      if (i >= 0) parked.splice(i, 1);
      resolve();
    };
    entry.release = done;
    const timer = setTimeout(done, maxMs);
    parked.push(entry);
  });
}

/** Requests parked at holds for this tenant. */
export function listHolds(tenant: string): Array<{ name: string; since: string }> {
  return parked.filter((p) => p.tenant === tenant).map(({ name, since }) => ({ name, since }));
}

/** Release a named hold: every request parked there now, or (if none is) the next one to arrive. */
export function releaseHold(tenant: string, name: string): number {
  const waiting = parked.filter((p) => p.tenant === tenant && p.name === name);
  for (const p of waiting) p.release();
  if (waiting.length === 0) released.add(`${tenant}:${name}`);
  return waiting.length;
}

/** Forget a pending release (arming a fault with this hold name starts it closed). */
export function closeHold(tenant: string, name: string): void {
  released.delete(`${tenant}:${name}`);
}

function routeMatches(pattern: string, method: string, route: RouteDef, path: string): boolean {
  if (pattern === '*') return true;
  const [m, p = '*'] = pattern.trim().split(/\s+/, 2);
  if (m !== '*' && m?.toUpperCase() !== method) return false;
  if (p === '*') return true;
  if (p === route.path) return true;
  const re = new RegExp(
    `^${p
      .replace(/[.+?^$()|[\]\\]/g, '\\$&')
      .replace(/\{\w+\}/g, '[^/]+')
      .replace(/\*/g, '.*')}$`,
  );
  return re.test(path);
}

/** Next armed fault step for this request, if any (consumes it). */
export function takeFault(
  t: TenantState,
  vendor: VendorId | 'anthropic',
  method: string,
  route: RouteDef,
  path: string,
): { fault: Fault; step: FaultStep } | undefined {
  const fault = t.faults.find((f) => f.vendor === vendor && routeMatches(f.route, method, route, path));
  if (!fault) return undefined;
  const step = fault.sequence.shift() as FaultStep;
  if (fault.sequence.length === 0) t.faults = t.faults.filter((f) => f !== fault);
  return { fault, step };
}

/** `X-Sandbox-Fault: 429; retry-after=2`, `500`, `timeout; delay=35000` or `delay=1500` (latency only). */
export function parseFaultHeader(value: string | undefined): FaultStep | undefined {
  if (!value) return undefined;
  const parts = value.split(';').map((s) => s.trim().toLowerCase());
  const step: FaultStep = { status: 0 };
  for (const part of parts) {
    const [k, v] = part.split('=').map((s) => s.trim());
    if (!k) continue;
    if (/^\d{3}$/.test(k)) step.status = Number(k);
    else if (k === 'timeout') step.status = 504;
    else if (k === 'retry-after' && v) step.retry_after_s = Number(v);
    else if (k === 'delay' && v) step.delay_ms = Number(v);
  }
  if (parts.includes('timeout')) step.delay_ms ??= 35_000;
  return step.status || step.delay_ms ? step : undefined;
}

export function normaliseSequence(seq: unknown[], retryAfter?: number, delayMs?: number): FaultStep[] {
  return seq.map((s) => {
    if (typeof s === 'number') return { status: s, retry_after_s: s === 429 ? retryAfter : undefined };
    if (s === 'timeout') return { status: 504, delay_ms: delayMs ?? 35_000 };
    const o = s as FaultStep;
    return {
      status: Number(o.status),
      retry_after_s: o.retry_after_s,
      delay_ms: o.delay_ms,
      after: o.after,
      hold: o.hold,
    };
  });
}

/** Waits out a step's injected latency (capped like a hold). */
export const faultDelay = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, Math.min(ms, MAX_WAIT_MS)));
