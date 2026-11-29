// How a scenario's steps are sent (shared by the console and the headless runner), on a virtual clock: every
// request gets its kind's full answer time whatever the checks' deadlines; a customer text's replies are
// judged on when they were stored, so the look that ends after the cutoff still counts and a reply stored
// after it does not; a later input in a scenario with only absence checks is still sent; and a step that
// can no longer be answered within the run's budget is not sent, nor anything after it.
import { describe, expect, it } from 'vitest';
import type { Obs } from '../../src/console/scenarios/observations.js';
import {
  ANSWER_MS,
  type Dispatch,
  dispatchSteps,
  executionBudgetMs,
  REPLY_LOOK_MS,
  START_SLACK_MS,
} from '../../src/console/scenarios/schedule.js';

type Step = Parameters<typeof dispatchSteps>[0][number];
const text = (at_ms: number, after_replies?: number): Step => ({
  kind: 'webhook',
  at_ms,
  vendor: 'ghl',
  path: 'ghl/inbound-message',
  content_type: 'application/json',
  payload: {},
  ...(after_replies ? { after_replies } : {}),
});
const drain = (at_ms: number): Step => ({ kind: 'ops', at_ms, path: 'ops/outbox-drain', payload: {} });
const event = (within_ms: number): Obs => ({ kind: 'event', type: 'sms.sent', within_ms });

/** A run on a virtual clock: sleeping and slow answers move it; replies are stored at the given times. */
function run(opts: { replies?: number[]; answerMs?: number[]; lookMs?: (at: number) => number } = {}) {
  let clock = 1_000_000;
  const startedAt = clock;
  const log: Array<{ step: number; at: number; timeoutMs?: number; skipped?: string }> = [];
  const d: Dispatch = {
    startedAt,
    now: () => clock,
    sleep: async (ms) => {
      clock += Math.max(0, ms);
    },
    stopped: () => false,
    repliesStoredBy: async (by) => {
      const began = clock;
      clock += opts.lookMs?.(began - startedAt) ?? 10;
      return (opts.replies ?? []).filter((r) => startedAt + r <= Math.min(by, began)).length;
    },
    send: async (step, timeoutMs) => {
      log.push({ step, at: clock - startedAt, timeoutMs });
      clock += Math.min(timeoutMs, opts.answerMs?.[step] ?? 50);
    },
    skip: (step, reason) => log.push({ step, at: clock - startedAt, skipped: reason }),
  };
  return { d, log };
}

describe('sending a scenario’s steps', () => {
  it('gives every request its full answer time, even when every check is due before it is answered', async () => {
    const { d, log } = run({ answerMs: [6000] });
    await dispatchSteps([drain(8000)], [event(8000)], d);
    expect(log).toEqual([{ step: 0, at: 8000, timeoutMs: ANSWER_MS.ops }]);
  });

  it('sends a customer text whose reply was stored by the cutoff, though the look that saw it ended after', async () => {
    // Cutoff: the check's 1 s deadline plus the 3 s grace. The reply is stored at 3.9 s; the last look before
    // the cutoff begins at 3.95 s and takes 2 s.
    const { d, log } = run({ replies: [3900], lookMs: (at) => (at >= 3900 ? 2000 : 10) });
    await dispatchSteps([text(0), text(100, 1)], [event(1000)], d);
    expect(log[1]).toMatchObject({ step: 1, timeoutMs: ANSWER_MS.webhook });
    expect(log[1]?.at).toBeGreaterThan(4000);
  });

  it('does not send a customer text whose reply was stored only after the cutoff', async () => {
    const { d, log } = run({ replies: [4200] });
    await dispatchSteps([text(0), text(100, 1), text(200)], [event(1000)], d);
    expect(log.slice(1)).toEqual([
      {
        step: 1,
        at: expect.any(Number),
        skipped: 'not sent: the customer had 0 of the 1 reply this text answers by 4 s',
      },
      { step: 2, at: expect.any(Number), skipped: 'not sent: step 2 was not sent' },
    ]);
  });

  it('ends a wait whose looks never answer, bounding each look', async () => {
    const { d, log } = run({ lookMs: () => 60_000 });
    await dispatchSteps([text(0), text(100, 1)], [event(1000)], d);
    expect(log[1]?.skipped).toMatch(/^not sent: the customer had 0 of the 1 reply/);
    // Each look is abandoned after REPLY_LOOK_MS on the real clock; on this clock the stuck look is the one wait.
    expect(REPLY_LOOK_MS).toBeLessThan(START_SLACK_MS);
  });

  it('sends a later input of a scenario that only has absence checks', async () => {
    const { d, log } = run();
    await dispatchSteps([text(0), text(10_000)], [{ kind: 'absent', type: 'guard.emergency' }], d);
    expect(log.map((l) => [l.step, l.at, l.skipped])).toEqual([
      [0, 0, undefined],
      [1, 10_000, undefined],
    ]);
  });

  it('does not send a step whose full answer time no longer fits the run’s budget, nor what follows', async () => {
    // A webhook that takes its full 30 s to be answered leaves the next one 5 s of the 35.2 s budget.
    const steps = [text(0), text(100), text(200)];
    const { d, log } = run({ answerMs: [ANSWER_MS.webhook] });
    await dispatchSteps(steps, [event(1000)], d);
    expect(log[0]?.timeoutMs).toBe(ANSWER_MS.webhook);
    expect(log[1]?.skipped).toMatch(
      /^not sent: .* were left of the run’s .* for sending, and this step may take 30 s/,
    );
    expect(log[2]?.skipped).toBe('not sent: step 2 was not sent');
  });

  it('sizes the budget from the offsets, the reply cutoffs and the answer times', () => {
    expect(executionBudgetMs([text(0), drain(8000)], [event(8000)])).toBe(
      8000 + START_SLACK_MS + ANSWER_MS.ops,
    );
    expect(executionBudgetMs([text(0), text(100, 1)], [event(50_000)])).toBe(
      53_000 + START_SLACK_MS + ANSWER_MS.webhook,
    );
  });
});
