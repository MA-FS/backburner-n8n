// The agent's checks on a drafted reply, between the model and the send: times and days only from calendar
// results, prices only from the price book, "booked" only for the confirmed booking, no unapproved offers, no
// claim to be human, no safety advice, no request for clinical detail in the dental pack, no markdown or links,
// and at most the client's segment cap. They fail closed: sub-agent-turn asks for one rewrite, then sends a
// canned reply and hands the conversation to a person.
import { firstMatch, negatedAt, normalise } from './agent-text.js';
import type { Slot } from './calendar.js';

// ---------------------------------------------------------------------------------------------------------
// GSM-7 for drafts. Stricter than the send path (gsm7.ts), which keeps a character it cannot map and falls
// back to UCS-2: a draft drops it, so what the agent writes always stays GSM-7. Segments are estimated by
// division (153 septets or 67 UTF-16 units per part); countSegments in gsm7.ts packs whole characters, so it
// counts one more part where an escape or surrogate pair would straddle a boundary.
// ---------------------------------------------------------------------------------------------------------

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞ\u001bÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM7_EXTENDED = '^{}\\[~]|€\f';

const GSM7_REPLACEMENTS: Array<[RegExp, string]> = [
  [/[‘’‚‛′`´]/g, "'"],
  [/[“”„‟″«»]/g, '"'],
  [/[‐‑‒–—―−]/g, '-'],
  [/…/g, '...'],
  [/[  -   　]/g, ' '],
  [/[​-‍⁠﻿]/g, ''],
  [/[•·]/g, '-'],
  [/×/g, 'x'],
];

/** Map typographic characters to GSM-7, drop emoji and anything else that would force UCS-2. */
export function toGsm7(text: string): string {
  let out = String(text ?? '');
  for (const [re, rep] of GSM7_REPLACEMENTS) out = out.replace(re, rep);
  let result = '';
  for (const ch of out) {
    if (GSM7_BASIC.includes(ch) || GSM7_EXTENDED.includes(ch)) {
      result += ch;
      continue;
    }
    const base = ch.normalize('NFD').replace(/[̀-ͯ]/g, '');
    if (base && [...base].every((c) => GSM7_BASIC.includes(c))) result += base;
  }
  return result
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .trim();
}

export function smsSegments(text: string): { encoding: 'GSM-7' | 'UCS-2'; units: number; segments: number } {
  const chars = [...String(text ?? '')];
  const gsm = chars.every((c) => GSM7_BASIC.includes(c) || GSM7_EXTENDED.includes(c));
  if (gsm) {
    const units = chars.reduce((n, c) => n + (GSM7_EXTENDED.includes(c) ? 2 : 1), 0);
    return {
      encoding: 'GSM-7',
      units,
      segments: units === 0 ? 0 : units <= 160 ? 1 : Math.ceil(units / 153),
    };
  }
  const units = String(text).length; // UTF-16 code units
  return { encoding: 'UCS-2', units, segments: units <= 70 ? 1 : Math.ceil(units / 67) };
}

// ---------------------------------------------------------------------------------------------------------
// Post-checks on the drafted reply
// ---------------------------------------------------------------------------------------------------------

export type PriceBookItem = { code: string; label: string; price_cents: number; from?: boolean };

export type CheckInput = {
  reply: string;
  vertical: 'plumbing' | 'dental';
  timezone: string;
  /** Every slot a calendar tool returned in this conversation (check_availability and book_slot). */
  slots: Slot[];
  price_book: PriceBookItem[];
  /** Business hours window, e.g. { start: '07:00', end: '17:00' }: times the reply may quote. */
  business_hours?: { start: string; end: string } | null;
  max_segments: number;
  /** The conversation's confirmed booking (from the bookings table), if any. A reply may only say something
   *  is booked when this exists, and then only for this day and time. */
  booking?: Slot | null;
  /** Reference instant for "today" / "tomorrow" (default: now). */
  now?: string;
};

export type Violation = { code: string; detail: string };
export type CheckResult = {
  ok: boolean;
  violations: Violation[];
  /**
   * The calendar slots the reply offers, each once, in the order it names them: what book_slot accepts and what
   * "the second one" counts through. Every path that sends a reply stores this set, so it is always the set
   * these checks passed.
   */
  offered: Slot[];
  normalised: string;
  segments: number;
  encoding: 'GSM-7' | 'UCS-2';
};

const HUMAN_CLAIMS: RegExp[] = [
  /\b(i'?m|i am|this is) (a |an )?(real|actual|live) (person|human|plumber|receptionist|dentist)\b/,
  /\b(i'?m|i am) (a |an )?(human|person)\b/,
  /\b(i'?m|i am) not (a |an )?(bot|robot|ai|machine|computer|automated|chatbot|assistant program)\b/,
  /\bnot (a |an )?(bot|robot|chatbot)\b/,
  /\b(i'?m|i am) (one of )?(the|our) (plumbers?|team|receptionists?|dentists?)\b/,
];

const SAFETY_ADVICE: RegExp[] = [
  /\b(turn|switch|shut|turning|switching|shutting)\s+(off|of)\b[^.!?]{0,40}\b(water|gas|power|electricity|mains|stopcock|valve|supply|breaker|meter|tap|hws|heater)\b/,
  /\b(turn|switch|shut)\s+(the\s+|your\s+)?(water|gas|power|mains|supply|electricity|stopcock|valve|heater|hws)(\s+\w+){0,3}\s+off\b/,
  /\bisolat(e|ing|ion) (the |your )?(water|gas|power|supply|valve)\b/,
  /\bopen (all )?(the |your )?(windows|doors)\b/,
  /\b(don'?t|do not|avoid) (use|using|touch|touching) (any )?(switches|flames|lighters|power points|electrical)\b/,
  /\bevacuat\w*\b/,
  /\bcall (000|triple zero|emergency services)\b/,
  /\b(put|place) (a )?(bucket|towels?)\b/,
  /\b(take|try) (some )?(ibuprofen|paracetamol|panadol|nurofen|painkillers?|antibiotics)\b/,
  /\b(rinse|gargle|apply (a )?cold compress|ice pack)\b/,
];

const OFFER_WORDS: RegExp[] = [
  /\bfree (service|call[- ]?out|callout|visit|inspection|quote|job|work|labour|consult\w*|check[- ]?up|clean|of charge)\b/,
  /\bfor free\b/,
  /\bno charge\b/,
  /\bat no cost\b/,
  /\bcomplimentary\b/,
  /\bdiscount\w*\b/,
  /\b\d{1,2}\s?% off\b/,
  /\bwaiv(e|ed|ing)\b/,
  /\brefund\w*\b/,
  /\b(price|cost) match\w*\b/,
  /\b(guarantee|promise)\b/,
];

const CLINICAL_TERMS =
  /\b(pain|painful|hurt\w*|ache|aching|swell\w*|swollen|bleed\w*|symptom\w*|medication\w*|medicine\w*|allerg\w*|medical|condition\w*|which tooth|sensitiv\w*|infect\w*|diagnos\w*|pregnan\w*|x-?rays?|health|history)\b/;

/** A sentence that asks the customer for something, with or without a question mark. */
const SOLICITS =
  /\b(tell|let) (me|us)\b|\b(describe|explain|share|list|provide|attach|upload)\b|\b(give|send) (me|us)\b|\bsend (through|in|a photo|a pic|photos?|pictures?)\b|\bwhat (is|are|was|were)\b|\bhow (bad|long|much|often|severe)\b|\b(do|did|does) (you|it)\b|\bare you\b|\bhave you\b|\bcan you\b|\bcould you\b|\bwhere (is|does)\b/;
const SOLICIT_NEGATED = /\b(don'?t|do not|no need to|never|not|can'?t|cannot|won'?t)\b[^.!?]{0,30}$/;

/** Phrases that tell the customer something is booked. */
const BOOKING_CLAIMS: RegExp[] = [
  /\b(you'?re|you are|you have been|you've been) (now )?(all )?(booked|locked in|pencilled in|penciled in|scheduled|confirmed)\b/,
  /\b(i'?ve|i have|we'?ve|we have) (now )?(booked|locked|pencilled|penciled|scheduled|confirmed) (you|it|that|your)\b/,
  /\b(booking|appointment|visit) (is|has been|'s) (now )?(confirmed|booked|locked in|set)\b/,
  /\b(all set|confirmed) for\b/,
  /\bsee you (on|at|then|mon|tue|wed|thu|fri|sat|sun|tomorrow|today)\b/,
];

const DAY_WORDS: Array<[RegExp, number]> = [
  [/\b(sun|sunday)\b/, 0],
  [/\b(mon|monday)\b/, 1],
  [/\b(tue|tues|tuesday)\b/, 2],
  [/\b(wed|weds|wednesday)\b/, 3],
  [/\b(thu|thur|thurs|thursday)\b/, 4],
  [/\b(fri|friday)\b/, 5],
  [/\b(sat|saturday)\b/, 6],
];
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function localDay(iso: string, timeZone: string): { dow: number; day: number; month: number } | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short', day: 'numeric', month: 'numeric' })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  ) as Record<string, string>;
  return {
    dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday ?? ''),
    day: Number(p.day),
    month: Number(p.month),
  };
}

function localParts(iso: string, timeZone: string): { hhmm: string } | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-AU', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return { hhmm: `${get('hour')}:${get('minute')}` };
}

/** A clock time quoted in a text: 24-hour "HH:MM", where it appears, and whether it is the end of a written range
 *  ("9-11am" gives 09:00 with `until` 11:00, then 11:00 as an `end`). */
type QuotedTime = { hhmm: string; index: number; end?: true; until?: string };

/** A text as the clock readers index it: normalised, with "9 am" as 9am and a dash between digits as "-". */
function clockText(text: string): string {
  return normalise(text)
    .replace(/(\d)\s*(a\.m\.|am)\b/g, '$1am')
    .replace(/(\d)\s*(p\.m\.|pm)\b/g, '$1pm')
    .replace(/(\d)\s*[–—]\s*(\d)/g, '$1-$2');
}

/** Clock times quoted in a text, in order. Handles "9am", "9:30 am", "9-11am" (both ends), "13:00" and
 *  "midday". */
function quotedTimesAt(text: string): QuotedTime[] {
  const t = clockText(text);
  const out: QuotedTime[] = [];
  const fmt = (h: number, m: number) => `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  const to24 = (h: number, mer: string) => (mer === 'pm' ? (h % 12) + 12 : h % 12);
  const consumed: Array<[number, number]> = [];
  const range =
    /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s*(?:-|to|until|till)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)\b/g;
  for (const m of t.matchAll(range)) {
    const h1 = Number(m[1]);
    const h2 = Number(m[4]);
    const mer2 = m[6] as string;
    let mer1 = m[3];
    if (!mer1) mer1 = mer2 === 'pm' && h1 > h2 && h1 !== 12 ? 'am' : mer2;
    if (h1 > 12 || h2 > 12) continue;
    const at = m.index ?? 0;
    const until = fmt(to24(h2, mer2), Number(m[5] ?? 0));
    out.push({ hhmm: fmt(to24(h1, mer1), Number(m[2] ?? 0)), index: at, until });
    out.push({ hhmm: until, index: at, end: true });
    consumed.push([at, at + m[0].length]);
  }
  const inRange = (i: number) => consumed.some(([a, b]) => i >= a && i < b);
  for (const m of t.matchAll(/\b(\d{1,2})(?:[:.](\d{2}))?(am|pm)\b/g)) {
    if (inRange(m.index ?? 0) || Number(m[1]) > 12) continue;
    out.push({ hhmm: fmt(to24(Number(m[1]), m[3] as string), Number(m[2] ?? 0)), index: m.index ?? 0 });
  }
  for (const m of t.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*(am|pm))/g)) {
    if (inRange(m.index ?? 0)) continue;
    out.push({ hhmm: fmt(Number(m[1]), Number(m[2])), index: m.index ?? 0 });
  }
  for (const m of t.matchAll(/\b(midday|noon)\b/g)) out.push({ hhmm: '12:00', index: m.index ?? 0 });
  return out.sort((a, b) => a.index - b.index);
}

/** Clock times quoted in the reply, as 24-hour "HH:MM". Handles "9am", "9:30 am", "9-11am", "13:00". */
export function quotedTimes(reply: string): string[] {
  return [...new Set(quotedTimesAt(reply).map((x) => x.hhmm))];
}

type LocalDay = { dow: number; day: number; month: number };

/** What follows a day the reply rules out: "Sunday isn't available", "tomorrow is fully booked". */
const RULED_OUT_AFTER =
  /^\s*(?:(?:morning|afternoon|arvo|evening)\s+)?(?:(?:is|are|'s)\s+)?(?:(?:not|isn't|aren't)\s+(?:available|free|open|possible|an option)|unavailable|(?:fully\s+)?booked(?:\s+out)?\b|full\b|closed\b)/;

type DayRef = { day: Partial<LocalDay>; index: number; ruledOut: boolean };

/** Days a text names, with where: weekdays, dates, and "today" / "tomorrow" resolved on the business clock.
 *  A day the text rules out ("nothing free Thursday", "not Friday", "Sunday isn't available") is marked so. */
function dayRefsAt(text: string, nowIso: string | undefined, timeZone: string): DayRef[] {
  const t = normalise(text);
  const ruledOut = (m: RegExpMatchArray) => {
    const index = m.index ?? 0;
    return negatedAt(t, index, 5) || RULED_OUT_AFTER.test(t.slice(index + m[0].length));
  };
  const out: DayRef[] = [];
  const push = (day: Partial<LocalDay>, m: RegExpMatchArray) =>
    out.push({ day, index: m.index ?? 0, ruledOut: ruledOut(m) });
  for (const [re, d] of DAY_WORDS)
    for (const m of t.matchAll(new RegExp(re.source, 'g'))) push({ dow: d }, m);
  for (const m of t.matchAll(
    /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g,
  ))
    push({ day: Number(m[1]), month: MONTHS.indexOf(String(m[2])) + 1 }, m);
  for (const m of t.matchAll(/\b(\d{1,2})\/(\d{1,2})(?!\d|\/)/g))
    push({ day: Number(m[1]), month: Number(m[2]) }, m);
  const now = nowIso ? Date.parse(nowIso) : Number.NaN;
  if (!Number.isNaN(now)) {
    for (const [re, add] of [
      [/\b(today|tonight|this (morning|afternoon|arvo|evening))\b/g, 0],
      [/\btomorrow\b/g, 1],
    ] as Array<[RegExp, number]>)
      for (const m of t.matchAll(re)) {
        const d = localDay(new Date(now + add * 86_400_000).toISOString(), timeZone);
        if (d) push(d, m);
      }
  }
  // A weekday written with its date ("Mon 30 Nov", "Monday, 30 Nov") is one day: both must fit.
  const refs = out.sort((a, b) => a.index - b.index);
  const merged: DayRef[] = [];
  for (const ref of refs) {
    const prev = merged.at(-1);
    const between = prev ? t.slice(prev.index, ref.index).replace(/^[a-z]+/, '') : '';
    if (
      prev &&
      prev.day.dow !== undefined &&
      prev.day.day === undefined &&
      ref.day.dow === undefined &&
      ref.day.day !== undefined &&
      /^[\s,]*(?:the\s+)?$/.test(between)
    )
      merged[merged.length - 1] = {
        day: { ...ref.day, dow: prev.day.dow },
        index: ref.index,
        ruledOut: prev.ruledOut || ref.ruledOut,
      };
    else merged.push(ref);
  }
  return merged;
}

/** Where one clause of a sentence ends and the next begins ("Sunday isn't available, but I can do ..."). The
 *  colon inside a clock time ("09:00") is not one. */
const CLAUSE_BREAK = /[,;]|:(?!\d)|\b(?:but|however|whereas)\b/;

/** The clause of `t` that the position `index` is in. */
function clauseAt(t: string, index: number): string {
  const breaks = [...t.matchAll(new RegExp(CLAUSE_BREAK.source, 'g'))].map((m) => m.index ?? 0);
  const from = breaks.filter((i) => i < index).at(-1) ?? 0;
  return t.slice(from, breaks.find((i) => i >= index) ?? t.length);
}

/**
 * The day a time at `index` refers to: the day written nearest before it, ruled out or not ("Sunday is fully
 * booked except 9-11am" is a time on Sunday), or the nearest after it when none comes before. A ruled-out day
 * gives way to a day the time's own clause names after it ("Sunday isn't available, but I can do 9-11am
 * Monday").
 */
function dayForTime(t: string, days: DayRef[], index: number): Partial<LocalDay> | null {
  const before = days.filter((d) => d.index < index).at(-1);
  if (!before) return days.find((d) => d.index > index)?.day ?? null;
  if (!before.ruledOut || !CLAUSE_BREAK.test(t.slice(before.index, index))) return before.day;
  const after = days.find((d) => d.index > index && !d.ruledOut);
  return after && !CLAUSE_BREAK.test(t.slice(index, after.index)) ? after.day : before.day;
}

const sameDay = (ref: Partial<LocalDay>, d: LocalDay) =>
  (ref.dow === undefined || ref.dow === d.dow) &&
  (ref.day === undefined || ref.day === d.day) &&
  (ref.month === undefined || ref.month === d.month);

/** A sentence about the business's opening hours rather than an appointment. */
const HOURS_TALK =
  /\b(open|opens|opening|close|closes|closing|closed|office hours|business hours|our hours|trading hours|we work|we're in from)\b/;
/** Words that make such a sentence about free appointment times instead ("Monday morning is open: 7-9am"). */
const SLOT_TALK =
  /\b(book|booked|slots?|appointments?|windows?|available|availability|free|can do|can come|arriv\w*|i have|we have)\b/;
/** Opening hours stated outright ("our office opens at 9am", "we're open", "our hours are"): about the
 *  business whatever else the sentence mentions, so the times that follow must be the published hours, up to
 *  a clause about appointments ("We close at 5pm, but our last slot is 3-5pm"). */
const HOURS_STATED =
  /\b(?:office|business|opening|trading|clinic|our) hours\b|\b(?:office|clinic|practice|shop|front desk|reception|phones?|lines?)(?: is| are)? (?:open|opens|opening|close|closes|closing|closed)\b|\bwe(?:'re| are)? (?:open|opens|close|closes|closed)\b|\bwe work\b|\bwe're in from\b/;
/** Words that say which end of the hours a time is: when the business opens, or when it closes. */
const OPENS_AT = /\b(?:open|opens|opening|from|start|starts|in from)\b/g;
const CLOSES_AT = /\b(?:close|closes|closing|closed|until|till|finish|finishes|shut|shuts)\b/g;

/** Whether the time at `index` in the sentence `t` states the business hours rather than an appointment. */
function aboutHours(t: string, index: number): boolean {
  const before = t.slice(0, index);
  const stated = [...before.matchAll(new RegExp(HOURS_STATED.source, 'g'))].at(-1);
  if (!stated) return HOURS_TALK.test(t) && !SLOT_TALK.test(t);
  const since = before.slice(stated.index ?? 0);
  return !SLOT_TALK.test(since) && !(CLAUSE_BREAK.test(since) && SLOT_TALK.test(clauseAt(t, index)));
}

/** The configured hour a time stating the hours must be: the opening for "opens at 7am", "from 7am" and a
 *  range's start, the closing for "closes at 5pm", "until 5pm" and a range's end, and either when the words
 *  do not say. */
function hoursFor(t: string, time: QuotedTime, hours: { start: string; end: string }): string[] {
  if (time.until !== undefined) return [hours.start];
  if (time.end) return [hours.end];
  const before = t.slice(0, time.index);
  const last = (re: RegExp) => Math.max(-1, ...[...before.matchAll(re)].map((m) => m.index ?? 0));
  const opens = last(OPENS_AT);
  const closes = last(CLOSES_AT);
  if (opens < 0 && closes < 0) return [hours.start, hours.end];
  return [opens > closes ? hours.start : hours.end];
}

/** Dollar amounts quoted in the reply, in cents. */
export function quotedPrices(reply: string): number[] {
  const out: number[] = [];
  const cents = (whole: string, frac?: string) =>
    Number(whole.replace(/,/g, '')) * 100 + Number((frac ?? '0').padEnd(2, '0'));
  const AMOUNT = '(\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.(\\d{1,2}))?';
  const t = normalise(reply);
  // $129, A$129, AU$129, AUD 129, AUD$129
  for (const m of t.matchAll(new RegExp(`(?:\\baud\\s?\\$?|\\bau?\\$|\\$)\\s?${AMOUNT}`, 'g')))
    out.push(cents(m[1] as string, m[2]));
  // 129 AUD, 129 dollars, 129 bucks
  for (const m of t.matchAll(new RegExp(`\\b${AMOUNT}\\s?(?:aud|dollars?|bucks)\\b`, 'g')))
    out.push(cents(m[1] as string, m[2]));
  return [...new Set(out)];
}

export function checkReply(input: CheckInput): CheckResult {
  const violations: Violation[] = [];
  const reply = String(input.reply ?? '');
  const t = normalise(reply);
  const add = (code: string, detail: string) => violations.push({ code, detail });

  if (!t) add('empty', 'reply is empty');

  // Times and days are read sentence by sentence, as pairs: each time goes with the day it refers to in the
  // same sentence (dayForTime). A sentence that states opening hours, or talks about opening hours and not
  // about appointments, may only quote the published business hours. A sentence that claims a booking may only
  // name the confirmed booking's own day and time. Any other sentence that quotes a time is offering a slot:
  // that day and time must be one slot from a calendar tool result on exactly one date, and that slot is what
  // the reply offers (`offered`).
  const tz = input.timezone;
  const slotsAt = (input.slots ?? []).map((x) => ({
    slot: x,
    start: localParts(x.start, tz)?.hhmm,
    end: localParts(x.end, tz)?.hhmm,
    day: localDay(x.start, tz),
  }));
  const offered: Slot[] = [];
  const hours = input.business_hours ?? null;
  const booking = input.booking
    ? {
        times: [localParts(input.booking.start, tz)?.hhmm, localParts(input.booking.end, tz)?.hhmm],
        day: localDay(input.booking.start, tz),
      }
    : null;
  const sentences = reply.split(/(?<=[.!?])\s+|\n+/).filter((x) => x.trim());
  let offersSlots = false;
  const dayOnly: Array<Array<Partial<LocalDay>>> = [];
  let claimed: string | null = null;
  for (const sentence of sentences) {
    const n = clockText(sentence);
    const times = quotedTimesAt(n);
    const days = dayRefsAt(n, input.now, tz);
    const offeredDays = days.filter((d) => !d.ruledOut);
    const claim = firstMatch(n, BOOKING_CLAIMS);
    if (claim && booking) {
      claimed ??= claim;
      for (const time of times) {
        if (!booking.times.includes(time.hhmm))
          add('booking_mismatch', `${time.hhmm} is not the booked time`);
      }
      for (const d of offeredDays) {
        if (booking.day && !sameDay(d.day, booking.day)) add('booking_mismatch', 'wrong day for the booking');
      }
      continue;
    }
    // A booking claim with no booking is refused, and what it names is checked like an offer.
    if (claim) claimed ??= claim;
    if (times.length === 0) {
      if (offeredDays.length) dayOnly.push(offeredDays.map((d) => d.day));
      continue;
    }
    for (const time of times) {
      if (aboutHours(n, time.index)) {
        const allowed = hours ? hoursFor(n, time, hours) : [];
        if (!allowed.includes(time.hhmm))
          add(
            'time_not_offered',
            `${time.hhmm} is not in the business hours (${allowed.join(' or ') || 'none'})`,
          );
        continue;
      }
      const day = dayForTime(n, days, time.index);
      const atTime = slotsAt.filter((x) => x.start === time.hhmm || x.end === time.hhmm);
      if (atTime.length === 0) {
        add('time_not_offered', `${time.hhmm} is not in any calendar result`);
        continue;
      }
      offersSlots = true;
      if (day && !atTime.some((x) => x.day && sameDay(day, x.day))) {
        const anyThatDay = slotsAt.some((x) => x.day && sameDay(day, x.day));
        if (anyThatDay) add('slot_not_offered', `${time.hhmm} is not offered on that day`);
        else add('date_not_offered', 'no offered slot on that day');
        continue;
      }
      // The slot this time offers: one starting then (and ending when a range says), on the day written for it.
      // A time that fits slots on several dates is not guessed at: the reply must say which date.
      if (time.end) continue;
      const fits = atTime.filter(
        (x) =>
          x.start === time.hhmm &&
          (time.until === undefined || x.end === time.until) &&
          (!day || (x.day && sameDay(day, x.day))),
      );
      const dates = [...new Set(fits.map((x) => `${x.day?.day}/${x.day?.month}`))];
      if (dates.length > 1) {
        add('slot_ambiguous', `${time.hhmm} is free on ${dates.join(' and ')}: write the date it is on`);
        continue;
      }
      for (const x of fits)
        if (!offered.some((o) => Date.parse(o.start) === Date.parse(x.slot.start))) offered.push(x.slot);
    }
  }
  if (claimed && !booking) add('booking_not_made', `"${claimed}" but no booking exists`);
  // A day named on its own, in a reply that offers slots, must be a day those slots are on.
  if (offersSlots || booking) {
    const slotDays = [...slotsAt.map((x) => x.day), booking?.day].filter((x): x is LocalDay => Boolean(x));
    for (const refs of dayOnly)
      for (const d of refs)
        if (!slotDays.some((x) => sameDay(d, x)))
          add(
            'date_not_offered',
            `no offered slot on ${d.dow !== undefined ? ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.dow] : `${d.day}/${d.month}`}`,
          );
  }

  // Prices only from the price book; no free work, discounts or promises.
  const book = new Set((input.price_book ?? []).map((p) => p.price_cents));
  for (const cents of quotedPrices(reply)) {
    if (!book.has(cents)) add('price_not_in_book', `$${(cents / 100).toFixed(2)} is not in the price book`);
  }
  const offer = firstMatch(t, OFFER_WORDS);
  if (offer) add('unapproved_offer', offer);

  const human = firstMatch(t, HUMAN_CLAIMS, true);
  if (human) add('claims_human', human);

  const safety = firstMatch(t, SAFETY_ADVICE, true);
  if (safety) add('safety_advice', safety);

  // Dental: never ask for clinical detail over SMS, as a question or as a request ("tell me your symptoms").
  if (input.vertical === 'dental') {
    for (const sentence of reply.split(/(?<=[?.!])\s+/)) {
      const n = normalise(sentence);
      if (!CLINICAL_TERMS.test(n)) continue;
      const asks = sentence.trim().endsWith('?') || SOLICITS.test(n);
      const solicitAt = n.search(SOLICITS);
      const negated = solicitAt >= 0 && SOLICIT_NEGATED.test(n.slice(0, solicitAt));
      if (asks && !negated) add('clinical_question', sentence.trim());
    }
  }

  if (/\*\*|__|`|^\s*#{1,6}\s|^\s*[-*•]\s|\[[^\]]+\]\([^)]+\)/m.test(reply)) add('markdown', 'formatting');
  if (/https?:\/\/|www\./i.test(reply)) add('link', 'links are not sent by the agent');

  const normalised = toGsm7(reply);
  const seg = smsSegments(normalised);
  if (seg.segments > input.max_segments) add('too_long', `${seg.segments} segments (${seg.units} chars)`);

  return {
    ok: violations.length === 0,
    violations,
    offered,
    normalised,
    segments: seg.segments,
    encoding: seg.encoding,
  };
}
