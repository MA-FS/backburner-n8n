// Fixtures applied to a tenant: seed packs, which load both the vendor mocks and the app database, and the
// vendor payload files a webhook delivery may name instead of a payload.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { PACKS, type PackName, resolvePack } from '../../../fixtures/seed/packs.js';
import { config } from '../../lib/config.js';
import { withTransaction } from '../../lib/db.js';
import { ids, nowFor, type TenantState, table, VENDOR_IDS, type VendorId } from './core.js';
import { type DeliverInput, renderJson } from './deliver.js';
import { setBookedHours, usePackSchedule } from './servicem8.js';

type Pack = {
  description?: string;
  vars?: Record<string, string>;
  sql?: string;
  /** Re-derive the ServiceM8 baseline schedule with this many booked hours per staff member per day. */
  servicem8_schedule?: { booked_hours_per_staff_per_day: number };
} & Partial<Record<VendorId, Record<string, Array<Record<string, unknown>>>>>;

const ID_KEY: Record<VendorId, string> = {
  ghl: 'id',
  servicem8: 'uuid',
  twilio: 'sid',
  hubspot: 'id',
  retell: 'call_id',
};

function packPath(name: string): string | undefined {
  for (const dir of ['seed', 'vendors/packs']) {
    const p = join(config.fixturesDir, dir, `${name}.json`);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export function listPacks(): string[] {
  const out = new Set<string>(PACKS);
  for (const dir of ['seed', 'vendors/packs']) {
    try {
      for (const f of readdirSync(join(config.fixturesDir, dir)))
        if (f.endsWith('.json')) out.add(f.replace(/\.json$/, ''));
    } catch {
      // directory not present
    }
  }
  return [...out].sort();
}

const GHL_TABLE: Record<string, string> = { contacts: 'contact', opportunities: 'opportunity' };

/** Runs a pack's idempotent SQL for the tenant in one transaction. */
async function runPackSql(t: TenantState, sql: string, vars: Record<string, string>) {
  await withTransaction(async (db) => {
    await db.query(
      "SELECT set_config('backburner.tenant_id', $1, true), set_config('backburner.now', $2, true)",
      [t.id, nowFor(t).toISOString()],
    );
    for (const [k, v] of Object.entries(vars))
      await db.query('SELECT set_config($1, $2, true)', [
        `backburner.var_${k.replace(/[^a-z0-9_]/gi, '_')}`,
        v,
      ]);
    await db.query(sql);
  });
}

/** Upserts records by their vendor id (merging into an existing record), counting them by `vendor.object`. */
function upsertRecords(
  t: TenantState,
  vendor: VendorId,
  object: string,
  rows: Array<Record<string, unknown>>,
  counts: Record<string, number>,
): void {
  const tbl = table(t, vendor, object);
  for (const rec of rows) {
    const id = String(rec[ID_KEY[vendor]] ?? ids.uuid());
    tbl.set(id, { ...(tbl.get(id) ?? {}), ...rec, [ID_KEY[vendor]]: id });
    counts[`${vendor}.${object}`] = (counts[`${vendor}.${object}`] ?? 0) + 1;
  }
}

export type VendorRecords = Partial<Record<VendorId, Record<string, Array<Record<string, unknown>>>>>;

/** Upserts vendor records by their id (ServiceM8 `uuid`, GHL `id`, ...). GHL objects may use plural keys. */
export function loadRecords(t: TenantState, records: VendorRecords): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const vendor of VENDOR_IDS) {
    for (const [key, rows] of Object.entries(records[vendor] ?? {})) {
      upsertRecords(t, vendor, vendor === 'ghl' ? (GHL_TABLE[key] ?? key) : key, rows, counts);
    }
  }
  return counts;
}

/**
 * The demo packs in fixtures/seed/packs.ts: one synthetic customer list becomes both what the vendors hold
 * (ServiceM8 jobs, job contacts, clients, schedule, staff; GHL contacts and opportunities) and what the
 * business already knows (consent, earlier opt-outs, campaign state), dated relative to the demo clock.
 */
async function seedDemoPack(t: TenantState, name: PackName, args: Record<string, unknown>) {
  const p = resolvePack(name, { tenantId: t.id, asOf: nowFor(t), args });
  if (p.servicem8.staff.length) usePackSchedule(t);
  const counts = loadRecords(t, { servicem8: p.servicem8, ghl: p.ghl });
  if (p.sql.trim()) {
    await runPackSql(t, p.sql, {});
    counts.sql = 1;
  }
  return { pack: name, file: 'seed/packs.ts', loaded: counts, refs: p.refs };
}

/**
 * Loads a seed pack into both of its destinations, in this order: the tenant's mock records (upsert by record
 * id, then the ServiceM8 schedule), then the pack's optional SQL in one transaction. A failing SQL step leaves
 * the mock records loaded; both steps are idempotent, so seeding again converges.
 */
export async function seedPack(t: TenantState, name: string, args: Record<string, unknown> = {}) {
  if ((PACKS as readonly string[]).includes(name)) return seedDemoPack(t, name as PackName, args);
  const file = packPath(name);
  if (!file) throw new Error(`unknown seed pack "${name}" (have: ${listPacks().join(', ') || 'none'})`);
  const raw = JSON.parse(readFileSync(file, 'utf8')) as Pack;
  const vars: Record<string, string> = { ...(raw.vars ?? {}) };
  for (const [k, v] of Object.entries(args))
    if (k !== 'pack' && v !== undefined && v !== null) vars[k] = String(v);
  const pack = renderJson(raw, t, vars);
  const counts: Record<string, number> = {};
  for (const vendor of VENDOR_IDS) {
    const objects = pack[vendor];
    if (!objects) continue;
    for (const [object, records] of Object.entries(objects))
      upsertRecords(t, vendor, object, records, counts);
  }
  if (pack.servicem8_schedule) {
    setBookedHours(t, Number(pack.servicem8_schedule.booked_hours_per_staff_per_day));
    counts['servicem8.schedule'] = 1;
  }
  if (pack.sql) {
    await runPackSql(t, readFileSync(join(config.fixturesDir, pack.sql), 'utf8'), vars);
    counts.sql = 1;
  }
  return { pack: name, file: file.slice(config.fixturesDir.length + 1), loaded: counts };
}

/**
 * A delivery request whose `fixture` names a file under fixtures/vendors/, with that file as its payload
 * (form fields for a .form file or a form content type). An Error when the name is not a file in that folder,
 * the file cannot be read, or a JSON fixture is not a JSON object. A request that already carries a payload or raw bytes
 * is returned as is.
 */
export function withFixture<T extends DeliverInput & { fixture?: string | undefined }>(input: T) {
  if (input.payload || input.raw !== undefined || !input.fixture) return input;
  const dir = join(config.fixturesDir, 'vendors');
  const file = join(dir, input.fixture);
  const notFound = new Error(`fixture ${input.fixture} not found`);
  if (!file.startsWith(dir + sep)) return notFound;
  // The metadata lookup and the read fail the same way: a missing file is not found, anything else unreadable.
  let text: string;
  try {
    if (!statSync(file).isFile()) return notFound;
    text = readFileSync(file, 'utf8');
  } catch (err) {
    const code = err instanceof Error && 'code' in err ? String(err.code) : 'read failed';
    return code === 'ENOENT' ? notFound : new Error(`fixture ${input.fixture} could not be read (${code})`);
  }
  if (input.content_type === 'application/x-www-form-urlencoded' || file.endsWith('.form')) {
    return {
      ...input,
      content_type: 'application/x-www-form-urlencoded' as const,
      payload: Object.fromEntries(new URLSearchParams(text.trim())),
    };
  }
  let payload: unknown;
  try {
    payload = JSON.parse(text);
  } catch {
    payload = undefined;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return new Error(`fixture ${input.fixture} is not a JSON object`);
  return { ...input, payload: payload as Record<string, unknown> };
}
