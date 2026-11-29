// The headless scenario runner's own rules, without a stack: the console's schedule (schedule.ts), a customer text
// whose reply never comes is not sent (nor anything after it) and the result says which reply was missing,
// and the tenant is dropped however the run ends.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stack = vi.hoisted(() => ({
  dropped: [] as string[][],
  events: [] as Array<{
    type: string;
    payload: Record<string, unknown>;
    summary: string;
    created_at: string;
  }>,
}));

vi.mock('../support/stack.js', () => ({
  N8N: 'http://n8n.test',
  admin: async () => ({}),
  createTenant: (prefix: string) => `${prefix}-0000`,
  dropTenants: (tenants: string[]) => stack.dropped.push(tenants),
  lit: (s: string) => `'${s}'`,
  rows: (query: string) => (query.includes('FROM events') ? stack.events : []),
}));

const { loadScenarios, runScenario } = await import('./scenario-runner.js');

const s1 = loadScenarios().scenarios.find((s) => s.id === 's1-missed-call-booking');
if (!s1) throw new Error('scenario 1 missing');
const [call, text, text2] = s1.steps;
if (call?.kind !== 'webhook' || text?.kind !== 'webhook' || text2?.kind !== 'webhook')
  throw new Error('scenario 1 starts with three webhooks');
// One observation due at 6 s: every verdict is in by 9 s (its deadline plus the grace), the gated texts' cutoff.
const gated = {
  ...s1,
  steps: [
    { ...call, at_ms: 0 },
    { ...text, at_ms: 100, after_replies: 1 },
    { ...text2, at_ms: 200, after_replies: 2 },
  ],
  expect: [{ kind: 'event' as const, type: 'sms.sent', within_ms: 6000 }],
};

const posted: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', async (url: string | URL) => {
    posted.push(String(url));
    return new Response('{}', { status: 200 });
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  posted.length = 0;
  stack.dropped.length = 0;
  stack.events.length = 0;
});

describe('headless scenario runner', () => {
  it('sends nothing after a customer text whose reply never came, says which, and ends by its deadline', async () => {
    let result: Awaited<ReturnType<typeof runScenario>> | undefined;
    void runScenario(gated).then((r) => {
      result = r;
    });
    // The cutoff (9 s), a grace for the last step's effects (3 s) and the runner's 2 s look for stragglers.
    await vi.advanceTimersByTimeAsync(14_500);
    expect(result).toBeDefined();
    expect(result?.steps.map((s) => s.status)).toEqual([200, null, null]);
    expect(result?.steps[1]?.body).toBe(
      'not sent: the customer had 0 of the 1 reply this text answers by 9 s',
    );
    expect(result?.steps[2]?.body).toBe('not sent: step 2 was not sent');
    expect(posted).toHaveLength(1);
    expect(stack.dropped).toEqual([['e2e-s1-0000']]);
  });

  it('drops the tenant when a send throws', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new Error('connection refused');
    });
    const run = runScenario(gated);
    const settled = expect(run).rejects.toThrow('connection refused');
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
    expect(stack.dropped).toEqual([['e2e-s1-0000']]);
  });
});
