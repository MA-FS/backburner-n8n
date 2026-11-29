// Every vendor fixture renders and conforms to the payload contracts; scenario references resolve; demo
// phone numbers stay inside ACMA's reserved ranges; every seed pack loads.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACMA_FICTITIOUS_LANDLINE, ACMA_FICTITIOUS_MOBILES } from '../../contracts/common.js';
import { ScenarioFile } from '../../contracts/scenarios.js';
import {
  GhlInboundMessage,
  RetellCallAnalyzed,
  ServiceM8WebhookEvent,
  TwilioInboundSms,
  TwilioMessageStatus,
  TwilioVoiceStatus,
} from '../../contracts/vendors.js';
import { PACKS, resolvePack } from '../../fixtures/seed/packs.js';
import { getTenant, table } from '../../src/sandbox/vendors/core.js';
import { renderJson, renderTemplate } from '../../src/sandbox/vendors/deliver.js';
import { listPacks, loadRecords } from '../../src/sandbox/vendors/fixtures.js';
import { newTenant } from './helpers.js';

const DIR = join(process.cwd(), 'fixtures/vendors');
const read = (p: string) => readFileSync(join(DIR, p), 'utf8');

const CONTRACTS: Record<string, { parse: (v: unknown) => unknown }> = {
  'ghl/inbound-sms.json': GhlInboundMessage,
  'ghl/inbound-call-voicemail.json': GhlInboundMessage,
  'servicem8/job-completed-webhook.json': ServiceM8WebhookEvent,
  'retell/call-analyzed.json': RetellCallAnalyzed,
  'twilio/inbound-sms.form': TwilioInboundSms,
  'twilio/inbound-stop.form': TwilioInboundSms,
  'twilio/voice-status-no-answer.form': TwilioVoiceStatus,
  'twilio/message-status-delivered.form': TwilioMessageStatus,
};

describe('vendor fixtures', () => {
  it('cover every fixture file and conform to contracts/vendors.ts once rendered', () => {
    const files = ['ghl', 'servicem8', 'retell', 'twilio'].flatMap((d) =>
      readdirSync(join(DIR, d)).map((f) => `${d}/${f}`),
    );
    expect(files.sort()).toEqual(Object.keys(CONTRACTS).sort());
    const t = getTenant(newTenant());
    for (const [file, schema] of Object.entries(CONTRACTS)) {
      const value = file.endsWith('.form')
        ? Object.fromEntries(new URLSearchParams(renderTemplate(read(file).trim(), t)))
        : renderJson(JSON.parse(read(file)), t);
      expect(() => schema.parse(value), file).not.toThrow();
      expect(JSON.stringify(value), file).not.toMatch(/\{\{/);
    }
  });

  it('renders Retell timestamps as epoch-millisecond numbers', () => {
    const call = renderJson(JSON.parse(read('retell/call-analyzed.json')), getTenant(newTenant())) as {
      call: { start_timestamp: unknown };
    };
    expect(typeof call.call.start_timestamp).toBe('number');
  });

  it('resolves every fixture a scenario refers to', () => {
    const scenarios = ScenarioFile.parse(
      JSON.parse(readFileSync(join(process.cwd(), 'fixtures/scenarios.json'), 'utf8')),
    );
    const refs = scenarios.scenarios.flatMap((s) =>
      s.steps.flatMap((st) => (st.kind === 'webhook' && st.fixture ? [st.fixture] : [])),
    );
    expect(refs.length).toBeGreaterThan(0);
    for (const r of refs) expect(() => read(r), r).not.toThrow();
    const packs = scenarios.scenarios.flatMap((s) =>
      s.steps.flatMap((st) => (st.kind === 'sandbox' && st.action === 'seed' ? [String(st.args.pack)] : [])),
    );
    for (const p of packs) expect(listPacks()).toContain(p);
  });

  it('uses only ACMA-reserved phone numbers', () => {
    const seedDir = join(process.cwd(), 'fixtures/seed');
    const text = ['ghl', 'twilio', 'retell']
      .flatMap((d) => readdirSync(join(DIR, d)).map((f) => read(`${d}/${f}`)))
      .concat(
        readdirSync(seedDir)
          .filter((f) => f.endsWith('.csv'))
          .map((f) => readFileSync(join(seedDir, f), 'utf8')),
      )
      .join('\n');
    const decoded = text.replace(/%2B/gi, '+');
    const mobiles = [...decoded.matchAll(/(?:\+61|\b0)4\d{2} ?\d{3} ?\d{3}\b/g)].map((m) =>
      m[0].replace(/ /g, '').replace(/^0/, '+61'),
    );
    expect(mobiles.length).toBeGreaterThan(20);
    for (const m of mobiles) expect(ACMA_FICTITIOUS_MOBILES, m).toContain(m);
    const landlines = [...decoded.matchAll(/\(?\b0([2378])\)? (\d{4}) (\d{4})\b/g)].map(
      (m) => `+61${m[1]}${m[2]}${m[3]}`,
    );
    expect(landlines.length).toBeGreaterThan(5);
    for (const l of landlines) expect(l).toMatch(ACMA_FICTITIOUS_LANDLINE);
  });
});

describe('seed packs', () => {
  // Packs come from fixtures/seed/packs.ts: the same customers in the mocks and in the app database.
  it('every pack resolves to mock records or an upload, and loads into a tenant', () => {
    for (const pack of PACKS) {
      const p = resolvePack(pack, { tenantId: 'pack-test', asOf: new Date('2026-12-01T10:00:00+11:00') });
      const counts = loadRecords(getTenant(newTenant()), { servicem8: p.servicem8, ghl: p.ghl });
      const loaded = Object.values(counts).reduce((a, b) => a + b, 0);
      expect(loaded > 0 || Boolean(p.csv), pack).toBe(true);
      expect(listPacks()).toContain(pack);
    }
  });

  it('the completed-job webhook fixture points at the completed, paid job in its pack', () => {
    const t = getTenant(newTenant());
    const p = resolvePack('stringybark-completed-job', { tenantId: t.id, args: { phone: '+61491570159' } });
    loadRecords(t, { servicem8: p.servicem8, ghl: p.ghl });
    const hook = JSON.parse(read('servicem8/job-completed-webhook.json'));
    const job = table(t, 'servicem8', 'job').get(hook.entry[0].uuid);
    expect(job).toMatchObject({ status: 'Completed', payment_received: 1, total_invoice_amount: '486.20' });
    expect(table(t, 'ghl', 'contact').get('ghl-contact-570159')).toMatchObject({ phone: '+61491570159' });
    expect(table(t, 'ghl', 'opportunity').get('ghl-opp-570159')).toMatchObject({ status: 'open' });
  });

  it('the quotes pack has a quote for every labelled customer and job contacts to reach them', () => {
    const t = getTenant(newTenant());
    const p = resolvePack('stringybark-quotes', { tenantId: t.id });
    loadRecords(t, { servicem8: p.servicem8 });
    const quotes = [...table(t, 'servicem8', 'job').values()].filter((j) => j.status === 'Quote');
    expect(quotes.length).toBeGreaterThanOrEqual(50);
    const contacts = [...table(t, 'servicem8', 'jobcontact').values()];
    const reachable = new Set(contacts.map((c) => c.job_uuid));
    expect(quotes.filter((q) => reachable.has(q.uuid)).length).toBeGreaterThanOrEqual(45);
  });
});
