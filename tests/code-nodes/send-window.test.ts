import { describe, expect, it } from 'vitest';
import { checkSendWindow, recipientTimezone, zonedTimeToUtc } from '../../src/code-nodes/send-window.js';

const reactivation = { days: ['tue', 'wed', 'thu'] as const, start: '09:00', end: '17:00' };
const window = { ...reactivation, days: [...reactivation.days] };

describe('recipientTimezone', () => {
  it('prefers the stored timezone, then the state, else unknown', () => {
    expect(recipientTimezone({ timezone: 'Australia/Perth', state: 'VIC' })).toBe('Australia/Perth');
    expect(recipientTimezone({ state: 'QLD' })).toBe('Australia/Brisbane');
    expect(recipientTimezone({})).toBeNull();
  });
});

describe('zonedTimeToUtc', () => {
  it('converts wall-clock times on both sides of a daylight-saving change', () => {
    // Melbourne: AEST (+10) until 2026-10-04 02:00, then AEDT (+11).
    expect(zonedTimeToUtc(2026, 10, 3, 9 * 60, 'Australia/Melbourne').toISOString()).toBe(
      '2026-10-02T23:00:00.000Z',
    );
    expect(zonedTimeToUtc(2026, 10, 5, 9 * 60, 'Australia/Melbourne').toISOString()).toBe(
      '2026-10-04T22:00:00.000Z',
    );
    // Brisbane never changes.
    expect(zonedTimeToUtc(2026, 12, 1, 9 * 60, 'Australia/Brisbane').toISOString()).toBe(
      '2026-11-30T23:00:00.000Z',
    );
  });
});

describe('checkSendWindow', () => {
  it('is open inside the window, start inclusive and end exclusive', () => {
    // Tue 1 Dec 2026, 09:00 in Melbourne (AEDT, +11) = 22:00Z Monday.
    expect(checkSendWindow('2026-11-30T22:00:00Z', 'Australia/Melbourne', window).open).toBe(true);
    expect(checkSendWindow('2026-11-30T21:59:00Z', 'Australia/Melbourne', window).open).toBe(false);
    // 17:00 local = 06:00Z: closed.
    expect(checkSendWindow('2026-12-01T06:00:00Z', 'Australia/Melbourne', window).open).toBe(false);
    expect(checkSendWindow('2026-12-01T05:59:00Z', 'Australia/Melbourne', window).open).toBe(true);
  });

  it('applies the recipient timezone: 9am in Melbourne is 8am in Brisbane in summer', () => {
    const at = '2026-11-30T22:00:00Z';
    expect(checkSendWindow(at, 'Australia/Melbourne', window).open).toBe(true);
    const brisbane = checkSendWindow(at, 'Australia/Brisbane', window);
    expect(brisbane.open).toBe(false);
    expect(brisbane.local_time).toBe('tue 08:00 Australia/Brisbane');
    expect(brisbane.next_open_at).toBe('2026-11-30T23:00:00.000Z');
  });

  it('finds the next open day when today is not a send day or the window has closed', () => {
    // Friday 4 Dec 2026, 10:00 Melbourne -> next is Tuesday 8 Dec 09:00 (22:00Z Monday).
    const friday = checkSendWindow('2026-12-03T23:00:00Z', 'Australia/Melbourne', window);
    expect(friday).toMatchObject({ open: false, next_open_at: '2026-12-07T22:00:00.000Z' });
    // Thursday 18:00 -> next Tuesday.
    const late = checkSendWindow('2026-12-03T07:00:00Z', 'Australia/Melbourne', window);
    expect(late.next_open_at).toBe('2026-12-07T22:00:00.000Z');
    // Tuesday 07:00 -> same day 09:00.
    const early = checkSendWindow('2026-11-30T20:00:00Z', 'Australia/Melbourne', window);
    expect(early.next_open_at).toBe('2026-11-30T22:00:00.000Z');
  });

  it('handles the next opening across a daylight-saving change', () => {
    // Fri 2 Oct 2026 12:00 AEST -> Tue 6 Oct 09:00 AEDT = 22:00Z Mon 5 Oct.
    const r = checkSendWindow('2026-10-02T02:00:00Z', 'Australia/Melbourne', window);
    expect(r.next_open_at).toBe('2026-10-05T22:00:00.000Z');
  });
});
