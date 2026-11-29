// The client documents quote the demo client's real configuration and the demo's headline figures. These
// checks fail when the seed or the scenarios change and the documents don't.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildClientPack } from '../../scripts/new-client.js';

const root = join(import.meta.dirname, '../..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const seed = read('db/seed/10-clients.sql');
const docs = Object.fromEntries(
  ['DISCOVERY-NOTES', 'SCOPE', 'ACCESS-CHECKLIST', 'PROGRESS-UPDATES', 'ROI-REPORT', 'GO-LIVE'].map((d) => [
    d,
    read(`docs/client/${d}.md`),
  ]),
);
const all = Object.values(docs).join('\n') + read('docs/HANDOVER.md');
const scenarios = read('fixtures/scenarios.json');

const dollars = (cents: number) => `$${cents / 100}`;

describe('client documents match the demo configuration', () => {
  it('quote exactly the seeded price book', () => {
    const prices = [...seed.matchAll(/"price_cents": (\d+)/g)].map((m) => Number(m[1]));
    const plumbing = prices.slice(0, 4); // the Stringybark rows come first in the seed
    expect(plumbing).toEqual([12900, 22000, 26000, 15900]);
    for (const cents of plumbing) {
      expect(docs.SCOPE, dollars(cents)).toContain(dollars(cents));
      expect(docs['DISCOVERY-NOTES'], dollars(cents)).toContain(dollars(cents));
    }
  });

  it('state the seeded hours and limits', () => {
    expect(seed).toContain(
      '"reactivation":   {"days": ["tue","wed","thu"], "start": "09:00", "end": "17:00"}',
    );
    expect(seed).toContain(
      '"conversational": {"days": ["mon","tue","wed","thu","fri","sat","sun"], "start": "08:00", "end": "20:00"}',
    );
    expect(seed).toContain('"marketing_touches_per_week": 2');
    expect(seed).toContain('"optout_circuit_breaker_rate": 0.025');
    expect(seed).toContain('"capacity_pause_utilisation": 0.85');
    expect(seed).toContain('"max_agent_turns": 8');
    expect(seed).toContain('"quote": 180');
    for (const phrase of [
      'Tuesday to Thursday 09:00 to 17:00',
      '08:00 to 20:00',
      '**2**',
      '**2.5%**',
      '**85%**',
      '**8** turns',
    ]) {
      expect(docs.SCOPE, phrase).toContain(phrase);
    }
    expect(docs['DISCOVERY-NOTES']).toContain('180 days');
  });

  it('use the demo figures for the campaign and the first reply', () => {
    expect(scenarios).toContain('50 seeded ServiceM8 quotes');
    for (const d of ['ROI-REPORT', 'PROGRESS-UPDATES']) {
      // Measured on the seeded demo run (see docs/client/ROI-REPORT.md): 50 quotes checked, 35 enrolled,
      // 15 held back by the gates, 13 SMS accepted in the first send run, first text at the carrier 0.2 to
      // 0.6 s after the missed call was stored (the e2e scenarios suite prints this figure on every run).
      expect(docs[d]).toMatch(/\*\*50\*\*/);
      expect(docs[d]).toMatch(/\*\*35\*\*/);
      expect(docs[d]).toMatch(/\*\*15\*\*/);
      expect(docs[d]).toMatch(/\*\*13\*\*/);
      expect(docs[d]).toMatch(/\*\*0\.2 to 0\.6 s\*\*/);
      expect(docs[d]).not.toMatch(/\*\*35\*\* messaged/);
    }
  });

  it('use the demo phone numbers, which are all ACMA fictitious numbers', () => {
    const alloc = JSON.parse(scenarios).phone_allocation as Record<string, string>;
    const local = (e164: string) => `0${e164.slice(3, 6)} ${e164.slice(6, 9)} ${e164.slice(9)}`;
    expect(docs['PROGRESS-UPDATES']).toContain(local(alloc.stringybark_sms_number as string));
    expect(read('docs/HANDOVER.md')).toContain(local(alloc.stringybark_on_call as string));
    for (const m of all.matchAll(/\b04\d{2} \d{3} \d{3}\b/g)) {
      expect(Object.values(alloc).map(local), m[0]).toContain(m[0]);
    }
  });

  it('never use em dashes (house style for client copy)', () => {
    expect(all).not.toContain('—');
  });
});

describe('npm run new-client', () => {
  const pack = buildClientPack({
    id: 'example-plumbing',
    name: 'Example Plumbing Co',
    smsNumber: '+61491579212',
    onCallMobile: '+61491570313',
    timezone: 'Australia/Sydney',
  });

  it('builds a contract-valid, inactive row with nothing the agent could quote yet', () => {
    expect(pack.config).toMatchObject({
      client_id: 'example-plumbing',
      active: false,
      price_book: [],
      prompt_pack: 'plumbing@1',
    });
    expect(pack.config.settings.vendor_base_urls.ghl).toBe('https://services.leadconnectorhq.com');
  });

  it('writes idempotent SQL', () => {
    expect(pack.sql).toContain('ON CONFLICT (tenant_id, client_id) DO UPDATE SET');
    expect(pack.sql).toContain("'example-plumbing'");
  });

  it('rejects numbers that are not Australian mobiles', () => {
    expect(() =>
      buildClientPack({ id: 'x-y', name: 'X', smsNumber: '+6125550123', onCallMobile: '+61491570313' }),
    ).toThrow();
  });
});
