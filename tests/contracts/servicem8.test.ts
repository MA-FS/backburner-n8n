import { describe, expect, it } from 'vitest';
import {
  type AdminJobChange,
  type AdminUtilisation,
  admin,
  call,
  newTenant,
  receiver,
  seedMocks,
  TOKENS,
} from './helpers.js';

/** ServiceM8's error body. */
type Sm8Error = { errorCode: number; message: string };
/** ServiceM8's OAuth token reply. */
type Sm8Token = { access_token: string };
/** A ServiceM8 job record. */
type Sm8Job = { status: string; quote_date: string };
/** A ServiceM8 company (customer) record. */
type Sm8Company = { uuid: string };

const sm8 = <T = unknown>(t: string, path: string, init: Parameters<typeof call>[3] = {}) =>
  call<T>(t, 'servicem8', path, {
    ...init,
    headers: { 'x-api-key': TOKENS.servicem8, ...(init.headers ?? {}) },
  });
const q = (filter: string) => `$filter=${encodeURIComponent(filter)}`;

let pack: Awaited<ReturnType<typeof seedMocks>>;
async function seeded() {
  const t = newTenant();
  await admin(t, '/clock', { body: { now: '2026-12-01T10:00:00+11:00' } });
  pack = await seedMocks(t, 'stringybark-quotes');
  return t;
}

describe('ServiceM8 auth and errors', () => {
  it('needs X-API-Key and answers with {errorCode, message}', async () => {
    const res = await call(newTenant(), 'servicem8', '/api_1.0/job.json');
    expect(res.status).toBe(401);
    expect(res.json).toEqual({
      errorCode: 401,
      message: 'Authentication failed. Please check your API key or OAuth token.',
    });
    const missing = await sm8<Sm8Error>(
      newTenant(),
      '/api_1.0/job/00000000-0000-4000-8000-000000000000.json',
    );
    expect(missing.status).toBe(404);
    expect(missing.json.errorCode).toBe(404);
  });

  it('issues OAuth tokens whose refresh token rotates', async () => {
    const t = newTenant();
    const form = {
      client_id: 'servicem8-local-app-id',
      client_secret: 'servicem8-local-app-secret',
      grant_type: 'refresh_token',
      refresh_token: 'servicem8-local-refresh-token',
    };
    const a = await call<Sm8Token>(t, 'servicem8', '/oauth/access_token', { form });
    expect(a.json).toMatchObject({ expires_in: 3600, token_type: 'bearer' });
    expect((await call(t, 'servicem8', '/oauth/access_token', { form })).status).toBe(400);
    const jobs = await call(t, 'servicem8', '/api_1.0/staff.json', {
      headers: { authorization: `Bearer ${a.json.access_token}` },
    });
    expect(jobs.status).toBe(200);
    expect(jobs.json).toHaveLength(3);
  });
});

describe('ServiceM8 jobs: $filter and cursor paging', () => {
  it('filters quotes by status and age with eq / lt and `and`', async () => {
    const t = await seeded();
    const all = await sm8<Sm8Job[]>(t, `/api_1.0/job.json?${q("status eq 'Quote' and active eq 1")}`);
    expect(Array.isArray(all.json)).toBe(true);
    const activeQuotes = pack.servicem8.job.filter((j) => j.status === 'Quote' && j.active === 1);
    expect(activeQuotes.length).toBeGreaterThanOrEqual(50);
    expect(all.json).toHaveLength(activeQuotes.length);
    expect(all.json.every((j) => j.status === 'Quote')).toBe(true);
    expect(all.json[0]).not.toHaveProperty('__baseline');
    const old = await sm8<Sm8Job[]>(
      t,
      `/api_1.0/job.json?${q("status eq 'Quote' and quote_date lt '2026-11-17 10:00:00'")}`,
    );
    expect(old.json.length).toBeGreaterThan(30);
    expect(old.json.every((j) => j.quote_date < '2026-11-17 10:00:00')).toBe(true);
  });

  it('rejects ge/le, unknown fields and more than 10 conditions', async () => {
    const t = await seeded();
    expect((await sm8(t, `/api_1.0/job.json?${q('total_invoice_amount ge 100')}`)).json).toEqual({
      errorCode: 400,
      message: 'Invalid Record Filter Specified',
    });
    expect((await sm8(t, `/api_1.0/job.json?${q("colour eq 'red'")}`)).status).toBe(400);
    const many = Array.from({ length: 11 }, () => 'active eq 1').join(' and ');
    expect((await sm8<Sm8Error>(t, `/api_1.0/job.json?${q(many)}`)).json.message).toMatch(
      /Maximum of 10 filter conditions/,
    );
  });

  it('pages with cursor=-1, $top and x-next-cursor until the header is absent', async () => {
    const t = await seeded();
    let cursor = '-1';
    const seen: string[] = [];
    for (let i = 0; i < 20 && cursor; i++) {
      const page = await sm8<Sm8Company[]>(t, `/api_1.0/company.json?cursor=${cursor}&$top=20`);
      seen.push(...page.json.map((r) => r.uuid));
      cursor = page.headers.get('x-next-cursor') ?? '';
    }
    const companies = pack.servicem8.company.map((c) => String(c.uuid));
    expect(companies.length).toBeGreaterThan(40);
    expect(seen).toHaveLength(companies.length);
    expect(new Set(seen)).toEqual(new Set(companies));
    expect((await sm8(t, '/api_1.0/job.json?cursor=-1&$sort=edit_date%20desc')).status).toBe(400);
  });

  it('creates a job and returns its uuid in x-record-uuid', async () => {
    const t = newTenant();
    const res = await sm8(t, '/api_1.0/job.json', {
      body: {
        status: 'Work Order',
        job_address: '1 Example St, Preston VIC 3072',
        job_description: 'Booked by Backburner',
      },
    });
    expect(res.status).toBe(200);
    const uuid = res.headers.get('x-record-uuid') as string;
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    const job = await sm8(t, `/api_1.0/job/${uuid}.json`);
    expect(job.json).toMatchObject({ uuid, status: 'Work Order', active: 1 });
  });
});

describe('ServiceM8 schedule and capacity', () => {
  it('derives booked utilisation from scheduled job activities; the busy-week pack crosses 85%', async () => {
    const t = newTenant();
    await admin(t, '/clock', { body: { now: '2026-12-01T10:00:00+11:00' } });
    const acts = await sm8(
      t,
      `/api_1.0/jobactivity.json?${q("activity_was_scheduled eq '1' and start_date gt '2026-12-02 00:00:00' and start_date lt '2026-12-03 00:00:00'")}`,
    );
    expect(acts.json).toHaveLength(3);
    expect((await admin<AdminUtilisation>(t, '/servicem8/utilisation')).json.utilisation).toBe(0.5);
    await seedMocks(t, 'stringybark-busy-week');
    expect((await admin<AdminUtilisation>(t, '/servicem8/utilisation')).json.utilisation).toBeGreaterThan(
      0.85,
    );
  });
});

describe('ServiceM8 thin webhooks', () => {
  it('fires {object, entry[{uuid, changed_fields, time}], resource_url} to subscribers when a job changes', async () => {
    const hook = await receiver();
    try {
      const t = newTenant();
      await seedMocks(t, 'stringybark-completed-job', { phone: '+61491570159' });
      const sub = await sm8(t, '/webhook_subscriptions/object', {
        form: {
          object: 'job',
          fields: 'status,payment_received',
          callback_url: `${hook.base}/webhook/servicem8/job-updated?token=abc`,
          unique_id: 'backburner',
        },
      });
      expect(sub.json).toEqual({ success: true });
      const uuid = '458d4b03-e2f3-5dc2-a0c3-2c8725b71098';
      await sm8<Sm8Job>(t, `/api_1.0/job/${uuid}.json`).then((r) => expect(r.json.status).toBe('Completed'));
      const res = await call<AdminJobChange>(t, '_admin', `/servicem8/job/${uuid}`, {
        method: 'PATCH',
        body: { status: 'Work Order' },
      });
      expect(res.json.webhooks).toEqual([
        { callback_url: `${hook.base}/webhook/servicem8/job-updated?token=abc`, status: 200 },
      ]);
      const [got] = await hook.waitFor(1);
      const body = JSON.parse(got?.body ?? '{}');
      expect(body).toMatchObject({
        object: 'job',
        entry: [{ uuid, changed_fields: ['status'] }],
        resource_url: `https://api.servicem8.com/api_1.0/job/${uuid}.json`,
      });
      expect(body.entry[0].time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(got?.url).toBe('/webhook/servicem8/job-updated?token=abc');
    } finally {
      await hook.close();
    }
  });
});
