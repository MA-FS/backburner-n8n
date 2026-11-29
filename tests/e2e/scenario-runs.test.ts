// How a cold run is judged (tests/e2e/scenario-runs.ts), on hand-made run cards: a missed deadline alone is
// tolerated, a refused step, a duplicate, a forbidden effect, a state that stopped holding, an unavailable
// check or a missing outcome is not.
import { describe, expect, it } from 'vitest';
import { LATE_LOOK_MS } from '../../src/console/scenarios/observations.js';
import {
  coldProblems,
  FIRST_RUN_ALLOWANCE_MS,
  missedDeadlineOnly,
  type Outcome,
  type ScenarioRun,
  scenario,
  warmProblems,
} from './scenario-runs.js';
import type { CheckRow, RunCard } from './visitor.js';

const S1 = 's1-missed-call-booking';
const s1 = scenario(S1);
const bookingIndex = s1.expect.findIndex((o) => o.kind === 'event' && o.type === 'booking.created');
const absentIndex = s1.expect.findIndex((o) => o.kind === 'absent');
const sqlIndex = s1.expect.findIndex((o) => o.kind === 'sql');

function card(overrides: Partial<Record<number, Partial<CheckRow>>> = {}): RunCard {
  return {
    scenario_id: S1,
    status: 'failed',
    started_at: '2026-12-01T00:00:00.000Z',
    duration_ms: 60_000,
    error: null,
    steps: s1.steps.map((_, index) => ({ index, label: `step ${index}`, status: 'sent', http: 200 })),
    checks: s1.expect.map((o, index) => ({
      index,
      kind: o.kind,
      label: `check ${index}`,
      status: 'passed',
      ...overrides[index],
    })),
  };
}
const run = (c: RunCard): ScenarioRun => ({ id: S1, tenant: 'v-test', card: c });
/** Every outcome holds, each event on time (the time its expected occurrence was stored). */
const allOk: Outcome[] = s1.expect.map((o, index) => ({
  index,
  kind: o.kind,
  ok: true,
  detail: '',
  ...(o.kind === 'event' ? { at_ms: o.within_ms - 1000 } : {}),
}));
const at = (outcomes: Outcome[], index: number, at_ms: number) =>
  outcomes.map((o) => (o.index === index ? { ...o, at_ms } : o));
const within = (i: number) => {
  const o = s1.expect[i];
  if (!o || !('within_ms' in o)) throw new Error(`check ${i} has no deadline`);
  return o.within_ms;
};
const obs = (i: number) => s1.expect[i] as (typeof s1.expect)[number];

describe('missedDeadlineOnly', () => {
  it('accepts late and not-yet notes', () => {
    for (const note of ['late: 8.8 s against 8 s', 'late: 9.1 s', 'not seen in time', 'not true in time'])
      expect(
        missedDeadlineOnly({ index: 0, kind: 'event', label: '', status: 'failed', note }, obs(0)),
        note,
      ).toBe(true);
  });

  it('reads "seen n×" as late only below the expected count', () => {
    const c = (note: string): CheckRow => ({
      index: bookingIndex,
      kind: 'event',
      label: '',
      status: 'failed',
      note,
    });
    expect(missedDeadlineOnly(c('seen 0×'), obs(bookingIndex))).toBe(true);
    expect(missedDeadlineOnly(c('seen 2×'), obs(bookingIndex))).toBe(false);
  });

  it('rejects forbidden effects, states that stopped holding, errors and unavailable checks', () => {
    const c = (status: CheckRow['status'], note?: string): CheckRow => ({
      index: 0,
      kind: 'sql',
      label: '',
      status,
      note,
    });
    expect(missedDeadlineOnly(c('failed', 'it happened'), obs(absentIndex))).toBe(false);
    expect(missedDeadlineOnly(c('failed', 'true at 3 s, no longer true at 9 s'), obs(sqlIndex))).toBe(false);
    expect(
      missedDeadlineOnly(c('failed', 'canceling statement due to statement timeout'), obs(sqlIndex)),
    ).toBe(false);
    expect(missedDeadlineOnly(c('unavailable', 'mock state check not available'), obs(sqlIndex))).toBe(false);
    expect(missedDeadlineOnly(c('passed'), obs(sqlIndex))).toBe(false);
  });
});

describe('coldProblems', () => {
  it('passes a run whose only failures are deadlines within the first-run allowance', () => {
    const late = card({
      0: { status: 'failed', note: 'late: 11.0 s against 10 s' },
      [bookingIndex]: { status: 'failed', note: 'seen 0×' },
      [sqlIndex]: { status: 'failed', note: 'late: true at 59.0 s against 55 s', at_ms: 59_000 },
    });
    const outcomes = at(at(allOk, 0, 11_000), bookingIndex, within(bookingIndex) + FIRST_RUN_ALLOWANCE_MS);
    expect(coldProblems(run(late), outcomes)).toEqual([]);
  });

  it('fails an event later than the first-run allowance, whenever the run settled', () => {
    const late = card({ [bookingIndex]: { status: 'failed', note: 'seen 0×' } });
    const atMs = within(bookingIndex) + FIRST_RUN_ALLOWANCE_MS + 1000;
    expect(coldProblems(run(late), at(allOk, bookingIndex, atMs))).toEqual([
      `${S1}: check ${bookingIndex} at ${atMs / 1000} s against ${within(bookingIndex) / 1000} s: later than the first-run allowance of ${FIRST_RUN_ALLOWANCE_MS / 1000} s`,
    ]);
  });

  it('fails a state check seen true later than the first-run allowance, or never while the run lasted', () => {
    const lateAt = within(sqlIndex) + 3000 + FIRST_RUN_ALLOWANCE_MS + 1000;
    const late = card({
      [sqlIndex]: {
        status: 'failed',
        note: `late: true at ${lateAt / 1000} s against 55 s`,
        at_ms: lateAt,
        last_false_ms: lateAt - 1000,
      },
    });
    expect(coldProblems(run(late), allOk)).toEqual([
      `${S1}: check ${sqlIndex} at ${lateAt / 1000} s against ${within(sqlIndex) / 1000} s: later than the first-run allowance of ${FIRST_RUN_ALLOWANCE_MS / 1000} s`,
    ]);
    const never = card({ [sqlIndex]: { status: 'failed', note: 'not true in time' } });
    expect(coldProblems(run(never), allOk)).toEqual([
      `${S1}: check ${sqlIndex} not true while the run lasted`,
    ]);
  });

  it('reports a state check whose looks straddle the first-run ceiling as a sampling problem', () => {
    const ceiling = within(sqlIndex) + 3000 + FIRST_RUN_ALLOWANCE_MS;
    const gap = card({
      [sqlIndex]: {
        status: 'failed',
        note: 'late: true at 67 s against 55 s',
        at_ms: ceiling + 2000,
        last_false_ms: ceiling - 2000,
      },
    });
    expect(coldProblems(run(gap), allOk)).toEqual([
      `${S1}: check ${sqlIndex} could not be judged against the first-run allowance: not looked at between ${(ceiling - 2000) / 1000} s and ${(ceiling + 2000) / 1000} s`,
    ]);
  });

  it('is judged on looks the runner keeps taking through the whole first-run ceiling', () => {
    expect(FIRST_RUN_ALLOWANCE_MS).toBeLessThanOrEqual(LATE_LOOK_MS);
  });

  it('fails a duplicate the card saw, even when the final count looks right', () => {
    const dup = card({ [bookingIndex]: { status: 'failed', note: 'seen 2×' } });
    expect(coldProblems(run(dup), allOk)).toEqual([
      `${S1}: check ${bookingIndex} failed: check ${bookingIndex} (seen 2×)`,
    ]);
  });

  it('fails a forbidden effect and a refused step', () => {
    const c = card({ [absentIndex]: { status: 'failed', note: 'it happened' } });
    c.steps[1] = { index: 1, label: 'step 1', status: 'failed', http: 500, error: 'HTTP 500' };
    expect(coldProblems(run(c), allOk)).toEqual([
      `${S1}: step 2 failed 500 HTTP 500`,
      `${S1}: check ${absentIndex} failed: check ${absentIndex} (it happened)`,
    ]);
  });

  it('fails a late check whose outcome never arrived', () => {
    const late = card({ [bookingIndex]: { status: 'failed', note: 'seen 0×' } });
    const missing = allOk.map((o) =>
      o.index === bookingIndex ? { ...o, ok: false, detail: 'booking.created seen 0×, want exactly 1×' } : o,
    );
    expect(coldProblems(run(late), missing)).toEqual([
      `${S1}: outcome ${bookingIndex}: booking.created seen 0×, want exactly 1×`,
    ]);
  });
});

describe('warmProblems', () => {
  const passed = (c: RunCard): RunCard => ({ ...c, status: 'passed' });

  it('passes a run with every step sent and every check passed', () => {
    expect(warmProblems(run(passed(card())))).toEqual([]);
  });

  it('fails a step the stack refused even when every check passed', () => {
    const c = passed(card());
    c.steps[1] = { index: 1, label: 'step 1', status: 'failed', http: 500, error: 'HTTP 500' };
    expect(warmProblems(run(c))).toEqual([`${S1}: step 2 failed 500 HTTP 500`]);
  });

  it('fails a late check and a run the card did not pass', () => {
    const c = card({ [sqlIndex]: { status: 'failed', note: 'late: true at 25.0 s against 8 s' } });
    expect(warmProblems(run(c))).toEqual([
      `${S1}: run failed`,
      `${S1}: check ${sqlIndex} failed: check ${sqlIndex} (late: true at 25.0 s against 8 s)`,
    ]);
  });
});
