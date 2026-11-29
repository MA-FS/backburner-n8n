// The run clock: deadlines and step offsets count from the moment setup is done and the first step is due, so
// a slow demo-clock call or event write never counts against the workflows. A run that cannot start says why.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scenarios } from '../../src/console/scenarios/catalog.js';
import { type Run, startRun, stopRun } from '../../src/console/scenarios/runner.js';
import { tenantIdFor } from '../../src/console/sessions.js';

/** The events the runner reads back from the database. */
const events: Array<{
  event_id: number;
  type: string;
  payload: Record<string, unknown>;
  created_at: string;
}> = [];
/**
 * The database as the runner sees it: how long a read of the events takes, and for a scenario SQL check, when
 * (on the run's clock, at the moment the query starts) its state becomes true and how long each query takes.
 */
const reads = {
  eventsMs: () => 0,
  runStart: () => 0,
  sqlTrueFrom: Number.POSITIVE_INFINITY,
  sqlMs: 0,
  /** Until then (on the run's clock), every query is cancelled at the database's statement timeout. */
  sqlCancelledUntil: 0,
  /** From then on (on the run's clock), every query fails as if the connection dropped. */
  sqlFailsFrom: Number.POSITIVE_INFINITY,
};
vi.mock('../../src/lib/db.js', () => ({
  pool: {
    query: async (sql: string) => {
      if (!sql.includes('FROM events')) return { rows: [] };
      const ms = reads.eventsMs();
      if (ms > 0) await new Promise((r) => setTimeout(r, ms));
      return { rows: events };
    },
  },
  withTransaction: async <T>(fn: (db: { query: (sql: string) => Promise<unknown> }) => Promise<T>) =>
    fn({
      query: async (sql: string) => {
        if (sql.startsWith('SET')) return { rows: [] };
        const at = Date.now() - reads.runStart();
        await new Promise((r) => setTimeout(r, reads.sqlMs));
        if (at < reads.sqlCancelledUntil)
          throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        if (at >= reads.sqlFailsFrom) throw new Error('Connection terminated unexpectedly');
        return { rows: [{ ok: at >= reads.sqlTrueFrom }] };
      },
    }),
}));

const tenant = tenantIdFor('runnerclocktests', 1);
const SETUP_MS = 400;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Webhook deliveries the runner made, in order. */
const delivered: string[] = [];

/** Answers the demo-clock call with `clock` after SETUP_MS, a delivery as n8n's 200, anything else with {}. */
function sandbox(clock: number) {
  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    if (String(url).endsWith('/vendors/_admin/clock')) {
      await sleep(SETUP_MS);
      return new Response('{}', { status: clock });
    }
    if (String(url).endsWith('/vendors/_admin/deliver')) {
      delivered.push(String(init?.body ?? ''));
      return Response.json({ status: 200, body: '', raw: '{"messageType":"CALL"}' });
    }
    return new Response('{}', { status: 200 });
  });
}

async function until(run: Run, done: (run: Run) => boolean, tries = 100) {
  for (let i = 0; i < tries && !done(run); i++) await sleep(50);
}

afterEach(() => {
  stopRun(tenant);
  events.length = 0;
  Object.assign(reads, {
    eventsMs: () => 0,
    runStart: () => 0,
    sqlTrueFrom: Number.POSITIVE_INFINITY,
    sqlMs: 0,
    sqlCancelledUntil: 0,
    sqlFailsFrom: Number.POSITIVE_INFINITY,
  });
  delivered.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('scenario run clock', () => {
  const scenario = scenarios()[0];
  if (!scenario) throw new Error('no scenarios');

  it('starts once the demo clock is pinned, not when the visitor clicks', async () => {
    sandbox(200);
    const clicked = Date.now();
    const run = startRun(tenant, scenario);
    await until(run, (r) => r.steps[0]?.status !== 'waiting');
    expect(run.steps[0]?.status).not.toBe('waiting');
    expect(run.startedAt - clicked).toBeGreaterThanOrEqual(SETUP_MS);
  });

  it('fails a run whose setup fails, with the reason on the card', async () => {
    sandbox(503);
    const run = startRun(tenant, scenario);
    await until(run, (r) => r.status !== 'running');
    expect(run).toMatchObject({ status: 'failed', error: 'could not set the demo clock: HTTP 503' });
    expect(run.finishedAt).toBeGreaterThanOrEqual(run.startedAt);
    expect(run.steps.every((s) => s.status === 'waiting')).toBe(true);
  });

  it('holds a customer text until the customer has had the replies it answers', async () => {
    sandbox(200);
    const [call, text] = scenario.steps;
    if (call?.kind !== 'webhook' || text?.kind !== 'webhook')
      throw new Error('scenario 1 starts with two webhooks');
    const run = startRun(tenant, {
      ...scenario,
      steps: [
        { ...call, at_ms: 0 },
        { ...text, at_ms: 100, after_replies: 1 },
      ],
    });
    await sleep(SETUP_MS + 600);
    expect(run.steps.map((s) => s.status)).toEqual(['sent', 'waiting']);
    events.push({
      event_id: 1,
      type: 'sms.sent',
      payload: { to: scenario.customer_phone, purpose: 'conversational' },
      created_at: new Date().toISOString(),
    });
    await until(run, (r) => r.steps[1]?.status === 'sent');
    expect(run.steps[1]?.status).toBe('sent');
  });

  it('sends nothing more once a customer text’s reply has not come by its cutoff, and says which', async () => {
    vi.useFakeTimers();
    sandbox(200);
    const [call, text, text2] = scenario.steps;
    if (call?.kind !== 'webhook' || text?.kind !== 'webhook' || text2?.kind !== 'webhook')
      throw new Error('scenario 1 starts with three webhooks');
    // One check due at 1 s: every verdict is in 1 s + the polling grace after the start.
    const run = startRun(tenant, {
      ...scenario,
      steps: [
        { ...call, at_ms: 0 },
        { ...text, at_ms: 100, after_replies: 1 },
        { ...text2, at_ms: 200, after_replies: 2 },
      ],
      expect: [{ kind: 'event', type: 'sms.sent', within_ms: 1000 }],
    });
    // Well past the old cutoff (every deadline, the last offset and 15 s more).
    await vi.advanceTimersByTimeAsync(30_000);
    expect(run.steps.map((s) => s.status)).toEqual(['sent', 'skipped', 'skipped']);
    expect(run.steps[1]?.error).toBe('not sent: the customer had 0 of the 1 reply this text answers by 4 s');
    expect(run.steps[2]?.error).toBe('not sent: step 2 was not sent');
    expect(delivered).toHaveLength(1);
    expect(run.status).toBe('failed');
    expect(run.finishedAt).toBeDefined();
  });

  it('waits the full answer time for a step sent on time, whatever the checks’ deadlines', async () => {
    // The only check is due at 0.1 s, so every verdict is in at 3.1 s; the drain is answered after 3.6 s.
    vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
      if (String(url).includes('/webhook/ops/')) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 3600);
          init?.signal?.addEventListener('abort', () => {
            clearTimeout(t);
            reject(init.signal?.reason);
          });
        });
      }
      return new Response('{}', { status: 200 });
    });
    const run = startRun(tenant, {
      ...scenario,
      steps: [{ kind: 'ops', at_ms: 0, path: 'ops/outbox-drain', payload: {} }],
      expect: [{ kind: 'event', type: 'sms.sent', within_ms: 100 }],
    });
    await until(run, (r) => r.steps[0]?.status !== 'waiting' && r.steps[0]?.status !== 'running', 120);
    expect(run.steps[0]).toMatchObject({ status: 'sent', http: 200 });
  }, 10_000);

  it('sends a customer text whose reply was stored before the cutoff, though the look that saw it ended after', async () => {
    sandbox(200);
    const [call, text] = scenario.steps;
    if (call?.kind !== 'webhook' || text?.kind !== 'webhook')
      throw new Error('scenario 1 starts with two webhooks');
    // Cutoff: the check's 0.1 s deadline plus the 3 s grace. The reply is stored at 2.9 s, and from then on
    // a look at the events takes 600 ms.
    const run = startRun(tenant, {
      ...scenario,
      steps: [
        { ...call, at_ms: 0 },
        { ...text, at_ms: 100, after_replies: 1 },
      ],
      expect: [{ kind: 'event', type: 'sms.sent', within_ms: 100 }],
    });
    await until(run, (r) => r.steps[0]?.status === 'sent');
    reads.eventsMs = () => (Date.now() - run.startedAt >= 2900 ? 600 : 0);
    await sleep(Math.max(0, run.startedAt + 2900 - Date.now()));
    events.push({
      event_id: 1,
      type: 'sms.sent',
      payload: { to: scenario.customer_phone, purpose: 'conversational' },
      created_at: new Date(run.startedAt + 2900).toISOString(),
    });
    await until(run, (r) => r.steps[1]?.status !== 'waiting' && r.steps[1]?.status !== 'running', 120);
    expect(run.steps[1]).toMatchObject({ status: 'sent' });
  }, 10_000);

  it('keeps looking at a state check that missed its deadline long enough to say when it came true', async () => {
    vi.useFakeTimers();
    sandbox(200);
    const [call] = scenario.steps;
    if (call?.kind !== 'webhook') throw new Error('scenario 1 starts with a webhook');
    // A 12 s mock check whose state comes true at 17 s, inside the first-run ceiling of 12 + 3 + 5 s.
    let run: Run | undefined;
    vi.stubGlobal('fetch', async (url: string | URL) => {
      if (String(url).endsWith('/vendors/_admin/expect'))
        return Response.json({ ok: run !== undefined && Date.now() - run.startedAt >= 17_000 });
      if (String(url).endsWith('/vendors/_admin/deliver'))
        return Response.json({ status: 200, body: '', raw: '{"messageType":"CALL"}' });
      return new Response('{}', { status: 200 });
    });
    run = startRun(tenant, {
      ...scenario,
      steps: [{ ...call, at_ms: 0 }],
      expect: [{ kind: 'mock', vendor: 'ghl', expect: { object: 'appointment' }, within_ms: 12_000 }],
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(run.status).toBe('failed');
    expect(run.checks[0]).toMatchObject({ status: 'failed', note: 'late: true at 17 s against 12 s' });
  });

  it('times a state check by when its look began, however long the database took to answer', async () => {
    vi.useFakeTimers();
    sandbox(200);
    const [call] = scenario.steps;
    if (call?.kind !== 'webhook') throw new Error('scenario 1 starts with a webhook');
    // True from 7.2 s against an 8 s deadline; every query takes 2.5 s to answer.
    reads.sqlTrueFrom = 7200;
    reads.sqlMs = 2500;
    const run = startRun(tenant, {
      ...scenario,
      steps: [{ ...call, at_ms: 0 }],
      expect: [{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }],
    });
    reads.runStart = () => run.startedAt;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(run.checks[0]?.status).toBe('passed');
    expect(run.checks[0]?.at_ms).toBeLessThanOrEqual(8000 + 3000);
    expect(run.status).toBe('passed');
  });

  it('does not count a query the database cancelled at its statement timeout against the check', async () => {
    vi.useFakeTimers();
    sandbox(200);
    const [call] = scenario.steps;
    if (call?.kind !== 'webhook') throw new Error('scenario 1 starts with a webhook');
    // Due at 1 s; the database cancels every look until 6 s, by when the state is true.
    reads.sqlTrueFrom = 0;
    reads.sqlCancelledUntil = 6000;
    const run = startRun(tenant, {
      ...scenario,
      steps: [{ ...call, at_ms: 0 }],
      expect: [{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 1000 }],
    });
    reads.runStart = () => run.startedAt;
    await vi.advanceTimersByTimeAsync(40_000);
    expect(run.checks[0]).toMatchObject({ status: 'unavailable' });
    expect(run.checks[0]?.note).toMatch(/^could not be judged: not looked at between 0 s and 6 s/);
    expect(run.status).toBe('partial');
  });

  it('takes a look that failed or answered without a verdict as a missed look, not as the state', async () => {
    vi.useFakeTimers();
    sandbox(200);
    const [call] = scenario.steps;
    if (call?.kind !== 'webhook') throw new Error('scenario 1 starts with a webhook');
    // The state is true throughout; the mock answers one look with a 503 and one with a body that has no verdict.
    let looks = 0;
    vi.stubGlobal('fetch', async (url: string | URL) => {
      if (String(url).endsWith('/vendors/_admin/expect')) {
        looks++;
        if (looks === 3) return new Response('upstream busy', { status: 503 });
        if (looks === 4) return Response.json({ error: 'busy' });
        return Response.json({ ok: true });
      }
      if (String(url).endsWith('/vendors/_admin/deliver'))
        return Response.json({ status: 200, body: '', raw: '{"messageType":"CALL"}' });
      return new Response('{}', { status: 200 });
    });
    const run = startRun(tenant, {
      ...scenario,
      steps: [{ ...call, at_ms: 0 }],
      expect: [{ kind: 'mock', vendor: 'ghl', expect: { object: 'appointment' }, within_ms: 8000 }],
    });
    await vi.advanceTimersByTimeAsync(40_000);
    expect(run.checks[0]).toMatchObject({ status: 'passed' });
    expect(run.status).toBe('passed');
    expect(looks).toBeGreaterThan(4);
  });

  it('does not say a state held to the end without a look that succeeded after the last step', async () => {
    vi.useFakeTimers();
    sandbox(200);
    const [call] = scenario.steps;
    if (call?.kind !== 'webhook') throw new Error('scenario 1 starts with a webhook');
    // True at the first look; every look from 0.5 s on fails.
    reads.sqlTrueFrom = 0;
    reads.sqlFailsFrom = 500;
    const run = startRun(tenant, {
      ...scenario,
      steps: [{ ...call, at_ms: 0 }],
      expect: [{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }],
    });
    reads.runStart = () => run.startedAt;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(run.checks[0]).toMatchObject({
      status: 'unavailable',
      note: 'could not be judged: true at 0 s, no look succeeded after the last step',
    });
    expect(run.status).toBe('partial');
  });
});
