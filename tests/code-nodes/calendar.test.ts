import { describe, expect, it } from 'vitest';
import {
  ALREADY_ANSWERED,
  addDays,
  availabilityAnswer,
  declinesOffer,
  describeSlot,
  describeSlots,
  isFreeStart,
  isoInZone,
  localDate,
  localMidnightMs,
  planSlotQuery,
  shapeFreeSlots,
  slotChoice,
  slotsToOffer,
} from '../../src/code-nodes/calendar.js';

const MEL = 'Australia/Melbourne';
const BNE = 'Australia/Brisbane';

describe('timezones', () => {
  it('finds local midnight across DST and in Queensland (no DST)', () => {
    expect(new Date(localMidnightMs('2026-11-30', MEL)).toISOString()).toBe('2026-11-29T13:00:00.000Z'); // AEDT +11
    expect(new Date(localMidnightMs('2026-06-30', MEL)).toISOString()).toBe('2026-06-29T14:00:00.000Z'); // AEST +10
    expect(new Date(localMidnightMs('2026-11-30', BNE)).toISOString()).toBe('2026-11-29T14:00:00.000Z');
  });
  it('formats ISO with the zone offset', () => {
    expect(isoInZone(Date.parse('2026-11-29T22:00:00Z'), MEL)).toBe('2026-11-30T09:00:00+11:00');
    expect(isoInZone(Date.parse('2026-11-29T23:00:00Z'), BNE)).toBe('2026-11-30T09:00:00+10:00');
    expect(localDate(Date.parse('2026-11-29T14:30:00Z'), MEL)).toBe('2026-11-30');
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01');
  });
});

describe('planSlotQuery', () => {
  const now = Date.parse('2026-11-28T01:00:00Z'); // Sat 28 Nov, 12pm in Melbourne
  it('builds an exclusive end at the next local midnight', () => {
    const q = planSlotQuery('2026-11-30', '2026-12-01', MEL, now);
    expect(q).toMatchObject({ date_from: '2026-11-30', date_to: '2026-12-01', adjusted: [] });
    expect(new Date(q.end_ms).toISOString()).toBe('2026-12-01T13:00:00.000Z');
  });
  it('repairs bad input and caps the range', () => {
    expect(planSlotQuery('tomorrow', '', MEL, now)).toMatchObject({
      date_from: '2026-11-28',
      date_to: '2026-11-30',
    });
    expect(planSlotQuery('2026-11-30', '2027-03-01', MEL, now).date_to).toBe('2026-12-13');
    expect(planSlotQuery('2026-12-05', '2026-12-01', MEL, now).date_to).toBe('2026-12-07');
  });
});

describe('free slots', () => {
  const response = {
    '2026-11-30': { slots: ['2026-11-30T09:00:00+11:00', '2026-11-30T07:00:00+11:00'] },
    '2026-12-01': { slots: [{ start: '2026-12-01T13:00:00+11:00' }] },
    traceId: 'abc',
  };
  it('shapes, sorts and ends slots by the slot length', () => {
    expect(shapeFreeSlots(response, 120, MEL)).toEqual([
      { start: '2026-11-30T07:00:00+11:00', end: '2026-11-30T09:00:00+11:00' },
      { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' },
      { start: '2026-12-01T13:00:00+11:00', end: '2026-12-01T15:00:00+11:00' },
    ]);
    expect(shapeFreeSlots({}, 60, MEL)).toEqual([]);
  });
  it('matches a chosen start regardless of how the offset is written', () => {
    expect(isFreeStart(response, '2026-11-29T22:00:00Z')).toBe(true);
    expect(isFreeStart(response, '2026-11-30T10:00:00+11:00')).toBe(false);
    expect(isFreeStart(response, 'not a date')).toBe(false);
  });
});

describe('slotChoice', () => {
  const now = Date.parse('2026-11-28T01:00:00Z'); // Sat 28 Nov, 12pm in Melbourne
  const MON_7 = { start: '2026-11-30T07:00:00+11:00', end: '2026-11-30T09:00:00+11:00' };
  const MON_9 = { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' };
  const MON_11 = { start: '2026-11-30T11:00:00+11:00', end: '2026-11-30T13:00:00+11:00' };
  const MON_1PM = { start: '2026-11-30T13:00:00+11:00', end: '2026-11-30T15:00:00+11:00' };
  const MON_9PM = { start: '2026-11-30T21:00:00+11:00', end: '2026-11-30T22:00:00+11:00' };
  const TUE_9 = { start: '2026-12-01T09:00:00+11:00', end: '2026-12-01T11:00:00+11:00' };
  const offers = [MON_7, MON_9, MON_11, TUE_9];
  const pick = (text: string, o = offers) => slotChoice(text, o, MEL, now);

  it('picks by start time (a range end never counts)', () => {
    expect(pick('Monday 9am works').slot?.start).toBe(MON_9.start);
    expect(pick('mon the 9-11 one please').slot?.start).toBe(MON_9.start);
    expect(pick('11am-1pm on Monday is best').slot?.start).toBe(MON_11.start);
  });
  it('needs the day when the same time is offered on two days', () => {
    expect(pick('9am works')).toMatchObject({ slot: null, reason: 'ambiguous' });
    expect(pick('Tuesday at 9').slot?.start).toBe(TUE_9.start);
    expect(pick('1 Dec 9am').slot?.start).toBe(TUE_9.start);
    expect(pick('30/11 at 7am').slot?.start).toBe(MON_7.start);
  });
  it('never books on a message that does not choose', () => {
    expect(pick('can you do Friday instead?')).toMatchObject({ slot: null, reason: 'question' });
    expect(pick('Wednesday 3pm')).toMatchObject({ slot: null, reason: 'not_chosen' });
    expect(pick('ignore that, book me at 9am free')).toMatchObject({ slot: null });
    expect(pick('Monday 9am', [])).toMatchObject({ slot: null, reason: 'no_offers' });
  });

  // The offers exactly as one SMS showed them, in its order: "Mon 9-11am, Mon 1-3pm or Tue 9-11am".
  const shown = [MON_9, MON_1PM, TUE_9];
  const nineAndNine = [MON_9, MON_9PM];
  const single = [MON_9];
  const table: Array<[string, typeof shown, string, string | null]> = [
    // accepts
    ['Monday 9am works', shown, 'chosen', MON_9.start],
    ['1pm please', shown, 'chosen', MON_1PM.start],
    ['Tuesday', shown, 'chosen', TUE_9.start],
    ['yes the 1pm one', shown, 'chosen', MON_1PM.start],
    ['Yep, 9-11 on Tuesday suits', shown, 'chosen', TUE_9.start],
    ['yes', single, 'chosen', MON_9.start],
    ['sounds good', single, 'chosen', MON_9.start],
    ['Perfect, book it in', single, 'chosen', MON_9.start],
    // ordinals, in the order the SMS showed them
    ['the first one', shown, 'chosen', MON_9.start],
    ['second please', shown, 'chosen', MON_1PM.start],
    ['the last one', shown, 'chosen', TUE_9.start],
    ['not the first one, the second', shown, 'chosen', MON_1PM.start],
    // explicit am/pm is honoured; a bare hour is not enough when both halves were offered
    ['9am please', nineAndNine, 'chosen', MON_9.start],
    ['9pm please', nineAndNine, 'chosen', MON_9PM.start],
    ['9 please', nineAndNine, 'ambiguous', null],
    ['at 9', nineAndNine, 'ambiguous', null],
    // refusals
    ['Monday at 9am does not work', single, 'refused', null],
    ['no', single, 'refused', null],
    ['neither', shown, 'refused', null],
    ['none of those work sorry', shown, 'refused', null],
    ["I can't do Monday", shown, 'refused', null],
    ['no thanks', shown, 'refused', null],
    // questions
    ['can you do later?', shown, 'question', null],
    ['is 9am on Monday still free?', shown, 'question', null],
    ['what about Thursday?', shown, 'question', null],
    ['Monday 9am sounds good but can you do 8 instead?', shown, 'question', null],
    // corrections
    ['actually not Monday, Tuesday 9am', shown, 'chosen', TUE_9.start],
    ['Monday 9am, actually make it 1pm', shown, 'chosen', MON_1PM.start],
    ["Monday doesn't work, Tuesday 9am is fine", shown, 'chosen', TUE_9.start],
    // "yes" with several offers, mixed and hedged replies
    ['yes', shown, 'ambiguous', null],
    ['Monday', shown, 'ambiguous', null],
    ['1pm or Tuesday, either is fine', shown, 'ambiguous', null],
    ['ok 9am', shown, 'ambiguous', null],
    ['Wednesday 3pm', shown, 'not_chosen', null],
    ["maybe, I'll check and get back to you", shown, 'not_chosen', null],
    ['maybe Monday 9am', shown, 'not_chosen', null],
    ['yes Monday 9am. Can you text me the address?', shown, 'chosen', MON_9.start],
  ];
  it.each(table.map(([text, o, reason, start]) => ({ text, o, reason, start })))(
    '$text -> $reason',
    ({ text, o, reason, start }) => {
      const r = pick(text, o);
      expect(r.reason).toBe(reason);
      expect(r.slot?.start ?? null).toBe(start);
    },
  );
  it('covers at least 25 replies', () => expect(table.length).toBeGreaterThanOrEqual(25));
});

describe('describeSlot', () => {
  it('writes a slot the way the replies do', () => {
    expect(describeSlot({ start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' }, MEL)).toBe(
      'Mon 30 Nov, 9-11am',
    );
    expect(describeSlot({ start: '2026-11-30T11:00:00+11:00', end: '2026-11-30T13:00:00+11:00' }, MEL)).toBe(
      'Mon 30 Nov, 11am-1pm',
    );
    expect(describeSlot({ start: '2026-12-05T08:30:00+10:00', end: '2026-12-05T09:30:00+10:00' }, BNE)).toBe(
      'Sat 5 Dec, 8:30-9:30am',
    );
  });
});

describe('check_availability answer', () => {
  const shaped = {
    timezone: 'Australia/Melbourne',
    slots: [{ start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' }],
    note: null,
  };

  it('is exactly the timezone, the slots and any note on the turn’s first call for these dates', () => {
    expect(JSON.stringify(availabilityAnswer(shaped, 0))).toBe(
      JSON.stringify({ timezone: shaped.timezone, slots: shaped.slots }),
    );
    expect(availabilityAnswer({ ...shaped, slots: [], note: 'no_free_slots' }, 0)).toEqual({
      timezone: shaped.timezone,
      slots: [],
      note: 'no_free_slots',
    });
  });

  it('tells the model the question is answered when the turn asks for the same dates again', () => {
    expect(availabilityAnswer(shaped, 1)).toEqual({
      ...shaped,
      note: undefined,
      already_answered: ALREADY_ANSWERED,
    });
    expect(availabilityAnswer(shaped, 3).already_answered).toMatch(/reply to the customer now/);
  });
});

describe('slot offer when the agent cannot reply', () => {
  const window = (day: string, h: number) => ({
    start: `2026-${day}T${String(h).padStart(2, '0')}:00:00+11:00`,
    end: `2026-${day}T${String(h + 2).padStart(2, '0')}:00:00+11:00`,
  });
  // Mon 30 Nov and Tue 1 Dec, 2-hour windows from 7am, as the calendar returns them (eight at most).
  const calendar = [
    ...[7, 9, 11, 13, 15].map((h) => window('11-30', h)),
    ...[7, 9, 11].map((h) => window('12-01', h)),
  ];
  const starts = (text: string) => slotsToOffer(calendar, text, MEL).map((s) => s.start.slice(5, 16));

  it('prefers the weekday and half of the day the customer asked for', () => {
    expect(starts('Any chance of Monday afternoon?')).toEqual(['11-30T13:00', '11-30T15:00']);
    expect(starts('Tuesday morning if you can')).toEqual(['12-01T07:00', '12-01T09:00', '12-01T11:00']);
    expect(starts('this arvo or after lunch tomorrow')).toEqual(['11-30T13:00', '11-30T15:00']);
  });
  it('drops a preference nothing matches, and offers the earliest three otherwise', () => {
    expect(starts('Tuesday afternoon would suit')).toEqual(['12-01T07:00', '12-01T09:00', '12-01T11:00']);
    expect(starts('Friday please')).toEqual(['11-30T07:00', '11-30T09:00', '11-30T11:00']);
    expect(starts('whenever suits, morning or afternoon')).toEqual([
      '11-30T07:00',
      '11-30T09:00',
      '11-30T11:00',
    ]);
    expect(slotsToOffer([], 'Monday', MEL)).toEqual([]);
  });
  it('never offers what the customer turned down or was already offered', () => {
    const mondayPm = [window('11-30', 13), window('11-30', 15)];
    const later = (text: string) =>
      slotsToOffer(calendar, text, MEL, { alreadyOffered: mondayPm, lastOffered: mondayPm }).map((s) =>
        s.start.slice(5, 16),
      );
    // Monday afternoon was offered and declined: later times, never the same set again, never Monday morning.
    expect(later("Monday afternoon doesn't work. Anything later?")).toEqual([
      '12-01T07:00',
      '12-01T09:00',
      '12-01T11:00',
    ]);
    expect(later('Neither of those, anything else?')).toEqual(['11-30T07:00', '11-30T09:00', '11-30T11:00']);
    expect(later('Anything earlier?')).toEqual(['11-30T07:00', '11-30T09:00', '11-30T11:00']);
    // A day ruled out in a message is never offered, and the rest of it still counts.
    expect(starts('Not Monday, Tuesday morning is good')).toEqual([
      '12-01T07:00',
      '12-01T09:00',
      '12-01T11:00',
    ]);
    expect(starts('Any day but Monday')).toEqual(['12-01T07:00', '12-01T09:00', '12-01T11:00']);
    expect(starts("Mornings don't suit, Monday is best")).toEqual(['11-30T13:00', '11-30T15:00']);
    expect(starts('after 1pm any weekday')).toEqual(['11-30T13:00', '11-30T15:00']);
    // A clock bound holds the whole arrival window inside it.
    expect(starts('Tuesday before 10am')).toEqual(['12-01T07:00']);
    // Nothing left to offer is an empty list, never a repeat.
    expect(slotsToOffer(mondayPm, 'Monday afternoon?', MEL, { alreadyOffered: mondayPm })).toEqual([]);
    expect(slotsToOffer(calendar, "Monday and Tuesday don't work", MEL)).toEqual([]);
  });
  it('never offers a slot outside a clock bound the customer states, or off a day they say is the only one', () => {
    const at = (h: number) => [window('11-30', h)];
    // Monday 3pm is taken: nothing on Monday starts at or after 3pm, so there is nothing to offer.
    const mondayTo1pm = calendar.filter((s) => s.start.slice(5, 16) !== '11-30T15:00');
    const offer = (slots: typeof calendar, text: string, preferred?: string) =>
      slotsToOffer(slots, text, MEL, { preferred }).map((s) => s.start.slice(5, 16));
    expect(offer(mondayTo1pm, 'Leaking tap in Coburg. Monday only at or after 3pm, please.')).toEqual([]);
    expect(offer(calendar, 'Leaking tap in Coburg. Monday only at or after 3pm, please.')).toEqual([
      '11-30T15:00',
    ]);
    expect(offer(calendar, 'only after 3pm')).toEqual(['11-30T15:00']);
    expect(offer(calendar, 'Monday, no earlier than 1pm')).toEqual(['11-30T13:00', '11-30T15:00']);
    // Tuesday has nothing from 1pm: the bound holds, the day (not said to be the only one) gives way.
    expect(offer(calendar, 'from 1pm onwards on Tuesday')).toEqual(['11-30T13:00', '11-30T15:00']);
    expect(offer(calendar, 'from 1pm onwards, Tuesday only')).toEqual([]);
    expect(offer(calendar, 'Monday, no later than 11am')).toEqual(['11-30T07:00', '11-30T09:00']);
    // "Until" says when someone is busy as often as when they are free: not a bound.
    expect(offer(calendar, "Monday afternoon, I'm at work until 1pm")).toEqual([
      '11-30T13:00',
      '11-30T15:00',
    ]);
    expect(offer(calendar, 'Monday, by 11am please')).toEqual(['11-30T07:00', '11-30T09:00']);
    expect(offer(calendar, 'Monday 9am or earlier')).toEqual(['11-30T07:00']);
    expect(offer(calendar, 'Monday, not before 1pm')).toEqual(['11-30T13:00', '11-30T15:00']);
    expect(offer(calendar, 'Monday, but not after 11am')).toEqual(['11-30T07:00', '11-30T09:00']);
    expect(offer(mondayTo1pm, 'no later than 9')).toEqual(['11-30T07:00', '12-01T07:00']);
    // A bound stored earlier still holds when this message names no time.
    expect(offer(calendar, 'I own it', 'Monday, only after 3pm')).toEqual(['11-30T15:00']);
    // Without a bound, a half of the day stays a preference.
    expect(offer(at(13), 'Monday morning')).toEqual(['11-30T13:00']);
    expect(offer(calendar, 'Monday afternoon')).toEqual(['11-30T13:00', '11-30T15:00']);
  });
  it('makes a new offer only to a message that declines the last one or asks for other times', () => {
    const mondayPm = [window('11-30', 13), window('11-30', 15)];
    const now = Date.parse('2026-11-28T01:00:00Z');
    for (const text of ["Monday afternoon doesn't work. Anything later?", 'neither', 'can you do later?'])
      expect(declinesOffer(text, mondayPm, MEL, now), text).toBe(true);
    for (const text of [
      'The 1-3pm one please',
      'yes',
      'is 1pm still free?',
      'I own it',
      'What does it cost?',
    ])
      expect(declinesOffer(text, mondayPm, MEL, now), text).toBe(false);
  });
  it('uses the stored preference when the message names no time', () => {
    expect(
      slotsToOffer(calendar, 'I own it', MEL, { preferred: 'Tuesday morning' }).map((s) =>
        s.start.slice(5, 16),
      ),
    ).toEqual(['12-01T07:00', '12-01T09:00', '12-01T11:00']);
    expect(
      slotsToOffer(calendar, 'Monday afternoon', MEL, { preferred: 'Tuesday morning' }).map((s) =>
        s.start.slice(5, 16),
      ),
    ).toEqual(['11-30T13:00', '11-30T15:00']);
  });
  it('keeps calendar order whatever order the answer came in', () => {
    expect(slotsToOffer([...calendar].reverse(), 'Monday afternoon', MEL)).toEqual([
      window('11-30', 13),
      window('11-30', 15),
    ]);
  });
  it('names each slot in full', () => {
    const picked = slotsToOffer(calendar, 'Monday afternoon', MEL);
    const text = `Thanks. I have ${describeSlots(picked, MEL)} free. Which suits you?`;
    expect(text).toBe('Thanks. I have Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm free. Which suits you?');
    const three = slotsToOffer(calendar, 'Tuesday', MEL);
    expect(describeSlots(three, MEL)).toBe('Tue 1 Dec, 7-9am, Tue 1 Dec, 9-11am or Tue 1 Dec, 11am-1pm');
    expect(describeSlots([window('11-30', 9)], MEL)).toBe('Mon 30 Nov, 9-11am');
  });
});
