import { describe, expect, it } from 'vitest';
import {
  checkHandoff,
  escalationIn,
  handoffRefusal,
  inServiceArea,
  mergeFields,
  parseEnvelope,
  placeIn,
  planFallback,
  qualifiedToBook,
  slotsFromToolResults,
  stageAfterTurn,
  type ToolStep,
  type TurnFacts,
} from '../../src/code-nodes/agent-turn.js';

describe('parseEnvelope and fields', () => {
  it('accepts the JSON envelope, with or without fences', () => {
    const r = parseEnvelope(
      '```json\n{"reply": "Hi there", "fields": {"suburb": "Brunswick", "urgency": "This week", "owner_or_tenant": "renter"}}\n```',
    );
    expect(r).toEqual({ ok: true, reply: 'Hi there', fields: { suburb: 'Brunswick', urgency: 'this_week' } });
  });
  it('rejects anything else', () => {
    expect(parseEnvelope('Sure, I can help!').ok).toBe(false);
    expect(parseEnvelope('{"reply": ""}').ok).toBe(false);
    expect(parseEnvelope('{"reply": "x", ').ok).toBe(false);
  });
  it('merges fields and works out the service area from config', () => {
    const area = { suburbs: ['Brunswick', 'Coburg'], postcodes: ['3056'] };
    expect(mergeFields({ job_type: 'hws leak' }, { suburb: 'Brunswick' }, area)).toEqual({
      job_type: 'hws leak',
      suburb: 'Brunswick',
      in_service_area: true,
    });
    expect(inServiceArea('Coburg North', area)).toBe(false);
    expect(inServiceArea('coburg', area)).toBe(true);
    expect(inServiceArea('Coburg VIC 3058', area)).toBe(true);
    expect(inServiceArea('Bendigo', area)).toBe(false);
  });
});

describe('tool results and stages', () => {
  it('collects slots from calendar tools', () => {
    const slots = slotsFromToolResults([
      {
        tool: 'check_availability',
        output: '[{"timezone":"Australia/Melbourne","slots":[{"start":"a","end":"b"}]}]',
      },
      { tool: 'book_slot', output: { booked: true, slot_start: 'c', slot_end: 'd' } },
      { tool: 'book_slot', output: { booked: false, slot_start: 'e' } },
    ]);
    expect(slots).toEqual([
      { start: 'a', end: 'b' },
      { start: 'c', end: 'd' },
    ]);
  });
  it('derives the stage from what the tools did', () => {
    expect(
      stageAfterTurn('qualifying', [{ tool: 'book_slot', input: {}, output: '{"booked":true}' }], true),
    ).toBe('booked');
    expect(stageAfterTurn('qualifying', [{ tool: 'handoff', input: {}, output: '{}' }], false)).toBe(
      'handoff',
    );
    expect(
      stageAfterTurn('qualifying', [{ tool: 'check_availability', input: {}, output: '{}' }], true),
    ).toBe('offering_slots');
    expect(stageAfterTurn('new', [], false)).toBe('qualifying');
    // A hand-off in the turn that booked keeps the conversation with the person.
    const bookThenHandoff = [
      { tool: 'book_slot', input: {}, output: '{"booked":true}' },
      { tool: 'handoff', input: {}, output: '[{"handed_off":true}]' },
    ];
    expect(stageAfterTurn('offering_slots', bookThenHandoff, true)).toBe('handoff');
    expect(
      stageAfterTurn(
        'offering_slots',
        [bookThenHandoff[0] as ToolStep, { tool: 'handoff', input: {}, output: '{"handed_off":false}' }],
        true,
      ),
    ).toBe('booked');
  });
});

describe('checkHandoff', () => {
  it('accepts a real summary and rejects stubs', () => {
    expect(
      checkHandoff('out_of_area', 'Leaking shower in Frankston, outside our area. Please call back.').ok,
    ).toBe(true);
    expect(checkHandoff('other', 'placeholder')).toEqual({ ok: false, problem: 'summary_too_short' });
    expect(checkHandoff('other', 'placeholder summary for the team, will update')).toMatchObject({
      ok: false,
    });
    expect(checkHandoff('', 'Customer asked for a person, no details yet.')).toMatchObject({ ok: false });
  });
  it('refuses a routine hand-off in the turn that booked the job, but not one a person is needed for', () => {
    const summary = 'Booked Mon 30 Nov 1-3pm, Fitzroy North, owner, toilet running after every flush.';
    expect(checkHandoff('other', summary)).toEqual({ ok: true, problem: null });
    expect(checkHandoff('other', summary, true)).toEqual({ ok: false, problem: 'already_booked' });
    expect(checkHandoff('book_by_phone', summary, true)).toMatchObject({
      ok: false,
      problem: 'already_booked',
    });
    for (const reason of ['asked_for_person', 'complaint', 'possible_emergency', 'out_of_area'])
      expect(checkHandoff(reason, 'Booked Monday, but now asking to speak with someone.', true).ok).toBe(
        true,
      );
    // Any other reason after the booking must say what a person is needed for, as the packs ask.
    for (const summary of [
      'Booked Mon 30 Nov 1-3pm; the customer wants to change it to Tuesday, please call to rearrange.',
      'Booked a check-up for Tue 1 Dec 10am. They have a clinical question about sensitivity for the dentist.',
      'Booked Mon 30 Nov 9-11am, but this is a commercial strata job at an apartment block.',
      'Booked Monday 9-11am. Customer would like a quote for a full bathroom renovation as well.',
    ])
      expect(checkHandoff('other', summary, true), summary).toEqual({ ok: true, problem: null });
    expect(checkHandoff('other', 'placeholder', true).problem).toBe('summary_too_short');
    expect(handoffRefusal('already_booked')).toContain('tell the customer the booking');
    expect(handoffRefusal('summary_too_short')).toContain('real sentences');
    expect(handoffRefusal('already_handed_off')).toContain('already with the team');
  });
});

describe('the fallback when the agent gives no usable reply', () => {
  const area = { suburbs: ['Coburg', 'Fitzroy North'], postcodes: ['3058'] };
  const known = mergeFields(
    {},
    { job_type: 'running toilet', suburb: 'Coburg', preferred_time: 'Monday' },
    area,
  );
  const slot = { start: '2026-11-30T13:00:00+11:00', end: '2026-11-30T15:00:00+11:00' };
  const facts = (over: Partial<TurnFacts> = {}): TurnFacts => ({
    vertical: 'plumbing',
    fields: known,
    serviceArea: area,
    customerText: 'I own it',
    stage: 'qualifying',
    escalation: null,
    bookedThisTurn: null,
    earlierBooking: false,
    answersOffer: false,
    answer: { slots: [slot] },
    ...over,
  });

  it('qualifies a booking by the rules the packs give the agent', () => {
    expect(qualifiedToBook('plumbing', known, 'I own it')).toEqual({ ok: true, missing: [] });
    expect(
      qualifiedToBook('plumbing', mergeFields({}, { suburb: 'Werribee', job_type: 'tap' }, area), 'Monday?'),
    ).toEqual({ ok: false, missing: ['service_area'] });
    expect(qualifiedToBook('plumbing', {}, 'What is a good recipe for lamingtons?').missing).toEqual([
      'job_type',
      'service_area',
      'preferred_time',
    ]);
    // When suits may come from this message rather than a stored field.
    const noTime = mergeFields({}, { job_type: 'tap', suburb: 'Coburg' }, area);
    expect(qualifiedToBook('plumbing', noTime, 'ok').missing).toEqual(['preferred_time']);
    for (const text of ['monday arvo?', 'earliest you can do', 'tomorrow', 'next week', 'after 1pm'])
      expect(qualifiedToBook('plumbing', noTime, text).ok, text).toBe(true);
    // A first text can show all of it before any field is stored; a suburb stored as not served stays so.
    expect(
      qualifiedToBook('plumbing', {}, "Toilet cistern keeps filling. I'm in Fitzroy North, earliest?", area),
    ).toEqual({ ok: true, missing: [] });
    expect(
      qualifiedToBook('plumbing', {}, 'Running toilet in Werribee. I own it, Monday afternoon?', area)
        .missing,
    ).toEqual(['service_area']);
    expect(qualifiedToBook('plumbing', {}, 'Leaking tap in Coburg North, Monday?', area).missing).toEqual([
      'service_area',
    ]);
    expect(
      qualifiedToBook('plumbing', {}, 'Lamington recipe? I am in Coburg, free Monday', area).missing,
    ).toEqual(['job_type']);
    expect(
      qualifiedToBook(
        'plumbing',
        { suburb: 'Werribee', in_service_area: false },
        'Leaking tap in Coburg, Monday',
        area,
      ).missing,
    ).toEqual(['service_area']);
    expect(placeIn('Postcode 3058 please', area)).toBe('served');
  });
  it('reads a served suburb named only to rule it out, or a place outside the area, as elsewhere', () => {
    const correction = 'The leaking tap is in Werribee, not Coburg. Monday arvo?';
    expect(placeIn(correction, area)).toBe('elsewhere');
    expect(qualifiedToBook('plumbing', {}, correction, area).missing).toEqual(['service_area']);
    // The customer's correction overrules the served suburb an earlier turn stored.
    const stored = mergeFields({}, { job_type: 'tap', suburb: 'Coburg', preferred_time: 'Monday' }, area);
    expect(qualifiedToBook('plumbing', stored, correction, area).missing).toEqual(['service_area']);
    expect(qualifiedToBook('plumbing', stored, 'Actually the tap is in Werribee', area).ok).toBe(false);
    expect(qualifiedToBook('plumbing', stored, "It's not in Coburg", area).ok).toBe(false);
    expect(qualifiedToBook('plumbing', stored, 'Postcode is 3030', area).ok).toBe(false);
    for (const text of ['not coburg, werribee', "It isn't Coburg", 'Job is at Coburg North'])
      expect(placeIn(text, area), text).toBe('elsewhere');
    // Served places, and words that are not places, still read as before.
    for (const text of [
      "I'm in Coburg, not Brunswick",
      'Leaking tap in Coburg',
      'in coburg 3058',
      'toilet wont flush, coburg, own it',
    ])
      expect(placeIn(text, area), text).toBe('served');
    for (const text of ['Free in March, at The weekend', 'Home in the morning', 'I own it'])
      expect(placeIn(text, area), text).toBeNull();
    expect(qualifiedToBook('plumbing', stored, 'I own it, see you Monday', area).ok).toBe(true);
    // Dental never turns anyone away for their suburb.
    expect(qualifiedToBook('dental', { job_type: 'check-up and clean' }, 'Tuesday morning').ok).toBe(true);
  });
  it('offers slots only for a qualified booking in progress with free slots from this turn', () => {
    expect(planFallback(facts())).toEqual({ action: 'offer_slots', slots: [slot] });
    expect(
      planFallback(facts({ fields: mergeFields({}, { ...known, suburb: 'Werribee' }, area) })),
    ).toMatchObject({
      action: 'handoff',
      why: 'not_qualified: service_area',
    });
    expect(
      planFallback(facts({ fields: {}, customerText: 'What is a good recipe for lamingtons?' })),
    ).toMatchObject({
      action: 'handoff',
    });
    expect(planFallback(facts({ earlierBooking: true }))).toMatchObject({
      action: 'handoff',
      why: 'already_booked',
    });
    expect(planFallback(facts({ answer: null }))).toMatchObject({
      action: 'handoff',
      why: 'no_calendar_answer',
    });
    expect(planFallback(facts({ answer: { slots: [] } }))).toMatchObject({
      action: 'handoff',
      why: 'no_free_slots',
    });
    expect(planFallback(facts({ fields: { ...known, urgency: 'emergency' } }))).toMatchObject({
      action: 'handoff',
      reason: 'possible_emergency',
    });
  });
  it('hands off when the model asked for a person, and does not hand off twice', () => {
    expect(escalationIn(['other', 'possible_emergency'])).toBe('possible_emergency');
    expect(escalationIn(['other', 'book_by_phone', ''])).toBeNull();
    expect(planFallback(facts({ escalation: 'complaint' }))).toEqual({
      action: 'handoff',
      reason: 'complaint',
      why: 'escalation_requested',
    });
    expect(planFallback(facts({ stage: 'handoff' }))).toEqual({ action: 'handed_off' });
    // The customer's own words, when the model did not act on them.
    for (const [text, reason] of [
      ['Can I just talk to a real person please', 'asked_for_person'],
      ['Monday is fine but can someone call me first?', 'asked_for_person'],
      ['Honestly not happy with how long this is taking', 'complaint'],
    ])
      expect(planFallback(facts({ customerText: text as string })), text).toMatchObject({
        action: 'handoff',
        reason,
      });
    expect(planFallback(facts({ customerText: 'Monday afternoon, and I own it' }))).toMatchObject({
      action: 'offer_slots',
    });
  });
  it('confirms a booking this turn made', () => {
    expect(planFallback(facts({ bookedThisTurn: slot }))).toEqual({
      action: 'confirm_booking',
      booking: slot,
    });
    // A booking with a request for a person still goes to a person.
    expect(planFallback(facts({ bookedThisTurn: slot, escalation: 'asked_for_person' }))).toMatchObject({
      action: 'handoff',
      reason: 'asked_for_person',
    });
  });
});
