// The demo seed data: synthetic, labelled, ACMA fictitious numbers only, and shaped the way the scenarios
// rely on (50 stale quotes in the 14-120 day window, one expected gate outcome per row).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACMA_FICTITIOUS_LANDLINE, ACMA_FICTITIOUS_MOBILES } from '../../contracts/common.js';
import scenarios from '../../fixtures/scenarios.json' with { type: 'json' };
import {
  auE164,
  localBaselineSql,
  PACKS,
  parseCsv,
  readCsv,
  resolvePack,
  SEED_SQL_HEADER,
  seedUuid,
  sm8Stamp,
} from '../../fixtures/seed/packs.js';

const plumbing = readCsv('stringybark-customers.csv');
const dental = readCsv('quandong-recall.csv');
const GATES = new Set([
  'enrolled',
  'already_enrolled',
  'duplicate_quote',
  'commercial_account',
  'vip_excluded',
  'active_job',
  'suppressed',
  'consent_withdrawn',
  'consent_expired',
  'no_reachable_channel',
  'not_selected',
]);

describe('seed CSVs', () => {
  it('every person is labelled synthetic', () => {
    for (const r of [...plumbing, ...dental]) expect(r.synthetic).toBe('yes');
  });

  it('every phone number is from the ACMA ranges for fiction', () => {
    for (const r of [...plumbing, ...dental]) {
      if (r.mobile) expect(ACMA_FICTITIOUS_MOBILES, r.mobile).toContain(auE164(r.mobile));
      if (r.phone) expect(auE164(r.phone ?? ''), r.phone).toMatch(ACMA_FICTITIOUS_LANDLINE);
      if (r.email) expect(r.email).toMatch(/@example\.com$/);
    }
  });

  it('has 50 stale quotes, all 14-120 days old', () => {
    const quotes = plumbing.filter((r) => r.record_type === 'quote' && r.expected_gate !== 'not_selected');
    expect(quotes).toHaveLength(50);
    for (const q of quotes) expect(Number(q.days_ago)).toBeGreaterThanOrEqual(14);
    for (const q of quotes) expect(Number(q.days_ago)).toBeLessThanOrEqual(120);
  });

  it('labels every row with a known gate outcome', () => {
    for (const r of [...plumbing, ...dental]) expect(GATES, r.expected_gate).toContain(r.expected_gate);
  });

  it('includes the scenario customers', () => {
    const alloc = scenarios.phone_allocation;
    const mobiles = plumbing.map((r) => auE164(r.mobile ?? ''));
    expect(mobiles).toContain(alloc.s3_interested_customer);
    expect(plumbing.find((r) => auE164(r.mobile ?? '') === alloc.s4_customer)?.expected_gate).toBe(
      'already_enrolled',
    );
  });

  it('the same mobile is always the same person', () => {
    const byMobile = new Map<string, string>();
    for (const r of plumbing.filter((x) => x.mobile)) {
      const who = `${r.first_name} ${r.last_name}`;
      expect(byMobile.get(r.mobile ?? '') ?? who).toBe(who);
      byMobile.set(r.mobile ?? '', who);
    }
  });

  it('parses quoted fields with commas and doubled quotes', () => {
    expect(parseCsv('a,b\n"x, y","say ""hi"""\n')).toEqual([{ a: 'x, y', b: 'say "hi"' }]);
  });
});

describe('seed packs', () => {
  const asOf = new Date('2026-12-01T10:00:00+11:00');

  it('resolves every pack', () => {
    for (const p of PACKS) expect(resolvePack(p, { tenantId: 't1', asOf }).pack).toBe(p);
  });

  it('writes ServiceM8 records in the account timezone, relative to the clock', () => {
    const p = resolvePack('stringybark-quotes', { tenantId: 't1', asOf });
    const first = p.servicem8.job.find((j) => j.uuid === seedUuid('job:SB-001'));
    expect(first?.status).toBe('Quote');
    expect(first?.quote_date).toBe(
      sm8Stamp(new Date(asOf.getTime() - 37 * 86_400_000), 'Australia/Melbourne'),
    );
    expect(p.servicem8.staff.filter((s) => s.hide_from_schedule === 0)).toHaveLength(6);
    expect(p.servicem8.jobactivity.length).toBeGreaterThan(0);
  });

  it('is idempotent SQL scoped to the tenant', () => {
    const p = resolvePack('stringybark-quotes', { tenantId: 'tenant-x', asOf });
    expect(p.sql).toMatch(/ON CONFLICT/);
    expect(p.sql).not.toMatch(/'local'/);
  });

  it('a busy week books more hours than a normal one', () => {
    const hours = (pack: 'stringybark-quotes' | 'stringybark-busy-week') =>
      resolvePack(pack, { tenantId: 't', asOf }).servicem8.jobactivity.length;
    expect(hours('stringybark-busy-week')).toBeGreaterThan(hours('stringybark-quotes'));
  });

  it('the completed job is paid and invoiced, and its uuid is stable', () => {
    const p = resolvePack('stringybark-completed-job', {
      tenantId: 't',
      asOf,
      args: { phone: '+61491570159' },
    });
    const job = p.servicem8.job[0];
    expect(job?.status).toBe('Completed');
    expect(job?.payment_received).toBe(1);
    expect(Number(job?.total_invoice_amount)).toBeGreaterThan(0);
    expect(p.refs.job_uuid).toBe(seedUuid('completed-job:+61491570159'));
  });

  it('renders the dental recall export with real dates', () => {
    const p = resolvePack('quandong-recall', { tenantId: 't', asOf });
    const rows = parseCsv(p.csv ?? '');
    expect(rows).toHaveLength(dental.length);
    expect(rows[0]?.last_visit_date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('db/seed.sql is the generated local baseline', () => {
    const file = readFileSync(join(import.meta.dirname, '../../db/seed.sql'), 'utf8');
    expect(file).toBe(`${SEED_SQL_HEADER}\n${localBaselineSql()}\n`);
  });
});
