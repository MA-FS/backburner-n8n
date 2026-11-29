// Per-tenant state of the vendor mocks: the records each vendor holds, the demo clock, armed faults, rate-limit
// windows and the request log, plus the vendors' record-id formats.
//
// State is in memory and keyed by tenant (the `x-backburner-tenant` header, default `local`), so every
// visitor of the hosted demo gets an isolated set of vendor accounts. Idle tenants are evicted after
// SANDBOX_TENANT_IDLE_MS; restarting the sandbox resets every mock to its baseline.
import { randomBytes, randomUUID } from 'node:crypto';
import type { Context } from 'hono';
import { LOCAL_TENANT, TENANT_HEADER } from '../../../contracts/common.js';
import { config } from '../../lib/config.js';
import type { Fault } from './faults.js';

export type VendorId = 'ghl' | 'servicem8' | 'twilio' | 'hubspot' | 'retell';
export const VENDOR_IDS: readonly VendorId[] = ['ghl', 'servicem8', 'twilio', 'hubspot', 'retell'];

/** Records per vendor, per object type (e.g. objects.ghl.appointment), keyed by the vendor's record id. */
export type ObjectStore = Record<string, Map<string, Record<string, unknown>>>;

export type RequestLogEntry = {
  /** When the mock finished handling the request (for a create: when the record existed). */
  at: string;
  /** When the request arrived (before any injected delay). */
  received_at: string;
  vendor: VendorId;
  method: string;
  path: string;
  route: string;
  status: number;
  fault?: string;
};

export type TenantState = {
  id: string;
  createdAt: number;
  lastSeen: number;
  /** Demo time = real time + offset (set by the scenario runner's `clock` action). */
  clockOffsetMs: number;
  objects: Record<VendorId, ObjectStore>;
  faults: Fault[];
  windows: Map<string, { start: number; count: number }>;
  limitOverrides: Map<string, { max: number; intervalMs: number }>;
  meta: TenantMeta;
  requests: RequestLogEntry[];
};

/**
 * Per-vendor state that is not a record collection, created on first use. OAuth mocks keep the refresh
 * tokens they issued (true while unused) and access tokens with their expiry in ms; `seq:` keys are numeric
 * id sequences.
 */
export type TenantMeta = {
  'ghl:refresh'?: Map<string, boolean>;
  'ghl:access'?: Map<string, number>;
  'hubspot:refresh'?: Set<string>;
  'hubspot:access'?: Map<string, number>;
  'sm8:refresh'?: Map<string, boolean>;
  'sm8:access'?: Map<string, number>;
  /** The seed pack's ServiceM8 schedule is loaded, so the baseline schedule is not regenerated. */
  'sm8:pack_schedule'?: boolean;
  /** Booked hours per staff day the baseline schedule is generated with. */
  'sm8:booked_hours'?: number;
  /** Sender/recipient pairs opted out at the carrier. */
  'twilio:optouts'?: Set<string>;
  [sequence: `seq:${string}`]: number | undefined;
};

const tenants = new Map<string, TenantState>();
const initialisers: Array<(t: TenantState) => void> = [];
const clockHooks: Array<(t: TenantState) => void> = [];

/** Vendors whose baseline is relative to "now" (schedules, free slots) re-derive it when the clock moves. */
export function onClockChange(fn: (t: TenantState) => void): void {
  clockHooks.push(fn);
}

/** Vendors register a baseline loader; it runs once for every new tenant. */
export function onTenantInit(fn: (t: TenantState) => void): void {
  initialisers.push(fn);
}

export function tenantOf(c: Context): string {
  const raw = (c.req.header(TENANT_HEADER) ?? LOCAL_TENANT).trim().toLowerCase();
  return /^[a-z0-9][a-z0-9-]{0,62}$/.test(raw) ? raw : LOCAL_TENANT;
}

export function getTenant(id: string): TenantState {
  const now = Date.now();
  for (const [key, t] of tenants) {
    if (key !== LOCAL_TENANT && now - t.lastSeen > config.sandbox.tenantIdleMs) tenants.delete(key);
  }
  let t = tenants.get(id);
  if (!t) {
    t = {
      id,
      createdAt: now,
      lastSeen: now,
      clockOffsetMs: 0,
      objects: { ghl: {}, servicem8: {}, twilio: {}, hubspot: {}, retell: {} },
      faults: [],
      windows: new Map(),
      limitOverrides: new Map(),
      meta: {},
      requests: [],
    };
    tenants.set(id, t);
    for (const init of initialisers) init(t);
  }
  t.lastSeen = now;
  return t;
}

export function resetTenant(id: string): boolean {
  return tenants.delete(id);
}

export function nowFor(t: TenantState): Date {
  return new Date(Date.now() + t.clockOffsetMs);
}

export function setClock(t: TenantState, iso: string | null): Date {
  const offset = iso ? new Date(iso).getTime() - Date.now() : 0;
  if (Number.isNaN(offset)) throw new Error(`invalid clock value "${iso}"`);
  t.clockOffsetMs = offset;
  for (const hook of clockHooks) hook(t);
  return nowFor(t);
}

export function table(
  t: TenantState,
  vendor: VendorId,
  object: string,
): Map<string, Record<string, unknown>> {
  const store = t.objects[vendor];
  store[object] ??= new Map();
  return store[object];
}

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const ids = {
  /** GoHighLevel record ids: 20 alphanumeric characters. */
  ghl: () => Array.from(randomBytes(20), (b) => B62[b % 62]).join(''),
  uuid: () => randomUUID(),
  /** Twilio SIDs: two-letter prefix + 32 hex characters. */
  twilio: (prefix: string) => `${prefix}${randomBytes(16).toString('hex')}`,
  /** Retell call ids: 32 alphanumeric characters. */
  retell: () => Array.from(randomBytes(32), (b) => B62[b % 62]).join(''),
};

/** Next value of a per-tenant numeric sequence (HubSpot record ids are numeric strings). */
export function nextNumber(t: TenantState, name: string, start: number): number {
  const key = `seq:${name}` as const;
  const n = (t.meta[key] ?? start - 1) + 1;
  t.meta[key] = n;
  return n;
}

/** Matches a record against an expectation object (all keys equal; nested keys via "a.b"). */
export function matches(record: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, want]) => {
    const got = k
      .split('.')
      .reduce<unknown>((o, key) => (o as Record<string, unknown> | undefined)?.[key], record);
    if (want === null) return got === null || got === undefined;
    if (typeof want === 'number' && typeof got === 'string') return Number(got) === want;
    return got === want || String(got) === String(want);
  });
}
