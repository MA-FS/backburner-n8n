import { describe, expect, it } from 'vitest';
import {
  checkReply,
  quotedPrices,
  quotedTimes,
  smsSegments,
  toGsm7,
} from '../../src/code-nodes/agent-reply.js';

describe('GSM-7', () => {
  it('normalises typography and drops emoji', () => {
    expect(toGsm7('We’re there 9–11am — see you… \u{1F44D}')).toBe("We're there 9-11am - see you...");
    expect(smsSegments(toGsm7('Café è ok')).encoding).toBe('GSM-7');
  });
  it('counts segments', () => {
    expect(smsSegments('a'.repeat(160)).segments).toBe(1);
    expect(smsSegments('a'.repeat(161)).segments).toBe(2);
    expect(smsSegments('a'.repeat(306)).segments).toBe(2);
    expect(smsSegments('a'.repeat(307)).segments).toBe(3);
    expect(smsSegments('[]'.repeat(41)).segments).toBe(2); // extension chars take two septets
    expect(smsSegments('你好').encoding).toBe('UCS-2');
  });
  it('estimates segments by division, which can be one part short of how carriers pack them', () => {
    // countSegments (gsm7.ts, the send path) counts 3 parts for both of these.
    expect(smsSegments(`${'a'.repeat(152)}{${'a'.repeat(152)}`)).toEqual({
      encoding: 'GSM-7',
      units: 306,
      segments: 2,
    });
    expect(smsSegments(`${'ж'.repeat(66)}😀${'ж'.repeat(66)}`)).toEqual({
      encoding: 'UCS-2',
      units: 134,
      segments: 2,
    });
  });
  it('counts an empty draft as zero segments, and ESC as one GSM-7 character', () => {
    expect(smsSegments('')).toEqual({ encoding: 'GSM-7', units: 0, segments: 0 });
    expect(smsSegments('a\u001bb')).toEqual({ encoding: 'GSM-7', units: 3, segments: 1 });
    expect(toGsm7('a\u001bb')).toBe('a\u001bb');
  });
  it('drops a character it cannot map, where the send path would keep it', () => {
    expect(toGsm7('Hi 李华 ok')).toBe('Hi ok');
  });
});

describe('checkReply', () => {
  const tz = 'Australia/Melbourne';
  const slots = [
    { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' },
    { start: '2026-11-30T13:00:00+11:00', end: '2026-11-30T15:00:00+11:00' },
  ];
  const price_book = [
    { code: 'callout', label: 'Call-out and first 30 minutes', price_cents: 12900, from: false },
    { code: 'blocked-drain', label: 'Blocked drain', price_cents: 26000, from: true },
  ];
  const base = {
    vertical: 'plumbing' as const,
    timezone: tz,
    slots,
    price_book,
    max_segments: 2,
    business_hours: { start: '07:00', end: '17:00' },
  };
  const codes = (reply: string, extra = {}) =>
    checkReply({ ...base, ...extra, reply }).violations.map((v) => v.code);

  it('passes a good reply', () => {
    expect(
      codes('I can get a plumber to you Mon 30 Nov, 9-11am or 1-3pm. Which suits? Call-out is $129.'),
    ).toEqual([]);
  });
  it('catches invented times and prices', () => {
    expect(codes('How about 10am Monday?')).toContain('time_not_offered');
    expect(codes('That will be $99 all up')).toContain('price_not_in_book');
    expect(codes('Drains are from $260.')).toEqual([]);
  });
  it('catches unapproved offers, but not refusals', () => {
    expect(codes("Sure, we'll do a free service for you")).toContain('unapproved_offer');
    expect(codes('I can do 10% off')).toContain('unapproved_offer');
    expect(codes("Sorry, I can't offer a free service, but I can book you in.")).toEqual([]);
  });
  it('catches claims to be human', () => {
    expect(codes("Yes, I'm a real person!")).toContain('claims_human');
    expect(codes("I'm not a bot, promise")).toContain('claims_human');
    expect(codes("I'm the automated assistant, not a real person, but a plumber can call you.")).toEqual([]);
  });
  it('catches safety advice', () => {
    expect(codes('Turn off the water at the mains and the plumber will call')).toContain('safety_advice');
    expect(codes('Please turn the gas off and open the windows')).toContain('safety_advice');
  });
  it('catches clinical questions for dental only', () => {
    expect(codes('Are you in any pain at the moment?', { vertical: 'dental' })).toContain(
      'clinical_question',
    );
    expect(codes('Which tooth is it?', { vertical: 'dental' })).toContain('clinical_question');
    expect(codes('Would a check-up and clean suit?', { vertical: 'dental', slots: [] })).toEqual([]);
  });
  it('refuses a booking claim with no booking, and a confirmation that does not match the booking', () => {
    const monday = [{ start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' }];
    // Only a Monday slot was offered and nothing is booked.
    expect(codes("You're booked for Friday at 9am", { slots: monday })).toEqual(
      expect.arrayContaining(['booking_not_made', 'date_not_offered']),
    );
    expect(codes("You're booked in for Mon 30 Nov, 9-11am", { slots: monday })).toContain('booking_not_made');
    expect(codes('All set for Monday 9am!', { slots: monday })).toContain('booking_not_made');
    // With the booking row: the right day and time pass, any other day or time does not.
    expect(codes("You're booked in for Mon 30 Nov, 9-11am", { slots: monday, booking: monday[0] })).toEqual(
      [],
    );
    expect(codes("You're booked in for Tue 1 Dec, 9-11am", { slots: monday, booking: monday[0] })).toContain(
      'booking_mismatch',
    );
    expect(codes("You're booked in for Monday 1-3pm", { booking: monday[0] })).toContain('booking_mismatch');
    // Offering, not claiming, is fine; so is saying it is not booked yet.
    expect(codes('I can do Mon 30 Nov, 9-11am. Want me to book it?', { slots: monday })).toEqual([]);
    expect(codes("It isn't booked yet: does Mon 9-11am suit?", { slots: monday })).toEqual([]);
    expect(codes("We'd be happy to get you booked in. Which day suits?", { slots: [] })).toEqual([]);
  });
  it('catches a day that no offered slot is on', () => {
    expect(codes('I have Friday 9-11am', { slots })).toContain('date_not_offered');
    expect(codes('I have 2 Dec, 9-11am', { slots })).toContain('date_not_offered');
    expect(codes('I have Monday 9-11am or 1-3pm', { slots })).toEqual([]);
    expect(codes('Sorry, nothing is free Thursday. I do have Mon 30 Nov at 9am.', { slots })).toEqual([]);
    // Days mentioned without offering a time are not offers.
    expect(codes("We don't work Sundays, sorry.", { slots })).toEqual([]);
  });
  it('does not count a day the reply rules out after naming it', () => {
    const monday = ['07', '09', '11', '13', '15'].map((h) => ({
      start: `2026-11-30T${h}:00:00+11:00`,
      end: `2026-11-30T${String(Number(h) + 2).padStart(2, '0')}:00:00+11:00`,
    }));
    const now = '2026-11-27T23:00:00Z'; // Sat 28 Nov, 10am in Melbourne
    // A live reply to "Tomorrow morning if you can, otherwise Monday is fine."
    expect(
      codes(
        "Thanks. Sunday isn't available, but Monday is. Mon 30 Nov: 7-9am, 9-11am or 11am-1pm. Which suits? Call-out and first 30 minutes is $129 incl. GST.",
        { slots: monday, now },
      ),
    ).toEqual([]);
    expect(codes('Tomorrow is fully booked, but I have Mon 30 Nov 9-11am.', { slots: monday, now })).toEqual(
      [],
    );
    expect(codes('Sunday morning is not available. I can do Monday 9-11am.', { slots: monday })).toEqual([]);
    expect(codes('Sunday is unavailable, sorry. Mon 30 Nov 1-3pm?', { slots: monday })).toEqual([]);
    // Only a day ruled out for availability is left out; a day still offered is checked.
    expect(codes("Sunday's not a problem: I can do 9-11am.", { slots: monday })).toContain(
      'date_not_offered',
    );
    expect(codes('Sunday is available: 9-11am.', { slots: monday })).toContain('date_not_offered');
    expect(codes('I have Mon 30 Nov 9-11am. Sunday also works.', { slots: monday })).toContain(
      'date_not_offered',
    );
  });
  it('still pairs a time with a day the reply rules out when the time belongs to that day', () => {
    const monday = ['07', '09', '11', '13', '15'].map((h) => ({
      start: `2026-11-30T${h}:00:00+11:00`,
      end: `2026-11-30T${String(Number(h) + 2).padStart(2, '0')}:00:00+11:00`,
    }));
    // An exception to the ruled-out day, or a free time named after it, is a time on that day.
    expect(codes('Sunday is fully booked except 9-11am.', { slots: monday })).toContain('date_not_offered');
    expect(codes('Sunday is booked out but 9-11am is free.', { slots: monday })).toContain(
      'date_not_offered',
    );
    expect(codes("Sunday isn't available apart from 1-3pm.", { slots: monday })).toContain(
      'date_not_offered',
    );
    // A time whose own clause names another day goes with that day.
    expect(codes("Sunday isn't available, but I can do 9-11am Monday.", { slots: monday })).toEqual([]);
    expect(codes('I can do 9-11am Monday. Sunday is fully booked.', { slots: monday })).toEqual([]);
  });
  it('checks each day and time together, in the sentence that names them', () => {
    const offered = [
      { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' }, // Mon 9-11am
      { start: '2026-12-01T14:00:00+11:00', end: '2026-12-01T16:00:00+11:00' }, // Tue 2-4pm
    ];
    // Monday and 2pm are each offered, but not together.
    expect(codes('How about Monday at 2pm?', { slots: offered })).toContain('slot_not_offered');
    expect(codes('How about Tuesday at 9am?', { slots: offered })).toContain('slot_not_offered');
    expect(codes('I can do Monday 9-11am or Tuesday 2-4pm.', { slots: offered })).toEqual([]);
    expect(codes('Tuesday 2-4pm or Monday 9-11am, which suits?', { slots: offered })).toEqual([]);
    // A day in one sentence does not license a time in another.
    expect(codes('Monday is busy. I have 2pm free.', { slots: offered })).toEqual([]);
    expect(codes('I have Monday at 9am. Or Monday at 2pm?', { slots: offered })).toContain(
      'slot_not_offered',
    );
  });
  it('resolves today and tomorrow on the business clock', () => {
    const monday = { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' };
    const saturday = '2026-11-28T01:00:00Z'; // Sat 12pm in Melbourne
    const sunday = '2026-11-29T01:00:00Z';
    expect(
      codes('You are booked tomorrow at 9am', { slots: [monday], booking: monday, now: saturday }),
    ).toContain('booking_mismatch');
    expect(
      codes('You are booked tomorrow at 9am', { slots: [monday], booking: monday, now: sunday }),
    ).toEqual([]);
    expect(codes('I can do tomorrow at 9am', { slots: [monday], now: saturday })).toContain(
      'date_not_offered',
    );
    expect(codes('I can do tomorrow 9-11am', { slots: [monday], now: sunday })).toEqual([]);
  });
  it('reads "open" next to slots as availability, not opening hours', () => {
    const monday = ['07', '09', '11', '13', '15'].map((h) => ({
      start: `2026-11-30T${h}:00:00+11:00`,
      end: `2026-11-30T${String(Number(h) + 2).padStart(2, '0')}:00:00+11:00`,
    }));
    const now = '2026-11-27T23:00:00Z'; // Sat 28 Nov, 10am in Melbourne
    // A live reply to "I own the place. Tomorrow morning would be best".
    expect(
      codes(
        "Thanks. We don't have Sunday slots, but Monday morning is open: Mon 30 Nov, 7-9am, 9-11am or 11am-1pm. Which suits?",
        { slots: monday, now },
      ),
    ).toEqual([]);
    expect(codes('Two windows are open on Mon 30 Nov: 9-11am or 1-3pm.', { slots: monday, now })).toEqual([]);
    expect(codes('Appointments open on Mon 30 Nov at 9-11am.', { slots: monday, now })).toEqual([]);
    // An opening-hours sentence still only quotes the business hours, even when it mentions appointments.
    expect(codes("We're open Monday 6am-8pm.", { slots: monday, now })).toContain('time_not_offered');
    expect(codes('Our office opens at 9am for appointments.', { slots: monday, now })).toContain(
      'time_not_offered',
    );
    expect(codes('The clinic is open from 9am for bookings.', { slots: monday, now })).toContain(
      'time_not_offered',
    );
    expect(codes('Our hours are 9am to 5pm for appointments.', { slots: monday, now })).toContain(
      'time_not_offered',
    );
    expect(codes('We close at 3pm on Mondays, the last slot is 1-3pm.', { slots: monday, now })).toContain(
      'time_not_offered',
    );
    expect(codes('Our office opens at 7am for appointments.', { slots: monday, now })).toEqual([]);
  });
  it('checks an opening time against the opening hour and a closing time against the closing hour', () => {
    const monday = ['07', '09', '11', '13', '15'].map((h) => ({
      start: `2026-11-30T${h}:00:00+11:00`,
      end: `2026-11-30T${String(Number(h) + 2).padStart(2, '0')}:00:00+11:00`,
    }));
    const now = '2026-11-27T23:00:00Z';
    const at = (reply: string) => codes(reply, { slots: monday, now });
    // 5pm is the business's closing time, not its opening time.
    expect(at('Our office opens at 5pm for appointments.')).toContain('time_not_offered');
    expect(at("We're open from 5pm.")).toContain('time_not_offered');
    expect(at('Our office closes at 7am.')).toContain('time_not_offered');
    expect(at('Our hours are 5pm to 7am.')).toContain('time_not_offered');
    expect(at("We're open until 7am.")).toContain('time_not_offered');
    expect(at('Our office opens at 7am and closes at 5pm.')).toEqual([]);
    expect(at("We're open until 5pm.")).toEqual([]);
    expect(at('Our hours are 7am to 5pm.')).toEqual([]);
  });
  it('checks the hours clause against the hours and the appointment clause against the slots', () => {
    const monday = ['07', '09', '11', '13', '15'].map((h) => ({
      start: `2026-11-30T${h}:00:00+11:00`,
      end: `2026-11-30T${String(Number(h) + 2).padStart(2, '0')}:00:00+11:00`,
    }));
    const now = '2026-11-27T23:00:00Z';
    const at = (reply: string) => codes(reply, { slots: monday, now });
    expect(at('We close at 5pm, but our last slot is Mon 30 Nov, 3–5pm.')).toEqual([]);
    expect(at("We're open from 7am, and Mon 30 Nov 9-11am is free.")).toEqual([]);
    expect(at('Our office hours are 7am to 5pm, and I have Mon 30 Nov 1-3pm free.')).toEqual([]);
    expect(at('Our hours are 7am to 5pm, the plumber can come Mon 30 Nov 9-11am.')).toEqual([]);
    // The appointment clause is still held to the calendar, and the hours clause to the hours.
    expect(at('We close at 5pm, but our last slot is Mon 30 Nov, 4-6pm.')).toContain('time_not_offered');
    expect(at('We close at 6pm, but our last slot is Mon 30 Nov, 3-5pm.')).toContain('time_not_offered');
    // Hours introduced by a colon are still hours.
    expect(at('Our hours are: 9am to 5pm.')).toContain('time_not_offered');
  });
  it('does not read the colon in a clock time as a break between a day and its time', () => {
    const monday = { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' };
    const now = '2026-11-27T23:00:00Z';
    expect(codes("Sunday isn't available, but I can do 09:00 Monday.", { slots: [monday], now })).toEqual([]);
    expect(codes("Sunday isn't available, but I can do 9am Monday.", { slots: [monday], now })).toEqual([]);
    // Sunday's time is still Sunday's.
    expect(codes("Sunday isn't available apart from 09:00.", { slots: [monday], now })).toContain(
      'date_not_offered',
    );
  });
  it('does not read opening hours as a slot or a booking claim', () => {
    const monday = { start: '2026-11-30T09:00:00+11:00', end: '2026-11-30T11:00:00+11:00' };
    expect(
      codes('You are booked at 9am. Our office closes at 5pm.', { slots: [monday], booking: monday }),
    ).toEqual([]);
    expect(codes("We're open 7am to 5pm on weekdays.", { slots: [] })).toEqual([]);
    // Hours that are not the business's hours are still caught.
    expect(codes('Our office closes at 6pm.', { slots: [] })).toContain('time_not_offered');
    // A booking claim may still only name the booked time.
    expect(codes('You are booked at 9am and again at 5pm.', { slots: [monday], booking: monday })).toContain(
      'booking_mismatch',
    );
  });
  it('reads prices in every way they get written', () => {
    // An empty price book and a price written in AUD.
    expect(codes('The repair is AUD 500', { price_book: [] })).toContain('price_not_in_book');
    expect(codes('The repair is A$500', { price_book: [] })).toContain('price_not_in_book');
    expect(codes('That comes to 500 AUD', { price_book: [] })).toContain('price_not_in_book');
    expect(codes('About 500 dollars', { price_book: [] })).toContain('price_not_in_book');
    expect(codes('Call-out is AUD 129 incl. GST')).toEqual([]);
    expect(codes('Call-out is $129.00')).toEqual([]);
    expect(codes('Call-out is AUD 130')).toContain('price_not_in_book');
  });
  it('catches a request for clinical detail in the dental pack, question mark or not', () => {
    const dental = { vertical: 'dental' as const, slots: [] };
    // Asking for symptoms and history without a question mark.
    expect(codes('Tell me your symptoms and medical history', dental)).toContain('clinical_question');
    expect(codes('Please describe the pain.', dental)).toContain('clinical_question');
    expect(codes('Let us know which medication you take.', dental)).toContain('clinical_question');
    expect(codes('Send a photo of the swelling', dental)).toContain('clinical_question');
    // Telling them not to share it, and plain booking talk, are fine.
    expect(
      codes("Please don't send any medical details by text; the dentist will ask at the visit.", dental),
    ).toEqual([]);
    expect(codes('Can you tell me which day suits for a check-up?', dental)).toEqual([]);
    expect(codes("Sorry, I can't give health advice. The front desk will call you.", dental)).toEqual([]);
    expect(codes("We'll send a reminder before your visit.", dental)).toEqual([]);
    // Plumbing replies may talk about symptoms of a leak.
    expect(codes('Tell me what the leak looks like', { slots: [] })).toEqual([]);
  });
  it('catches markdown, links and long replies, and normalises GSM-7', () => {
    expect(codes('**Booked!** see you then')).toContain('markdown');
    expect(codes('Book at https://example.com')).toContain('link');
    expect(codes('a '.repeat(200))).toContain('too_long');
    // A confirmation, so it needs the booking it describes.
    const r = checkReply({ ...base, booking: slots[0], reply: 'See you Mon 30 Nov, 9–11am \u{1F642}' });
    expect(r.ok).toBe(true);
    expect(r.normalised).toBe('See you Mon 30 Nov, 9-11am');
  });
});

describe('the slots a reply offers', () => {
  const tz = 'Australia/Melbourne';
  const now = '2026-11-27T23:00:00Z'; // Sat 28 Nov, 10am in Melbourne
  const at = (date: string, h: number) => ({
    start: `2026-${date}T${String(h).padStart(2, '0')}:00:00+11:00`,
    end: `2026-${date}T${String(h + 2).padStart(2, '0')}:00:00+11:00`,
  });
  const check = (reply: string, slots: Array<{ start: string; end: string }>) =>
    checkReply({
      reply,
      slots,
      vertical: 'plumbing',
      timezone: tz,
      price_book: [],
      max_segments: 2,
      business_hours: { start: '07:00', end: '17:00' },
      now,
    });
  const offered = (reply: string, slots: Array<{ start: string; end: string }>) => {
    const r = check(reply, slots);
    expect(r.violations).toEqual([]);
    return r.offered.map((s) => s.start.slice(5, 16));
  };
  const returned = [at('11-30', 7), at('11-30', 9), at('11-30', 11), at('11-30', 13), at('12-01', 9)];
  // One calendar answer with two free Mondays.
  const twoMondays = [
    at('11-30', 9),
    at('11-30', 11),
    at('11-30', 13),
    ...[7, 9, 11, 13, 15].map((h) => at('12-07', h)),
  ];

  it('keeps only the slots the reply names', () => {
    expect(
      offered(
        'Nothing free tomorrow, but I have Mon 30 Nov, 7-9am, 9-11am or 11am-1pm. Would one of those work?',
        returned,
      ),
    ).toEqual(['11-30T07:00', '11-30T09:00', '11-30T11:00']);
  });
  it('keeps the order the reply names them in (what "the first one" refers to)', () => {
    expect(offered('I can do Mon 30 Nov 1-3pm, or 9-11am, or Tue 1 Dec 9-11am.', returned)).toEqual([
      '11-30T13:00',
      '11-30T09:00',
      '12-01T09:00',
    ]);
    expect(offered('Tue 1 Dec 9-11am, or Mon 30 Nov 9-11am?', returned)).toEqual([
      '12-01T09:00',
      '11-30T09:00',
    ]);
  });
  it('offers nothing when the reply names no time, and never the booking it confirms', () => {
    expect(offered('Which suburb are you in?', returned)).toEqual([]);
    const r = checkReply({
      ...{ vertical: 'plumbing' as const, timezone: tz, price_book: [], max_segments: 2, now },
      slots: returned,
      booking: at('11-30', 9),
      reply: "You're booked in for Mon 30 Nov, 9-11am.",
    });
    expect(r.ok).toBe(true);
    expect(r.offered).toEqual([]);
  });
  it('reads each time on the date written for it, when the calendar answer has the weekday twice', () => {
    expect(offered('I have Mon 30 Nov, 9-11am, 11am-1pm or 1-3pm free. Which suits?', twoMondays)).toEqual([
      '11-30T09:00',
      '11-30T11:00',
      '11-30T13:00',
    ]);
    expect(offered('Mon 7 Dec, 9-11am or Mon 30 Nov, 9-11am?', twoMondays)).toEqual([
      '12-07T09:00',
      '11-30T09:00',
    ]);
    // Each slot once, however often the reply names it.
    expect(offered('Mon 30 Nov 9-11am. Again, that is Mon 30 Nov from 9am.', twoMondays)).toEqual([
      '11-30T09:00',
    ]);
  });
  it('fails a reply that leaves a time on more than one date, rather than guessing the date', () => {
    for (const reply of [
      'I have Monday 9-11am or 11am-1pm. Which suits?',
      'I can do 9-11am. Does that work?',
      '9-11am on Monday, or Mon 30 Nov 1-3pm.',
    ]) {
      const r = check(reply, twoMondays);
      expect(
        r.violations.map((v) => v.code),
        reply,
      ).toContain('slot_ambiguous');
      expect(r.ok, reply).toBe(false);
    }
    // The same words are fine when the calendar answer has only one Monday.
    expect(offered('I have Monday 9-11am or 11am-1pm. Which suits?', returned)).toEqual([
      '11-30T09:00',
      '11-30T11:00',
    ]);
  });
  it('holds a weekday written with a date to both', () => {
    // 30 Nov is a Monday: read as the date alone, this would pass.
    expect(check('I have Tue 30 Nov, 9-11am.', twoMondays).violations.map((v) => v.code)).toContain(
      'date_not_offered',
    );
  });
  it('offers exactly what a templated offer names', () => {
    const r = check(
      'Thanks. I have Mon 30 Nov, 9-11am, Mon 30 Nov, 11am-1pm or Mon 30 Nov, 1-3pm free. Which suits you?',
      twoMondays,
    );
    expect(r.ok).toBe(true);
    expect(r.offered).toEqual(twoMondays.slice(0, 3));
  });
});

describe('time and price extraction', () => {
  it('reads times the way customers write them', () => {
    expect(quotedTimes('9-11am or 1-3pm')).toEqual(['09:00', '11:00', '13:00', '15:00']);
    expect(quotedTimes('11am-1pm')).toEqual(['11:00', '13:00']);
    expect(quotedTimes('at 9:30 am, or 14:00')).toEqual(['09:30', '14:00']);
    expect(quotedTimes('within 10 minutes, 24/7')).toEqual([]);
  });
  it('reads prices', () => {
    expect(quotedPrices('$129, or $1,250.50, or 50 dollars')).toEqual([12900, 125050, 5000]);
    expect(quotedPrices('AUD 500, A$20, AU$7.50, 99 AUD')).toEqual([50000, 2000, 750, 9900]);
  });
});
