// Checks a scenario's expected observations (fixtures/scenarios.json `expect`) against what the workflows
// actually did in the visitor's tenant: trace events, SQL against the app database, and mock state.
import type { z } from 'zod';
import type { ConsoleEvent } from '../../../contracts/events.js';
import type { Observation } from '../../../contracts/scenarios.js';
import { describeType } from '../labels.js';

export type Obs = z.infer<typeof Observation>;

export type CheckStatus = 'pending' | 'passed' | 'failed' | 'unavailable';

export type CheckState = {
  index: number;
  obs: Obs;
  label: string;
  detail: string;
  status: CheckStatus;
  /**
   * Milliseconds after the scenario started when it was satisfied (or broken, for `absent`): an event's stored
   * time, or the start of the look that first saw a state check true.
   */
  at_ms?: number;
  /** A state check not yet seen true: the start of the latest look that saw it false. */
  last_false_ms?: number;
  /** A passed state check: the start of the latest look that saw it still true. */
  held_ms?: number;
  note?: string;
};

const looseEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a === 'number' || typeof b === 'number') return Number(a) === Number(b) && a !== '' && b !== '';
  if (a && b && typeof a === 'object' && typeof b === 'object')
    return JSON.stringify(a) === JSON.stringify(b);
  return false;
};

/** `where` matches against the event payload first, then the event's own columns. */
export function eventMatches(event: ConsoleEvent, type: string, where?: Record<string, unknown>): boolean {
  if (event.type !== type) return false;
  if (!where) return true;
  return Object.entries(where).every(([k, v]) => {
    const fromPayload = event.payload?.[k];
    const fromRow = (event as Record<string, unknown>)[k];
    return looseEqual(fromPayload !== undefined ? fromPayload : fromRow, v);
  });
}

const fmtWhere = (where?: Record<string, unknown>) =>
  where
    ? Object.entries(where)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(', ')
    : '';

const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;

function describeObservation(obs: Obs): { label: string; detail: string } {
  switch (obs.kind) {
    case 'event': {
      const { label } = describeType(obs.type);
      const count =
        obs.count !== undefined ? (obs.count === 1 ? 'exactly once' : `exactly ${obs.count}×`) : '';
      return {
        label: [label, count].filter(Boolean).join(' '),
        detail: [obs.type, fmtWhere(obs.where), `within ${seconds(obs.within_ms)}`]
          .filter(Boolean)
          .join(' · '),
      };
    }
    case 'absent': {
      const { label } = describeType(obs.type);
      return {
        label: `Never: ${label.toLowerCase()}`,
        detail: [obs.type, fmtWhere(obs.where)].filter(Boolean).join(' · '),
      };
    }
    case 'sql':
      return {
        label: obs.note ? obs.note.charAt(0).toUpperCase() + obs.note.slice(1) : 'Database check',
        detail: `SQL · within ${seconds(obs.within_ms)}`,
      };
    case 'mock': {
      const what = Object.entries(obs.expect)
        .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
        .join(', ');
      return {
        label: `${obs.vendor.toUpperCase()} mock shows ${String(obs.expect.object ?? 'state')}`,
        detail: `${what} · within ${seconds(obs.within_ms)}`,
      };
    }
  }
}

export function initialChecks(expect: Obs[]): CheckState[] {
  return expect.map((obs, index) => ({ index, obs, status: 'pending', ...describeObservation(obs) }));
}

/** How long after a deadline an event check waits for its verdict (the polling delay before a verdict). */
export const GRACE_MS = 3000;

/**
 * The sampling allowance: how long after its deadline a SQL or mock check may first be seen true. State has
 * no timestamp of its own, so the runner looks at it (about once a second; each look is stamped with when it
 * began) and this covers the gap between looks. Only a look that succeeded and answered true or false is
 * evidence about the workflows; one that failed, timed out or answered anything else is a missed look and
 * decides nothing. A check is late only when a look that began after its deadline still saw it false; when the
 * looks themselves were further apart than this across the deadline, the check cannot be judged and says so
 * (sampling lag is not counted against the workflows).
 */
export const STATE_POLL_MS = 3000;
/** How long after its allowance a state check that missed it is still looked at, so the card says how late. */
export const LATE_LOOK_MS = 10_000;
const NOT_TRUE_IN_TIME = 'not true in time';

/**
 * Re-evaluates the event-based checks against the tenant's events. Pure: SQL and mock checks are settled by
 * the runner. `elapsed` is ms since the run started; `done` means every step has been sent and every
 * deadline has passed, which is when `absent` checks can pass.
 */
export function evaluateEventChecks(
  checks: CheckState[],
  events: ConsoleEvent[],
  startedAt: number,
  elapsed: number,
  done: boolean,
): void {
  for (const check of checks) {
    if (check.status !== 'pending') continue;
    const { obs } = check;
    if (obs.kind === 'event') {
      // Deadlines are measured on the events' own timestamps: an event that arrives late fails the check
      // even when the page sees it. GRACE_MS only covers the polling delay before a verdict is given.
      const hits = events.filter((e) => eventMatches(e, obs.type, obs.where));
      const at = (e: ConsoleEvent) => new Date(e.created_at).getTime() - startedAt;
      const inTime = hits.filter((e) => at(e) <= obs.within_ms);
      const firstAt = hits[0] ? at(hits[0]) : undefined;
      if (obs.count !== undefined) {
        if (hits.length > obs.count) {
          check.status = 'failed';
          check.note = `seen ${hits.length}×`;
          check.at_ms = firstAt;
        } else if (elapsed > obs.within_ms + GRACE_MS) {
          check.status = inTime.length === obs.count && hits.length === obs.count ? 'passed' : 'failed';
          check.at_ms = firstAt;
          if (hits.length !== obs.count) check.note = `seen ${hits.length}×`;
          else if (inTime.length !== obs.count) check.note = `late: ${seconds(firstAt ?? 0)}`;
        }
      } else if (inTime.length > 0) {
        check.status = 'passed';
        check.at_ms = at(inTime[0] as ConsoleEvent);
      } else if (hits.length > 0) {
        check.status = 'failed';
        check.at_ms = firstAt;
        check.note = `late: ${seconds(firstAt ?? 0)} against ${seconds(obs.within_ms)}`;
      } else if (elapsed > obs.within_ms + GRACE_MS) {
        check.status = 'failed';
        check.note = 'not seen in time';
      }
    } else if (obs.kind === 'absent') {
      const hit = events.find((e) => eventMatches(e, obs.type, obs.where));
      if (hit) {
        check.status = 'failed';
        check.at_ms = new Date(hit.created_at).getTime() - startedAt;
        check.note = 'it happened';
      } else if (done) {
        check.status = 'passed';
      }
    }
  }
}

/** What one successful look at a state check saw; 'unavailable' when the mocks cannot evaluate it. */
export type StateResult = boolean | 'unavailable';

const isStateCheck = (c: CheckState) => c.obs.kind === 'sql' || c.obs.kind === 'mock';

/** A state check that failed its deadline without ever being seen true: still looked at, to say how late. */
const missedSoFar = (c: CheckState) =>
  c.status === 'failed' && c.note === NOT_TRUE_IN_TIME && c.at_ms === undefined;

/** The end of a state check's late window (deadline, allowance, then LATE_LOOK_MS). */
const lateWindowEnd = (obs: Obs) => ('within_ms' in obs ? obs.within_ms : 0) + STATE_POLL_MS + LATE_LOOK_MS;

/** The checks the runner evaluates against the database or the mocks on a tick `elapsed` ms into the run. */
export const stateChecksToEvaluate = (checks: CheckState[], elapsed: number): CheckState[] =>
  checks.filter(
    (c) =>
      isStateCheck(c) &&
      (c.status === 'pending' ||
        c.status === 'passed' ||
        (missedSoFar(c) && elapsed <= lateWindowEnd(c.obs))),
  );

/**
 * Settles a SQL or mock-state check from one successful look that began `elapsed` ms into the run. These
 * describe state that must hold for the rest of the run ("exactly one booking", "no send outside the window"),
 * not a moment: a check passes when a look by its deadline plus STATE_POLL_MS first sees it true, keeps being
 * evaluated while the run goes on, and fails if a look sees it false before the run ends. First seen true
 * later, it is late when a look that began after its deadline had still seen it false, and cannot be judged
 * when no look happened between before its deadline and after its allowance. One that missed its deadline is
 * still looked at so the card can say how late.
 */
export function applyStateResult(check: CheckState, result: StateResult, elapsed: number): void {
  const { obs } = check;
  const deadline = 'within_ms' in obs ? obs.within_ms : 0;
  const late = () => `late: true at ${seconds(elapsed)} against ${seconds(deadline)}`;
  if (missedSoFar(check)) {
    if (result === true) {
      check.at_ms = elapsed;
      check.note = late();
    } else if (result === false) check.last_false_ms = elapsed;
    return;
  }
  if (check.status === 'passed') {
    if (result === true) check.held_ms = elapsed;
    else if (result === false) {
      check.status = 'failed';
      check.note = `true at ${seconds(check.at_ms ?? 0)}, no longer true at ${seconds(elapsed)}`;
    }
    return;
  }
  if (check.status !== 'pending') return;
  if (result === 'unavailable') {
    check.status = 'unavailable';
    check.note = 'mock state check not available';
  } else if (result === true) {
    check.at_ms = elapsed;
    if (!isPastDeadline(obs, elapsed)) {
      check.status = 'passed';
      check.held_ms = elapsed;
    } else if ((check.last_false_ms ?? -1) >= deadline) {
      check.status = 'failed';
      check.note = late();
    } else {
      check.status = 'unavailable';
      check.note = `could not be judged: not looked at between ${seconds(check.last_false_ms ?? 0)} and ${seconds(elapsed)}, more than the ${seconds(STATE_POLL_MS)} sampling allowance across its ${seconds(deadline)} deadline`;
    }
  } else {
    check.last_false_ms = elapsed;
    if (isPastDeadline(obs, elapsed)) {
      check.status = 'failed';
      check.note = NOT_TRUE_IN_TIME;
    }
  }
}

/** A passed state check last seen true by a look that began at least GRACE_MS after the last step. */
const heldPastSteps = (check: CheckState, stepsDoneAt: number) =>
  (check.held_ms ?? Number.NEGATIVE_INFINITY) > stepsDoneAt + GRACE_MS;

/**
 * The verdict a state check cannot have when its run ends (`stepsDoneAt` ms in, the last step was done): one
 * still pending was never looked at successfully after its allowance (any such look decides it), and one that
 * passed was not seen still true after the last step, so neither can be judged: the sampling, not the
 * workflows, failed.
 */
export function unjudgedAtEnd(check: CheckState, stepsDoneAt: number): void {
  if (!isStateCheck(check)) return;
  if (check.status === 'pending') {
    check.status = 'unavailable';
    check.note = `could not be judged: not looked at after ${seconds(check.last_false_ms ?? 0)}`;
  } else if (check.status === 'passed' && !heldPastSteps(check, stepsDoneAt)) {
    check.status = 'unavailable';
    check.note = `could not be judged: true at ${seconds(check.at_ms ?? 0)}, no look succeeded after the last step`;
  }
}

/**
 * Whether the run may end `elapsed` ms in, the last step done `stepsDoneAt` ms in (undefined while steps are
 * still to go): every check settled, a check that missed its deadline seen true or past its late window, and
 * every passed state check seen still true by a successful look at least GRACE_MS after the last step, so the
 * last step's own effects are part of the verdict.
 */
export const runSettled = (checks: CheckState[], stepsDoneAt: number | undefined, elapsed: number): boolean =>
  stepsDoneAt !== undefined &&
  checks.every((c) => c.status !== 'pending') &&
  !checks.some((c) => isStateCheck(c) && missedSoFar(c) && elapsed <= lateWindowEnd(c.obs)) &&
  checks.every((c) => !isStateCheck(c) || c.status !== 'passed' || heldPastSteps(c, stepsDoneAt));

export const deadlineMs = (expect: Obs[]): number =>
  Math.max(0, ...expect.map((o) => ('within_ms' in o ? o.within_ms : 0))) + Math.max(GRACE_MS, STATE_POLL_MS);

/** The latest a missed state check is still looked at (see LATE_LOOK_MS). */
export const lateLooksEndMs = (expect: Obs[]): number =>
  Math.max(0, ...expect.filter((o) => o.kind === 'sql' || o.kind === 'mock').map(lateWindowEnd));

/** Whether a look at a state check comes too late to pass it. */
const isPastDeadline = (obs: Obs, elapsed: number) =>
  'within_ms' in obs ? elapsed > obs.within_ms + STATE_POLL_MS : false;
