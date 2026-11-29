// How a scenario's steps are sent, shared by the console's runner and the headless runner in tests/agent.
//
// Three things are kept apart:
//   * Effect deadlines (each observation's `within_ms`) judge the workflows. They are fixture values and
//     nothing here changes them; observations.ts applies them.
//   * The execution budget bounds sending the steps and waiting for their answers. Each step is sent at its
//     offset, a customer text first waits for the replies it answers, and every request gets the full time
//     its kind is allowed to take to be answered (ANSWER_MS). The budget is the latest any step can then still
//     be waiting for its answer, plus START_SLACK_MS for a step that starts late because the one before it was
//     slow to answer. A step whose full answer time no longer fits is not sent, so no request is ever cut short
//     by the budget and every request has ended when it runs out.
//   * State checks are sampled, and how late a look may be is the sampling allowance in observations.ts.
//
// A customer text with `after_replies` waits until the customer has had that many texts, judged on when each
// reply was stored: a reply stored by the cutoff (the step's offset or the verdict time, whichever is later)
// counts even when the look that finds it ends after the cutoff, and a look that began at or after the cutoff
// is final.
import type { z } from 'zod';
import type { ScenarioStep } from '../../../contracts/scenarios.js';
import { within } from '../../lib/within.js';
import { deadlineMs, GRACE_MS, lateLooksEndMs, type Obs } from './observations.js';

type Step = z.infer<typeof ScenarioStep>;

/** The longest each kind of step may take to be answered. An ops step runs its workflow to the end before n8n
 *  answers (the outbox drain sends every due touch first), so it gets as long as a busy drain takes. */
export const ANSWER_MS: Record<Step['kind'], number> = { webhook: 30_000, ops: 60_000, sandbox: 20_000 };

/** How late a step may start after its slot (an earlier step slow to answer, the last reply look still out). */
export const START_SLACK_MS = 5_000;

/** The longest one look for replies may take; past it the look counts as nothing found. */
export const REPLY_LOOK_MS = 3_000;
const REPLY_LOOK_EVERY_MS = 500;

/** When a gated text stops waiting for its replies, on the run's clock. */
export const replyCutoffMs = (step: Step, expect: Obs[]): number => Math.max(step.at_ms, deadlineMs(expect));

/** The run's execution budget on its clock (see the header). */
export function executionBudgetMs(steps: Step[], expect: Obs[]): number {
  return Math.max(
    0,
    ...steps.map(
      (s) =>
        (s.kind === 'webhook' && s.after_replies ? replyCutoffMs(s, expect) : s.at_ms) +
        START_SLACK_MS +
        ANSWER_MS[s.kind],
    ),
  );
}

/**
 * How long, on the run's clock, a runner keeps checking at most: every step is sent or skipped by the
 * execution budget, every check has its verdict by its deadline, a missed state check is looked at through
 * its late window, and a passed state check is looked at once more a grace after the last step.
 */
export const checkerBudgetMs = (steps: Step[], expect: Obs[]): number =>
  Math.max(executionBudgetMs(steps, expect) + GRACE_MS, deadlineMs(expect), lateLooksEndMs(expect)) +
  2 * CHECK_EVERY_MS;

/** How often a runner checks the expected observations. */
export const CHECK_EVERY_MS = 1000;

/** What a runner supplies to have its steps sent. Times are epoch milliseconds. */
export type Dispatch = {
  /** When the run's clock started. */
  startedAt: number;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** True once the run was stopped from outside; nothing more is sent. */
  stopped: () => boolean;
  /** How many texts the scenario's customer has had that were stored at or before `by`. */
  repliesStoredBy: (by: number) => Promise<number>;
  /** Sends step `index`, waiting at most `timeoutMs` for its answer. Records the result itself. */
  send: (index: number, timeoutMs: number) => Promise<void>;
  /** Records that step `index` was not sent, and why. */
  skip: (index: number, reason: string) => void;
};

const seconds = (ms: number) => `${Math.round(ms / 1000)} s`;

/**
 * Waits for a gated text's replies; how many were stored by the cutoff. The answer is final once a look that
 * began at or after the cutoff succeeded; looks that keep failing are given up START_SLACK_MS after it.
 */
async function awaitReplies(d: Dispatch, want: number, cutoff: number): Promise<number> {
  let had = 0;
  for (;;) {
    const began = d.now();
    const seen = await within(d.repliesStoredBy(cutoff), REPLY_LOOK_MS).catch(() => undefined);
    if (seen !== undefined) had = seen;
    if (had >= want || d.stopped()) return had;
    if ((seen !== undefined && began >= cutoff) || began >= cutoff + START_SLACK_MS) return had;
    await d.sleep(began < cutoff ? Math.min(REPLY_LOOK_EVERY_MS, cutoff - d.now()) : REPLY_LOOK_EVERY_MS);
  }
}

/**
 * Sends the steps in order, at their offsets. The steps are one script: once a step is not sent, none after it
 * is either. Resolves when every step was sent or skipped (or the run was stopped).
 */
export async function dispatchSteps(steps: Step[], expect: Obs[], d: Dispatch): Promise<void> {
  const budgetEnd = d.startedAt + executionBudgetMs(steps, expect);
  let notSent: string | undefined;
  for (const [i, step] of steps.entries()) {
    if (d.stopped()) return;
    if (!notSent) {
      await d.sleep(d.startedAt + step.at_ms - d.now());
      if (step.kind === 'webhook' && step.after_replies) {
        const want = step.after_replies;
        const cutoff = replyCutoffMs(step, expect);
        const had = await awaitReplies(d, want, d.startedAt + cutoff);
        if (had < want)
          notSent = `not sent: the customer had ${had} of the ${want} ${want === 1 ? 'reply' : 'replies'} this text answers by ${seconds(cutoff)}`;
      }
    }
    if (d.stopped()) return;
    const left = budgetEnd - d.now();
    if (!notSent && left < ANSWER_MS[step.kind])
      notSent = `not sent: ${seconds(Math.max(0, left))} were left of the run’s ${seconds(budgetEnd - d.startedAt)} for sending, and this step may take ${seconds(ANSWER_MS[step.kind])} to be answered`;
    if (notSent) {
      d.skip(i, notSent);
      notSent = `not sent: step ${i + 1} was not sent`;
      continue;
    }
    await d.send(i, ANSWER_MS[step.kind]);
  }
}
