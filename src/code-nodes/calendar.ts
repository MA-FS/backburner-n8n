// Calendar helpers for the agent's tools (GHL Calendars API: GET /calendars/{id}/free-slots takes epoch-ms
// startDate/endDate, endDate exclusive, at most 31 days; the response is keyed by YYYY-MM-DD with a `slots`
// array of ISO start times). Pure functions with no imports, synced into the tool workflows' Code nodes.

/** Offset of `timeZone` from UTC at the given instant, in ms (e.g. +11 h for Melbourne in summer). */
export function tzOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)])) as Record<string, number>;
  const asUtc = Date.UTC(
    p.year ?? 0,
    (p.month ?? 1) - 1,
    p.day ?? 1,
    p.hour ?? 0,
    p.minute ?? 0,
    p.second ?? 0,
  );
  return asUtc - Math.floor(utcMs / 1000) * 1000;
}

/** Epoch ms of 00:00 local time on `date` (YYYY-MM-DD) in `timeZone`. */
export function localMidnightMs(date: string, timeZone: string): number {
  const [y, m, d] = date.split('-').map(Number);
  const guess = Date.UTC(y as number, (m as number) - 1, d as number);
  const first = guess - tzOffsetMs(guess, timeZone);
  return guess - tzOffsetMs(first, timeZone);
}

/** YYYY-MM-DD of an instant in `timeZone`. */
export function localDate(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(ms));
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y as number, (m as number) - 1, (d as number) + days)).toISOString().slice(0, 10);
}

/** ISO 8601 with the zone's offset, e.g. 2026-11-30T09:00:00+11:00 (the form GHL returns). */
export function isoInZone(ms: number, timeZone: string): string {
  const offset = tzOffsetMs(ms, timeZone);
  const local = new Date(ms + offset).toISOString().slice(0, 19);
  const sign = offset >= 0 ? '+' : '-';
  const abs = Math.abs(offset) / 60000;
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;

export type SlotQuery = {
  date_from: string;
  date_to: string;
  start_ms: number;
  end_ms: number;
  adjusted: string[];
};

/** Turn the model's date range into a valid free-slots query: dates in the business timezone, from <= to,
 *  at most `maxDays` days. Past dates are passed through (the calendar returns nothing for them), which keeps
 *  recorded conversations replayable on any day. */
export function planSlotQuery(
  dateFrom: string,
  dateTo: string,
  timeZone: string,
  nowMs: number,
  maxDays = 14,
): SlotQuery {
  const adjusted: string[] = [];
  const today = localDate(nowMs, timeZone);
  let from = DATE.test(String(dateFrom).slice(0, 10)) ? String(dateFrom).slice(0, 10) : '';
  let to = DATE.test(String(dateTo).slice(0, 10)) ? String(dateTo).slice(0, 10) : '';
  if (!from) {
    from = today;
    adjusted.push('date_from missing or invalid: using today');
  }
  if (!to || to < from) {
    to = addDays(from, 2);
    adjusted.push('date_to missing or before date_from: using date_from + 2 days');
  }
  if (to > addDays(from, maxDays - 1)) {
    to = addDays(from, maxDays - 1);
    adjusted.push(`range capped at ${maxDays} days`);
  }
  return {
    date_from: from,
    date_to: to,
    start_ms: localMidnightMs(from, timeZone),
    end_ms: localMidnightMs(addDays(to, 1), timeZone),
    adjusted,
  };
}

export type Slot = { start: string; end: string };

/** GHL free-slots response -> [{start, end}] in the business timezone, sorted, deduped, capped. Non-date
 *  keys (e.g. traceId) are ignored. Slot starts may be strings or { start } objects. */
export function shapeFreeSlots(response: unknown, slotMinutes: number, timeZone: string, limit = 8): Slot[] {
  const body = (response && typeof response === 'object' ? response : {}) as Record<string, unknown>;
  const starts = new Set<number>();
  for (const [key, value] of Object.entries(body)) {
    if (!DATE.test(key)) continue;
    const slots = (value as { slots?: unknown[] })?.slots ?? [];
    for (const s of slots) {
      const iso = typeof s === 'string' ? s : (s as { start?: string })?.start;
      const ms = iso ? Date.parse(iso) : Number.NaN;
      if (!Number.isNaN(ms)) starts.add(ms);
    }
  }
  return [...starts]
    .sort((a, b) => a - b)
    .slice(0, limit)
    .map((ms) => ({ start: isoInZone(ms, timeZone), end: isoInZone(ms + slotMinutes * 60000, timeZone) }));
}

/**
 * What check_availability tells the model when the same turn asks for the same dates again: the same slots,
 * and that the question is answered. A model that keeps asking then replies instead of looping until the
 * turn's iteration cap.
 */
export const ALREADY_ANSWERED =
  'You already looked up these dates in this reply, and these are the same slots. Do not call check_availability again for them: reply to the customer now.';

/** What Shape slots hands on: the calendar's free slots, or why there are none. */
export type ShapedSlots = { timezone: string | null; slots: Slot[]; note: string | null };

/**
 * check_availability's answer: the timezone and slots, the shaping note when there is one, and, when this turn
 * already asked for these dates (`earlierCalls` > 0), ALREADY_ANSWERED. A first call's answer is exactly the
 * timezone, slots and note.
 */
export type AvailabilityAnswer = {
  timezone: string | null;
  slots: Slot[];
  note?: string;
  already_answered?: string;
};

export function availabilityAnswer(shaped: ShapedSlots, earlierCalls: number): AvailabilityAnswer {
  const out: AvailabilityAnswer = { timezone: shaped.timezone, slots: shaped.slots };
  if (shaped.note) out.note = shaped.note;
  if (earlierCalls > 0) out.already_answered = ALREADY_ANSWERED;
  return out;
}

/** True if `slotStart` is one of the free starts in a free-slots response. */
export function isFreeStart(response: unknown, slotStart: string): boolean {
  const want = Date.parse(slotStart);
  if (Number.isNaN(want)) return false;
  return shapeFreeSlots(response, 0, 'UTC', 10_000).some((s) => Date.parse(s.start) === want);
}

export type OfferedSlot = { start: string; end: string };

const WEEKDAY_WORDS: Array<[RegExp, number]> = [
  [/\b(sun|sunday)\b/, 0],
  [/\b(mon|monday)\b/, 1],
  [/\b(tue|tues|tuesday)\b/, 2],
  [/\b(wed|weds|wednesday)\b/, 3],
  [/\b(thu|thur|thurs|thursday)\b/, 4],
  [/\b(fri|friday)\b/, 5],
  [/\b(sat|saturday)\b/, 6],
];
const MONTH_WORDS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const ORDINALS: Array<[RegExp, number]> = [
  [/\b(first|1st|earliest|option (one|1)|number (one|1)|#1)\b/, 0],
  [/\b(second|2nd|option (two|2)|number (two|2)|#2)\b/, 1],
  [/\b(third|3rd|option (three|3)|number (three|3)|#3)\b/, 2],
  [/\b(fourth|4th|option (four|4)|#4)\b/, 3],
];
const AFFIRMATIVE =
  /\b(yes|yep|yeah|yup|sure|ok|okay|sounds good|that works|works for me|perfect|great|book (it|me in|that)|go ahead|please do)\b/;

function slotLocalParts(iso: string, timeZone: string) {
  const ms = Date.parse(iso);
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  ) as Record<string, string>;
  const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday ?? '');
  return { dow, day: Number(p.day), month: Number(p.month), minutes: Number(p.hour) * 60 + Number(p.minute) };
}

type TimeMention = { minutes: number; explicit: boolean; index: number };

/**
 * Clock times written in a message, as minutes since midnight, with where they appear and whether am/pm was
 * written. Range starts count ("9-11" -> 9:00). A bare hour ("at 2") has `explicit: false`.
 */
function timeMentions(text: string): TimeMention[] {
  const t = text.replace(/(\d)\s*(a\.m\.|am)\b/g, '$1am').replace(/(\d)\s*(p\.m\.|pm)\b/g, '$1pm');
  const out: TimeMention[] = [];
  const consumed: Array<[number, number]> = [];
  const inRange = (i: number) => consumed.some(([a, b]) => i >= a && i < b);
  const to24 = (h: number, mer: string | undefined) =>
    mer === 'pm' ? (h % 12) + 12 : mer === 'am' ? h % 12 : h;
  for (const m of t.matchAll(
    /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s*(?:-|to|until|till)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\b/g,
  )) {
    const h1 = Number(m[1]);
    if (h1 > 23) continue;
    const mer =
      m[3] ?? (m[6] === 'pm' && h1 < Number(m[4]) ? 'pm' : m[6] === 'pm' && h1 > Number(m[4]) ? 'am' : m[6]);
    out.push({
      minutes: to24(h1, mer) * 60 + Number(m[2] ?? 0),
      explicit: Boolean(mer),
      index: m.index ?? 0,
    });
    consumed.push([m.index ?? 0, (m.index ?? 0) + m[0].length]);
  }
  for (const m of t.matchAll(/\b(\d{1,2})(?:[:.](\d{2}))?(am|pm)\b/g)) {
    if (inRange(m.index ?? 0)) continue;
    out.push({
      minutes: to24(Number(m[1]), m[3]) * 60 + Number(m[2] ?? 0),
      explicit: true,
      index: m.index ?? 0,
    });
  }
  for (const m of t.matchAll(
    /\b(?:at|for|around|about|make it|say)\s+(\d{1,2})(?:[:.](\d{2}))?\b(?!\s*(?:st|nd|rd|th|\/|am|pm|-))/g,
  )) {
    if (inRange(m.index ?? 0)) continue;
    const at = (m.index ?? 0) + m[0].length - String(m[1]).length - (m[2] ? m[2].length + 1 : 0);
    out.push({ minutes: Number(m[1]) * 60 + Number(m[2] ?? 0), explicit: Number(m[1]) > 12, index: at });
  }
  for (const m of t.matchAll(/\b([01]?\d|2[0-3]):([0-5]\d)\b(?!\s*(am|pm))/g)) {
    if (inRange(m.index ?? 0) || out.some((x) => x.index === m.index)) continue;
    out.push({ minutes: Number(m[1]) * 60 + Number(m[2]), explicit: Number(m[1]) > 12, index: m.index ?? 0 });
  }
  for (const m of t.matchAll(/\b(midday|noon)\b/g))
    out.push({ minutes: 12 * 60, explicit: true, index: m.index ?? 0 });
  return out.sort((a, b) => a.index - b.index);
}

/** Does a written time match a slot's start? A bare hour ("at 2", "9") may mean either half of the day. */
function timeMatches(m: TimeMention, slotMinutes: number): boolean {
  if (m.minutes === slotMinutes) return true;
  return !m.explicit && m.minutes < 12 * 60 && m.minutes + 12 * 60 === slotMinutes;
}

/** Words that turn a clause into a refusal of what it names ("Monday doesn't work", "neither", "no thanks"). */
const REFUSAL =
  /\b(not|no|nope|nah|neither|none|never|can'?t|cannot|won'?t|wont|unable|doesn'?t|does not|don'?t|do not|isn'?t|is not|wouldn'?t|busy|no good|not good|bad for me)\b/;
const CLAUSE_REFUSES =
  /^(no|nope|nah|neither|none( of (them|those|these))?|no thanks?|not really|not those|nothing suits|can'?t do (any|either|those|them))\b|\b(doesn'?t|does not|won'?t|wont|wouldn'?t|don'?t|do not|isn'?t|is not)( really)? (work|suit|do|fit)\b|\bcan'?t (do|make|manage) (it|that|then|those|them|either)\b|\b(no good|not good|bad for me|busy then)\b/;
/** Words a later clause uses to take back an earlier one ("actually", "wait", "make it"). */
const CORRECTION =
  /\b(?:actually|no wait|wait|scratch that|on second thoughts?|make (?:it|that)|rather|instead)\b/;
const HEDGE =
  /\b(maybe|might|not sure|unsure|let me check|i'?ll (check|see|get back|let you know)|depends)\b/;

type Clause = { text: string; question: boolean };

/**
 * Split a reply into clauses: sentences, then "but", correction words and commas. Comma-separated pieces are
 * joined back unless one of them is a refusal ("Monday doesn't work, Tuesday 9am is fine"), so "Mon 30 Nov,
 * 9am" stays one clause. A clause remembers whether its sentence asked a question.
 */
function clauses(text: string): Clause[] {
  const out: Clause[] = [];
  for (const m of text.matchAll(/[^.!?\n;]+[.!?\n;]*/g)) {
    const sentence = m[0];
    const question = sentence.includes('?');
    const parts = sentence
      .replace(/[.!?\n;]+$/, '')
      .split(new RegExp(`\\s*\\b(?:but|though|although)\\b|(?=${CORRECTION.source})`))
      .map((x) => x.trim().replace(/^,\s*|,\s*$/g, ''))
      .filter(Boolean);
    const pieces: string[] = [];
    for (const part of parts) {
      let run = '';
      for (const piece of part.split(/\s*,\s*/).filter(Boolean)) {
        if (isRefusal(piece)) {
          if (run) pieces.push(run);
          pieces.push(piece);
          run = '';
        } else run = run ? `${run}, ${piece}` : piece;
      }
      if (run) pieces.push(run);
    }
    pieces.forEach((p, i) => {
      out.push({ text: p, question: question && i === pieces.length - 1 });
    });
  }
  return out;
}

/** Words just before a mention that rule it out ("not Monday", "can't do 9am", "other than Tuesday"). */
function negatedBefore(c: string, index: number): boolean {
  const before = c.slice(Math.max(0, index - 28), index);
  return /\b(not|no|never|can'?t|cannot|won'?t|isn'?t|except|other than|apart from)\b[^,]*$/.test(before);
}

function isRefusal(c: string): boolean {
  if (CLAUSE_REFUSES.test(c)) return true;
  // Everything the piece names is ruled out ("I can't do Monday", "not the first one").
  const mentions = [
    ...WEEKDAY_WORDS.flatMap(([re]) => [...c.matchAll(new RegExp(re.source, 'g'))].map((m) => m.index ?? 0)),
    ...timeMentions(c).map((m) => m.index),
    ...ORDINALS.flatMap(([re]) => [...c.matchAll(new RegExp(re.source, 'g'))].map((m) => m.index ?? 0)),
  ];
  return mentions.length > 0 && mentions.every((i) => negatedBefore(c, i));
}

/** A question that asks for something else rather than about the visit ("can you do later?"). */
const ASKS_FOR_OTHER =
  /\b(later|earlier|instead|other|another|different|else|any (time|day|chance)|what about|how about|anything|free|available|still)\b/;

type Verdict = {
  reason: 'chosen' | 'ambiguous' | 'not_chosen' | 'refused' | 'question';
  slot: OfferedSlot | null;
  correction: boolean;
  /** A bare "yes" with several slots offered: ambiguous on its own, neutral beside a clause that picks. */
  bare?: boolean;
};

/**
 * Which offered slot the customer's message chooses, or why it chooses none. A booking is only ever made for
 * a slot this returns as `chosen`: the model's say-so is not enough.
 *
 * `offers` is the offer set exactly as the SMS showed it (in that order), so "the first one" means the first
 * time the customer read. The message may name the time ("9am works", "the 9-11 one"; am or pm is honoured
 * when written), the day ("Monday", "30 Nov", "tomorrow"), the position, or simply agree when exactly one slot
 * was offered. It is read clause by clause:
 *   refused     a clause turns down what it names or everything ("Monday at 9am does not work", "neither")
 *   question    the deciding clause asks instead of choosing ("can you do later?", "is 9am still free?")
 *   ambiguous   it fits more than one offered slot ("9 please" with 9am and 9pm offered, "1pm or Tuesday")
 *   not_chosen  it names nothing offered, hedges ("maybe, I'll check"), or says nothing about a time
 * A later clause that corrects an earlier one ("Monday 9am, actually make it 1pm") wins, and a refusal
 * followed by a choice is that choice; otherwise clauses that pick different slots are ambiguous.
 */
export function slotChoice(
  text: string,
  offers: OfferedSlot[],
  timeZone: string,
  nowMs: number,
): {
  slot: OfferedSlot | null;
  reason: 'chosen' | 'ambiguous' | 'not_chosen' | 'refused' | 'question' | 'no_offers';
} {
  const shown = [...offers];
  if (shown.length === 0) return { slot: null, reason: 'no_offers' };
  const t = String(text ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
  const parts = shown.map((s) => ({ s, p: slotLocalParts(s.start, timeZone) }));
  const today = slotLocalParts(new Date(nowMs).toISOString(), timeZone).dow;
  let carriedDays: number[] = [];

  // The slots one alternative names (the days, dates, times and position it states, negations ignored).
  const resolve = (c: string, correction: boolean) => {
    let days = WEEKDAY_WORDS.flatMap(([re, d]) =>
      [...c.matchAll(new RegExp(re.source, 'g'))].filter((m) => !negatedBefore(c, m.index ?? 0)).map(() => d),
    );
    if (/\btoday\b/.test(c)) days.push(today);
    if (/\btomorrow\b/.test(c)) days.push((today + 1) % 7);
    const dates: Array<{ day: number; month: number | null }> = [];
    for (const m of c.matchAll(
      /\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/g,
    ))
      if (!negatedBefore(c, m.index ?? 0))
        dates.push({ day: Number(m[1]), month: MONTH_WORDS.indexOf(String(m[2])) + 1 });
    for (const m of c.matchAll(/\b(\d{1,2})\/(\d{1,2})\b/g))
      if (!negatedBefore(c, m.index ?? 0)) dates.push({ day: Number(m[1]), month: Number(m[2]) });
    for (const m of c.matchAll(/\bthe (\d{1,2})(?:st|nd|rd|th)\b/g))
      if (!negatedBefore(c, m.index ?? 0)) dates.push({ day: Number(m[1]), month: null });
    const times = timeMentions(c).filter((m) => !negatedBefore(c, m.index));
    let ordinal: number | null = null;
    for (const [re, n] of ORDINALS)
      for (const m of c.matchAll(new RegExp(re.source, 'g')))
        if (!negatedBefore(c, m.index ?? 0)) ordinal = n;
    if (ordinal === null && /\b(last|latest|later one)\b/.test(c)) ordinal = -1;
    const named = days.length > 0 || dates.length > 0 || times.length > 0 || ordinal !== null;
    if (!named) return null;
    // A time-only correction keeps the day the customer named before ("Monday 9am, actually make it 1pm").
    if (days.length === 0 && dates.length === 0 && correction) days = carriedDays;
    let pool = parts;
    if (days.length) pool = pool.filter((x) => days.includes(x.p.dow));
    if (dates.length)
      pool = pool.filter((x) =>
        dates.some((d) => d.day === x.p.day && (d.month === null || d.month === x.p.month)),
      );
    if (times.length) pool = pool.filter((x) => times.some((m) => timeMatches(m, x.p.minutes)));
    if (ordinal !== null) {
      const pick = ordinal === -1 ? pool.at(-1) : pool[ordinal];
      pool = pick ? [pick] : [];
    }
    if (days.length) carriedDays = days;
    return pool.map((x) => x.s);
  };

  const verdicts: Verdict[] = [];
  for (const clause of clauses(t)) {
    const c = clause.text;
    const correction = CORRECTION.test(c);
    if (isRefusal(c)) {
      verdicts.push({ reason: 'refused', slot: null, correction });
      continue;
    }
    // Alternatives ("1pm or Tuesday", "either is fine") each name their own slots.
    const alternatives = c.split(/\s*\bor\b\s*/).filter(Boolean);
    const resolved = alternatives
      .map((a) => resolve(a, correction))
      .filter((x): x is OfferedSlot[] => x !== null);
    if (resolved.length === 0) {
      if (clause.question) {
        if (ASKS_FOR_OTHER.test(c)) verdicts.push({ reason: 'question', slot: null, correction });
      } else if (HEDGE.test(c)) verdicts.push({ reason: 'not_chosen', slot: null, correction });
      else if (AFFIRMATIVE.test(c) && !REFUSAL.test(c.replace(AFFIRMATIVE, ''))) {
        const one = shown.length === 1 ? (shown[0] as OfferedSlot) : null;
        verdicts.push({ reason: one ? 'chosen' : 'ambiguous', slot: one, correction, bare: !one });
      }
      continue;
    }
    if (clause.question || HEDGE.test(c)) {
      // "Is Monday 9am still free?" or "maybe Monday 9am": not a commitment.
      verdicts.push({ reason: clause.question ? 'question' : 'not_chosen', slot: null, correction });
      continue;
    }
    const pool = [...new Set(resolved.flat())];
    const eitherWay = resolved.length > 1 || /\beither\b/.test(c);
    if (pool.length === 1 && !(eitherWay && resolved.some((r) => r.length !== 1 || r[0] !== pool[0])))
      verdicts.push({ reason: 'chosen', slot: pool[0] as OfferedSlot, correction });
    else verdicts.push({ reason: pool.length === 0 ? 'not_chosen' : 'ambiguous', slot: null, correction });
  }

  if (verdicts.length === 0) return { slot: null, reason: shown.length === 1 ? 'not_chosen' : 'ambiguous' };
  // The last correction decides; before that, a refusal followed by a choice is that choice.
  const lastCorrection = verdicts.map((v) => v.correction).lastIndexOf(true);
  let deciding = lastCorrection >= 0 ? verdicts.slice(lastCorrection) : verdicts;
  const lastRefusal = deciding.map((v) => v.reason).lastIndexOf('refused');
  if (lastRefusal >= 0 && lastRefusal < deciding.length - 1) deciding = deciding.slice(lastRefusal + 1);
  const last = deciding.at(-1) as Verdict;
  if (last.reason === 'question' || last.reason === 'refused' || last.reason === 'not_chosen')
    return { slot: null, reason: last.reason };
  const picks = deciding.filter((v) => !v.bare);
  if (picks.length === 0) return { slot: null, reason: 'ambiguous' };
  if (picks.some((v) => v.reason !== 'chosen')) {
    return { slot: null, reason: picks.some((v) => v.reason === 'ambiguous') ? 'ambiguous' : 'not_chosen' };
  }
  const distinct = new Set(picks.map((v) => v.slot?.start));
  return distinct.size === 1
    ? { slot: picks[0]?.slot ?? null, reason: 'chosen' }
    : { slot: null, reason: 'ambiguous' };
}

/** "Mon 30 Nov, 9-11am": how a slot is written to a customer, from the stored booking, never from model text. */
export function describeSlot(slot: OfferedSlot, timeZone: string): string {
  const part = (iso: string, opts: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-AU', { timeZone, ...opts }).format(new Date(iso));
  const day = `${part(slot.start, { weekday: 'short' })} ${part(slot.start, { day: 'numeric' })} ${part(slot.start, { month: 'short' })}`;
  const hm = (iso: string) => {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true })
        .formatToParts(new Date(iso))
        .map((x) => [x.type, x.value]),
    ) as Record<string, string>;
    return {
      text: `${p.hour}${p.minute === '00' ? '' : `:${p.minute}`}`,
      mer: String(p.dayPeriod).toLowerCase(),
    };
  };
  const a = hm(slot.start);
  const b = hm(slot.end);
  return `${day}, ${a.mer === b.mer ? a.text : `${a.text}${a.mer}`}-${b.text}${b.mer}`;
}

const MORNING = /\b(mornings?|before (lunch|noon|midday|1[0-2] ?(am)?|[7-9] ?am))\b/;
const AFTERNOON = /\b(afternoons?|arvos?|after (lunch|noon|midday|12|[1-5] ?pm)|evenings?)\b/;
const LATER = /\b(later|after (that|those|then)|anything after)\b/;
const EARLIER = /\b(earlier|sooner|before (that|those|then))\b/;

/** Days and a half of the day ("Monday afternoon"): what the customer asks for, or rules out. */
type DayPart = { days: number[]; half: 'am' | 'pm' | null };

/**
 * What a customer's message says about when suits: the days and halves of the day it asks for, and those it rules
 * out ("Monday afternoon doesn't work", "any day but Monday", "not Tuesday, Wednesday morning is good").
 */
function timeWishes(text: string): { wanted: DayPart[]; refused: DayPart[] } {
  const t = String(text ?? '')
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, ' ')
    .replace(/\b(any ?(?:day|time|weekday)|anytime|whenever)\b([^.?!]*?) but\b/g, '$1$2 except');
  const wanted: DayPart[] = [];
  const refused: DayPart[] = [];
  for (const clause of clauses(t)) {
    const c = clause.text;
    const am = MORNING.test(c);
    const pm = AFTERNOON.test(c);
    const half: DayPart['half'] = am === pm ? null : am ? 'am' : 'pm';
    const mentions = WEEKDAY_WORDS.flatMap(([re, d]) =>
      [...c.matchAll(new RegExp(re.source, 'g'))].map((m) => ({
        d,
        negated: negatedBefore(c, m.index ?? 0),
      })),
    );
    if (isRefusal(c)) {
      const part = { days: mentions.map((m) => m.d), half };
      if (part.days.length || part.half) refused.push(part);
      continue;
    }
    const negated = mentions.filter((m) => m.negated).map((m) => m.d);
    if (negated.length) refused.push({ days: negated, half: null });
    const days = mentions.filter((m) => !m.negated).map((m) => m.d);
    if (days.length || half) wanted.push({ days, half });
  }
  return { wanted, refused };
}

/**
 * Whether a message turns down the slots it answers or asks for other times ("neither", "Monday afternoon doesn't
 * work, anything later?"), rather than picking one, agreeing, or asking about them. Only then is a different
 * offer an answer to it.
 */
export function declinesOffer(text: string, offers: OfferedSlot[], timeZone: string, nowMs: number): boolean {
  const choice = slotChoice(text, offers, timeZone, nowMs).reason;
  return (
    choice === 'refused' || (choice === 'question' && OTHER_TIMES.test(String(text ?? '').toLowerCase()))
  );
}
/** A question for times other than those offered ("can you do later?", "what about Thursday?"). */
const OTHER_TIMES =
  /\b(later|earlier|sooner|instead|other|another|different|else|anything|what about|how about)\b/;

/** "at or after 3pm", "no earlier than 1pm", "from 2pm onwards" (a lower bound) and "no later than 11am",
 *  "before 10am", "by 9am" (an upper bound): the clock times a customer can do. "Until" is not one: "home until
 *  1pm" and "at work until 5" mean opposite things. */
const LOWER_BOUND =
  /\b(?:at or after|no earlier than|not before|not earlier than|(?<!\bnot )(?<!\bat or )after|from)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/g;
const UPPER_BOUND =
  /\b(?:at or before|no later than|not after|not later than|(?<!\bnot )(?<!\bat or )before|by)\s+(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?/g;
const OR_LATER = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s+(?:onwards|or later)\b/g;
const OR_EARLIER = /\b(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?\s+or earlier\b/g;

/** The earliest start and latest end (minutes since midnight) a message allows, from the bounds it states. */
function clockBounds(text: string): { from: number | null; until: number | null } {
  const t = String(text ?? '')
    .toLowerCase()
    .replace(/(\d)\s*(a\.m\.)/g, '$1am')
    .replace(/(\d)\s*(p\.m\.)/g, '$1pm');
  // A bare hour is a working-day hour: "after 3" is 3pm, "before 10" is 10am.
  const minutes = (m: RegExpMatchArray) => {
    const h = Number(m[1]);
    const hour = m[3] === 'pm' ? (h % 12) + 12 : m[3] === 'am' ? h % 12 : h < 7 ? h + 12 : h;
    return hour * 60 + Number(m[2] ?? 0);
  };
  const all = (...res: RegExp[]) =>
    res.flatMap((re) => [...t.matchAll(re)].map(minutes)).filter((x) => x < 24 * 60);
  const lower = all(LOWER_BOUND, OR_LATER);
  const upper = all(UPPER_BOUND, OR_EARLIER);
  return {
    from: lower.length ? Math.max(...lower) : null,
    until: upper.length ? Math.min(...upper) : null,
  };
}

/** Days the message names with "only" ("Monday only", "only Tuesday"): no other day will do. */
function onlyDays(text: string): number[] {
  const t = String(text ?? '').toLowerCase();
  return WEEKDAY_WORDS.flatMap(([re, d]) =>
    [...t.matchAll(new RegExp(`\\bonly\\s+(?:on\\s+)?${re.source}|${re.source}\\s+only\\b`, 'g'))].map(
      () => d,
    ),
  );
}

/** The context a slot offer is made in: what suited the customer before, and what they were already offered. */
export type OfferContext = {
  /** When the customer said suits earlier in the conversation (the stored `preferred_time`). */
  preferred?: string;
  /** Every slot the customer has already been offered in this conversation: none is offered again. */
  alreadyOffered?: OfferedSlot[];
  /** The last offer the customer received, which "anything later?" or "earlier?" is measured from. */
  lastOffered?: OfferedSlot[];
  max?: number;
};

/**
 * Which of a calendar answer's slots to offer when the agent could not write the reply itself: up to `max`
 * (default 3), in calendar order. Ruled out, and never offered: a slot the customer was already offered, a day
 * or half of the day their message turns down, anything not later (or earlier) than their last offer when
 * they ask for later (or earlier) times, a slot whose arrival window is not inside a clock bound they state
 * ("only at or after 3pm" rules out a 1-3pm window, "no later than 11am" an 11am-1pm one), and a day other than
 * one they name with "only". Of the rest, those on a weekday and in a half of the day they asked for
 * come first ("Monday afternoon", or the stored preference when this message names none); the weekday and the
 * half-day are each dropped if nothing matches them, so a request the calendar cannot meet still gets the
 * earliest free slots. An empty list means there is nothing new to offer.
 */
export function slotsToOffer(
  slots: OfferedSlot[],
  customerText: string,
  timeZone: string,
  context: OfferContext = {},
): OfferedSlot[] {
  const text = String(customerText ?? '').toLowerCase();
  const asked = timeWishes(text);
  const wanted = asked.wanted.length ? asked.wanted : timeWishes(context.preferred ?? '').wanted;
  // Bounds and "only" days hold from this message, or else from what suited before.
  const said = clockBounds(text);
  const bounds =
    said.from === null && said.until === null && !asked.wanted.length
      ? clockBounds(context.preferred ?? '')
      : said;
  const only =
    onlyDays(text).length || asked.wanted.length ? onlyDays(text) : onlyDays(context.preferred ?? '');
  const days = [...new Set(wanted.flatMap((w) => w.days))];
  const halves = new Set(wanted.map((w) => w.half).filter(Boolean));
  const half = halves.size === 1 ? [...halves][0] : null;
  const local = (s: OfferedSlot) => {
    const p = slotLocalParts(s.start, timeZone);
    const end = p.minutes + Math.round((Date.parse(s.end) - Date.parse(s.start)) / 60_000);
    return { dow: p.dow, half: p.minutes < 12 * 60 ? 'am' : 'pm', start: p.minutes, end };
  };
  const inBounds = (s: OfferedSlot) =>
    (bounds.from === null || local(s).start >= bounds.from) &&
    (bounds.until === null || local(s).end <= bounds.until) &&
    (!only.length || only.includes(local(s).dow));
  const matches = (part: DayPart, s: OfferedSlot) =>
    (!part.days.length || part.days.includes(local(s).dow)) && (!part.half || part.half === local(s).half);
  const offered = new Set((context.alreadyOffered ?? []).map((s) => Date.parse(s.start)));
  const last = (context.lastOffered ?? []).map((s) => Date.parse(s.start));
  const after = LATER.test(text) && last.length ? Math.max(...last) : null;
  const before = EARLIER.test(text) && last.length ? Math.min(...last) : null;
  const open = [...slots]
    .sort((a, b) => Date.parse(a.start) - Date.parse(b.start))
    .filter((s) => !offered.has(Date.parse(s.start)))
    .filter((s) => !asked.refused.some((part) => matches(part, s)))
    .filter(inBounds)
    .filter(
      (s) =>
        (after === null || Date.parse(s.start) > after) && (before === null || Date.parse(s.start) < before),
    );
  const onDay = (s: OfferedSlot) => !days.length || days.includes(local(s).dow);
  const inHalf = (s: OfferedSlot) => !half || local(s).half === half;
  for (const keep of [(s: OfferedSlot) => onDay(s) && inHalf(s), onDay, inHalf, () => true]) {
    const picked = open.filter(keep);
    if (picked.length) return picked.slice(0, context.max ?? 3);
  }
  return [];
}

/** "Mon 30 Nov, 1-3pm or Mon 30 Nov, 3-5pm": slots as a templated offer names them, each in full. */
export function describeSlots(slots: OfferedSlot[], timeZone: string): string {
  const names = slots.map((s) => describeSlot(s, timeZone));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} or ${names.at(-1)}` : (names[0] ?? '');
}
