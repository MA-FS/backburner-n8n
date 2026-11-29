import { describe, expect, it } from 'vitest';
import type { ConsoleEvent } from '../../contracts/events.js';
import {
  applyStateResult,
  evaluateEventChecks,
  eventMatches,
  initialChecks,
  LATE_LOOK_MS,
  runSettled,
  STATE_POLL_MS,
  stateChecksToEvaluate,
  unjudgedAtEnd,
} from '../../src/console/scenarios/observations.js';

const start = Date.parse('2026-12-01T00:00:00Z');
let id = 0;
const ev = (type: string, atMs: number, payload: Record<string, unknown> = {}): ConsoleEvent => ({
  event_id: ++id,
  tenant_id: 'v-t-1',
  client_id: 'stringybark-plumbing',
  type,
  summary: type,
  workflow_id: null,
  execution_id: null,
  node: null,
  conversation_id: null,
  contact_id: null,
  payload,
  created_at: new Date(start + atMs).toISOString(),
});

describe('observations', () => {
  it('matches `where` against the payload, then the event columns', () => {
    const e = ev('sms.sent', 0, { purpose: 'emergency', to: '+61491570157' });
    expect(eventMatches(e, 'sms.sent', { purpose: 'emergency' })).toBe(true);
    expect(eventMatches(e, 'sms.sent', { purpose: 'marketing' })).toBe(false);
    expect(eventMatches(e, 'sms.sent', { client_id: 'stringybark-plumbing' })).toBe(true);
  });

  it('passes an event check as soon as it is seen and fails it after the deadline', () => {
    const checks = initialChecks([
      { kind: 'event', type: 'guard.emergency', within_ms: 8000 },
      { kind: 'event', type: 'crm.task_created', within_ms: 5000 },
    ]);
    evaluateEventChecks(checks, [ev('guard.emergency', 1200)], start, 2000, false);
    expect(checks[0]).toMatchObject({ status: 'passed', at_ms: 1200 });
    expect(checks[1]?.status).toBe('pending');
    evaluateEventChecks(checks, [], start, 9000, false);
    expect(checks[1]?.status).toBe('failed');
  });

  it('fails an event that arrives after its deadline, on the event timestamp', () => {
    const checks = initialChecks([{ kind: 'event', type: 'sms.sent', within_ms: 1000 }]);
    evaluateEventChecks(checks, [ev('sms.sent', 9000)], start, 9500, false);
    expect(checks[0]).toMatchObject({ status: 'failed', at_ms: 9000 });
    expect(checks[0]?.note).toContain('late');
    const counted = initialChecks([{ kind: 'event', type: 'booking.created', count: 1, within_ms: 1000 }]);
    evaluateEventChecks(counted, [ev('booking.created', 3000)], start, 5000, false);
    expect(counted[0]?.status).toBe('failed');
    const onTime = initialChecks([{ kind: 'event', type: 'sms.sent', within_ms: 10000 }]);
    evaluateEventChecks(onTime, [ev('sms.sent', 9000)], start, 9500, false);
    expect(onTime[0]).toMatchObject({ status: 'passed', at_ms: 9000 });
  });

  it('enforces exact counts (dedupe: one booking, not two)', () => {
    const checks = initialChecks([{ kind: 'event', type: 'booking.created', count: 1, within_ms: 1000 }]);
    evaluateEventChecks(checks, [ev('booking.created', 100), ev('booking.created', 200)], start, 500, false);
    expect(checks[0]).toMatchObject({ status: 'failed', note: 'seen 2×' });
  });

  it('fails an `absent` check the moment it happens, and passes it only when the run is done', () => {
    const a = initialChecks([{ kind: 'absent', type: 'llm.call' }]);
    evaluateEventChecks(a, [], start, 1000, false);
    expect(a[0]?.status).toBe('pending');
    evaluateEventChecks(a, [], start, 60000, true);
    expect(a[0]?.status).toBe('passed');
    const b = initialChecks([{ kind: 'absent', type: 'llm.call' }]);
    evaluateEventChecks(b, [ev('llm.call', 300)], start, 1000, false);
    expect(b[0]?.status).toBe('failed');
  });

  it('keeps evaluating a passed SQL or mock check and fails it if it stops being true', () => {
    const checks = initialChecks([
      { kind: 'sql', query: 'SELECT count(*) = 1 AS ok FROM bookings', within_ms: 55000 },
      { kind: 'mock', vendor: 'ghl', expect: { object: 'appointment', count: 1 }, within_ms: 55000 },
    ]);
    const [booking, appointment] = checks as [(typeof checks)[0], (typeof checks)[0]];
    applyStateResult(booking, true, 20000);
    applyStateResult(appointment, true, 20000);
    expect(booking).toMatchObject({ status: 'passed', at_ms: 20000 });
    // Still evaluated after passing: a replayed webhook could still double-book.
    expect(stateChecksToEvaluate(checks, 20000)).toHaveLength(2);
    applyStateResult(booking, true, 30000);
    expect(booking).toMatchObject({ status: 'passed', at_ms: 20000, held_ms: 30000 });
    applyStateResult(booking, false, 48000);
    expect(booking).toMatchObject({ status: 'failed', at_ms: 20000 });
    expect(booking.note).toBe('true at 20 s, no longer true at 48 s');
    expect(stateChecksToEvaluate(checks, 48000)).toEqual([appointment]);
  });

  it('fails a state check that never became true only after its deadline', () => {
    const [c] = initialChecks([{ kind: 'sql', query: 'SELECT false AS ok', within_ms: 8000 }]);
    if (!c) throw new Error('no check');
    applyStateResult(c, false, 5000);
    expect(c.status).toBe('pending');
    applyStateResult(c, false, 12000);
    expect(c).toMatchObject({ status: 'failed', note: 'not true in time' });
    const [m] = initialChecks([{ kind: 'mock', vendor: 'ghl', expect: { object: 'x' }, within_ms: 8000 }]);
    if (!m) throw new Error('no check');
    applyStateResult(m, 'unavailable', 100);
    expect(m.status).toBe('unavailable');
  });

  it('fails a state check first seen true after its deadline and polling allowance, as late', () => {
    const [c] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!c) throw new Error('no check');
    applyStateResult(c, false, 9000); // a look after the deadline still saw it false
    applyStateResult(c, true, 25_000);
    expect(c).toMatchObject({ status: 'failed', at_ms: 25_000, note: 'late: true at 25 s against 8 s' });
    const [inTime] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!inTime) throw new Error('no check');
    applyStateResult(inTime, true, 8000 + STATE_POLL_MS);
    expect(inTime).toMatchObject({ status: 'passed', at_ms: 8000 + STATE_POLL_MS });
  });

  it('keeps looking at a state check that missed its deadline and records how late it became true', () => {
    const [c] = initialChecks([{ kind: 'mock', vendor: 'ghl', expect: { object: 'x' }, within_ms: 8000 }]);
    if (!c) throw new Error('no check');
    applyStateResult(c, false, 11_500);
    expect(c).toMatchObject({ status: 'failed', note: 'not true in time' });
    expect(stateChecksToEvaluate([c], 11_500)).toEqual([c]);
    applyStateResult(c, true, 14_200);
    expect(c).toMatchObject({ status: 'failed', at_ms: 14_200, note: 'late: true at 14.2 s against 8 s' });
    expect(stateChecksToEvaluate([c], 14_200)).toEqual([]);
  });

  it('looks at a missed state check through its late window, and the run waits for it', () => {
    // A 12 s mock deadline, false on every look until 17 s: the card must still say when it came true.
    const checks = initialChecks([
      { kind: 'mock', vendor: 'ghl', expect: { object: 'x' }, within_ms: 12_000 },
    ]);
    const [c] = checks;
    if (!c) throw new Error('no check');
    for (let t = 1000; t < 17_000; t += 1000) applyStateResult(c, false, t);
    expect(c).toMatchObject({ status: 'failed', note: 'not true in time' });
    expect(runSettled(checks, 10_000, 16_000)).toBe(false);
    expect(stateChecksToEvaluate(checks, 16_000)).toEqual([c]);
    applyStateResult(c, true, 17_000);
    expect(c).toMatchObject({ at_ms: 17_000, note: 'late: true at 17 s against 12 s' });
    expect(runSettled(checks, 10_000, 17_000)).toBe(true);
    // Never true: looked at until the window closes, then the run may end.
    const [never] = initialChecks([{ kind: 'sql', query: 'SELECT false AS ok', within_ms: 12_000 }]);
    if (!never) throw new Error('no check');
    applyStateResult(never, false, 16_000);
    const end = 12_000 + STATE_POLL_MS + LATE_LOOK_MS;
    expect(stateChecksToEvaluate([never], end)).toEqual([never]);
    expect(stateChecksToEvaluate([never], end + 1)).toEqual([]);
    expect(runSettled([never], 10_000, end + 1)).toBe(true);
  });

  it('judges a state check on when its looks began, and not at all across a gap wider than the allowance', () => {
    // The last look of the allowance passes it.
    const [edge] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!edge) throw new Error('no check');
    applyStateResult(edge, false, 8000 + STATE_POLL_MS - 1000);
    applyStateResult(edge, true, 8000 + STATE_POLL_MS);
    expect(edge).toMatchObject({ status: 'passed', at_ms: 8000 + STATE_POLL_MS });
    // False at 7.5 s, then no look until 12 s: it may have come true by 8 s, so the sampler failed, not the
    // workflows.
    const [gap] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!gap) throw new Error('no check');
    applyStateResult(gap, false, 7500);
    applyStateResult(gap, true, 12_000);
    expect(gap).toMatchObject({ status: 'unavailable', at_ms: 12_000 });
    expect(gap.note).toBe(
      'could not be judged: not looked at between 7.5 s and 12 s, more than the 3 s sampling allowance across its 8 s deadline',
    );
    // A false look after the deadline makes the same late look a real miss.
    const [late] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!late) throw new Error('no check');
    applyStateResult(late, false, 8500);
    applyStateResult(late, true, 12_000);
    expect(late).toMatchObject({ status: 'failed', note: 'late: true at 12 s against 8 s' });
  });

  it('cannot judge a state check never looked at after its allowance', () => {
    const [c] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!c) throw new Error('no check');
    applyStateResult(c, false, 2000);
    unjudgedAtEnd(c, 0);
    expect(c).toMatchObject({ status: 'unavailable', note: 'could not be judged: not looked at after 2 s' });
    // Passed, but never seen still true after the last step (done at 1 s).
    const [held] = initialChecks([{ kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 }]);
    if (!held) throw new Error('no check');
    applyStateResult(held, true, 1000);
    unjudgedAtEnd(held, 1000);
    expect(held).toMatchObject({
      status: 'unavailable',
      note: 'could not be judged: true at 1 s, no look succeeded after the last step',
    });
  });

  it('ends a run only after a passed state check was looked at again past the last step', () => {
    const checks = initialChecks([
      { kind: 'event', type: 'sms.sent', within_ms: 8000 },
      { kind: 'sql', query: 'SELECT true AS ok', within_ms: 8000 },
    ]);
    evaluateEventChecks(checks, [ev('sms.sent', 500)], start, 1000, false);
    applyStateResult(checks[1] as (typeof checks)[0], true, 1000);
    expect(runSettled(checks, undefined, 1000)).toBe(false); // steps still to send
    // The last step was done at 1 s: its effects may not be visible to a look before 4 s.
    expect(runSettled(checks, 1000, 1500)).toBe(false);
    expect(runSettled(checks, 1000, 4500)).toBe(false); // a tick came, but its look failed
    applyStateResult(checks[1] as (typeof checks)[0], true, 4500);
    expect(runSettled(checks, 1000, 4500)).toBe(true);
    const eventsOnly = initialChecks([{ kind: 'event', type: 'sms.sent', within_ms: 8000 }]);
    evaluateEventChecks(eventsOnly, [ev('sms.sent', 500)], start, 1000, false);
    expect(runSettled(eventsOnly, 0, 1000)).toBe(true);
  });

  it('labels checks in plain English', () => {
    const [c] = initialChecks([
      { kind: 'event', type: 'sms.sent', where: { purpose: 'conversational' }, within_ms: 10000 },
    ]);
    expect(c?.label).toBe('SMS sent');
    expect(c?.detail).toContain('purpose: conversational');
  });
});
