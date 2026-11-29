// Scenario controls on a tenant's mocks: arming faults, moving the demo clock, checking an expected vendor
// state, and changing a ServiceM8 job the way the vendor's UI would (with its webhooks).
import { pool } from '../../lib/db.js';
import { getTenant, ids, matches, nowFor, setClock, type TenantState, table, type VendorId } from './core.js';
import { postSigned } from './deliver.js';
import {
  closeHold,
  type Fault,
  type FaultStep,
  LLM_FAULT_TENANT,
  normaliseSequence,
  SMTP_FAULT_TENANT,
} from './faults.js';
import { SERVICEM8_TZ, servicem8WebhookBody } from './servicem8.js';
import { sqlStamp } from './time.js';

/** A fault to arm (POST /_admin/fault): a sequence of statuses, `timeout` or full steps. */
export type FaultArming = {
  vendor: Fault['vendor'];
  route: string;
  sequence: Array<number | 'timeout' | FaultStep>;
  retry_after_s?: number | undefined;
  delay_ms?: number | undefined;
};

export function armFault(t: TenantState, req: FaultArming): Fault {
  const fault: Fault = {
    id: ids.uuid().slice(0, 8),
    vendor: req.vendor,
    route: req.route,
    sequence: normaliseSequence(req.sequence, req.retry_after_s, req.delay_ms),
    armed_at: new Date().toISOString(),
  };
  const target =
    req.vendor === 'anthropic'
      ? getTenant(LLM_FAULT_TENANT)
      : req.vendor === 'smtp'
        ? getTenant(SMTP_FAULT_TENANT)
        : t;
  for (const step of fault.sequence) if (step.hold) closeHold(target.id, step.hold);
  target.faults.push(fault);
  return fault;
}

/** Evaluates a scenario `mock` observation against the tenant's vendor state. */
export function evaluateExpectation(t: TenantState, vendor: VendorId, expect: Record<string, unknown>) {
  const { object, count, ...where } = expect as { object?: string; count?: number } & Record<string, unknown>;
  if (!object) throw new Error('expect.object is required');
  const invoiced = [...table(t, 'servicem8', 'job').values()]
    .map((j) => Number(j.total_invoice_amount))
    .filter((n) => Number.isFinite(n) && n > 0);
  const rows = [...table(t, vendor, object).values()].filter((r) =>
    Object.entries(where).every(([k, want]) => {
      if (want === 'from_invoice') {
        const got = Number(
          k.split('.').reduce<unknown>((o, key) => (o as Record<string, unknown> | undefined)?.[key], r),
        );
        return invoiced.some((n) => Math.abs(n - got) < 0.005);
      }
      return matches(r, { [k]: want });
    }),
  );
  const ok = typeof count === 'number' ? rows.length === count : rows.length > 0;
  return { ok, count: rows.length, matched: rows.slice(0, 5) };
}

/**
 * Sets the tenant's demo clock for the mocks and for the workflows: the mocks keep an in-memory offset, the
 * workflows read `demo_now(tenant)` (db/migrations/0003_demo_clock.sql), which follows tenants.meta.
 */
export async function setDemoClock(t: TenantState, iso: string | null): Promise<Date> {
  const now = setClock(t, iso);
  if (iso)
    await pool.query(
      `UPDATE tenants SET meta = meta || jsonb_build_object('clock_now', $2::timestamptz, 'clock_set_at', now())
       WHERE tenant_id = $1`,
      [t.id, now.toISOString()],
    );
  else
    await pool.query(`UPDATE tenants SET meta = meta - 'clock_now' - 'clock_set_at' WHERE tenant_id = $1`, [
      t.id,
    ]);
  return now;
}

/** Changes a ServiceM8 job and fires ServiceM8-style thin webhooks to every matching subscription. */
export async function updateServicem8Job(t: TenantState, uuid: string, changes: Record<string, unknown>) {
  const job = table(t, 'servicem8', 'job').get(uuid);
  if (!job) throw new Error(`job ${uuid} not found`);
  const changed = Object.keys(changes).filter((k) => job[k] !== changes[k]);
  Object.assign(job, changes, { edit_date: sqlStamp(nowFor(t), SERVICEM8_TZ) });
  const subs = [...table(t, 'servicem8', 'webhook_subscription').values()].filter(
    (s) => s.object === 'job' && s.active === true && (s.fields as string[]).some((f) => changed.includes(f)),
  );
  const results = [];
  for (const s of subs) {
    const body = JSON.stringify(servicem8WebhookBody('job', uuid, changed, nowFor(t)));
    const res = await postSigned(String(s.callback_url), body, 'application/json', {}, t.id).catch(
      (err: Error) => ({ status: 0, body: err.message }),
    );
    if (res.status === 410) s.active = false;
    if (res.status >= 400 || res.status === 0) {
      s.last_failure_reason = `HTTP ${res.status}`;
      s.last_failure_at = new Date().toISOString().replace('T', ' ').slice(0, 19);
    }
    results.push({ callback_url: s.callback_url, status: res.status });
  }
  return { job, changed, webhooks: results };
}
