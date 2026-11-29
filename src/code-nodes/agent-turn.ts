// The agent's turn state around the model call: the model's thinking effort, the reply envelope and the fields
// it carries, the service area, slots from calendar tool results, the conversation stage after the turn, and the
// hand-off check that tool-handoff runs before a person is asked to take over.
import { normalise } from './agent-text.js';
import type { Slot } from './calendar.js';

// ---------------------------------------------------------------------------------------------------------
// Thinking effort
// ---------------------------------------------------------------------------------------------------------

/**
 * The agent model's effort for adaptive thinking. At its default (high), claude-sonnet-5-5 often skips thinking
 * on the step after a tool result and calls another tool instead of replying, sometimes the same lookup again
 * until the turn's tool-call cap; at xhigh it thinks on that step and replies. claude-haiku-5-5 keeps its
 * default (medium): at xhigh it can spend the whole reply budget thinking.
 */
export function agentEffort(model: string): 'medium' | 'xhigh' {
  return String(model).startsWith('claude-haiku') ? 'medium' : 'xhigh';
}

// ---------------------------------------------------------------------------------------------------------
// The model's reply envelope
// ---------------------------------------------------------------------------------------------------------

export type Fields = {
  job_type?: string;
  suburb?: string;
  in_service_area?: boolean;
  urgency?: 'emergency' | 'today' | 'this_week' | 'flexible';
  owner_or_tenant?: 'owner' | 'tenant' | 'landlord' | 'property_manager';
  preferred_time?: string;
};

const URGENCY = ['emergency', 'today', 'this_week', 'flexible'];
const OCCUPANCY = ['owner', 'tenant', 'landlord', 'property_manager'];

/** Keep only known fields with valid values. Unknown keys and bad enum values are dropped, not guessed. */
export function cleanFields(raw: unknown): Fields {
  const src = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const out: Fields = {};
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : undefined);
  const job = str(src.job_type);
  if (job) out.job_type = job;
  const suburb = str(src.suburb);
  if (suburb) out.suburb = suburb;
  const pref = str(src.preferred_time);
  if (pref) out.preferred_time = pref;
  const urgency = str(src.urgency)?.toLowerCase().replace(/\s+/g, '_');
  if (urgency && URGENCY.includes(urgency)) out.urgency = urgency as Fields['urgency'];
  const occ = str(src.owner_or_tenant)?.toLowerCase().replace(/\s+/g, '_');
  if (occ && OCCUPANCY.includes(occ)) out.owner_or_tenant = occ as Fields['owner_or_tenant'];
  return out;
}

export type Envelope = { ok: true; reply: string; fields: Fields } | { ok: false; error: string };

/** The agent answers with one JSON object: {"reply": "...", "fields": {...}}. Tolerates code fences and
 *  text around the object, but nothing else: anything unparseable counts as a schema failure. */
export function parseEnvelope(output: unknown): Envelope {
  const text = String(output ?? '').trim();
  if (!text) return { ok: false, error: 'empty output' };
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return { ok: false, error: 'no JSON object in output' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    return { ok: false, error: `invalid JSON: ${(err as Error).message}` };
  }
  const obj = parsed as Record<string, unknown>;
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ok: false, error: 'not an object' };
  if (typeof obj.reply !== 'string' || !obj.reply.trim()) return { ok: false, error: 'reply missing' };
  return { ok: true, reply: obj.reply.trim(), fields: cleanFields(obj.fields) };
}

/** Merge newly learnt fields over the stored ones and work out the service-area flag from config. */
export function mergeFields(
  previous: unknown,
  learnt: Fields,
  serviceArea: { suburbs?: string[]; postcodes?: string[] },
): Fields {
  const merged: Fields = { ...cleanFields(previous), ...learnt };
  const prev = previous && typeof previous === 'object' ? (previous as Fields) : {};
  if (typeof prev.in_service_area === 'boolean') merged.in_service_area = prev.in_service_area;
  if (merged.suburb) merged.in_service_area = inServiceArea(merged.suburb, serviceArea);
  return merged;
}

/** Suburb names match exactly ("Coburg" is served, "Coburg North" is not); a trailing state or postcode
 *  is ignored, and a served postcode anywhere in the text counts. */
export function inServiceArea(suburb: string, area: { suburbs?: string[]; postcodes?: string[] }): boolean {
  const s = normalise(suburb).replace(/[^a-z0-9 ]/g, ' ');
  if ((area.postcodes ?? []).some((p) => new RegExp(`\\b${p}\\b`).test(s))) return true;
  const name = s
    .replace(/\b(vic|victoria|nsw|qld|queensland|sa|wa|tas|act|nt)\b/g, ' ')
    .replace(/\b\d{4}\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return (area.suburbs ?? []).some((served) => normalise(served) === name);
}

// ---------------------------------------------------------------------------------------------------------
// Tool results -> slots, and the conversation stage after a turn
// ---------------------------------------------------------------------------------------------------------

/** Pull slots out of calendar tool observations. Accepts the tool's JSON (object or [object]) or text. */
export function slotsFromToolResults(results: Array<{ tool: string; output: unknown }>): Slot[] {
  const slots: Slot[] = [];
  for (const r of results) {
    let value: unknown = r.output;
    if (typeof value === 'string') {
      try {
        value = JSON.parse(value);
      } catch {
        continue;
      }
    }
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      const obj = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      if (r.tool === 'check_availability' && Array.isArray(obj.slots)) {
        for (const s of obj.slots as Slot[])
          if (s?.start && s?.end) slots.push({ start: s.start, end: s.end });
      }
      if (r.tool === 'book_slot' && obj.booked === true && typeof obj.slot_start === 'string') {
        const end = typeof obj.slot_end === 'string' ? obj.slot_end : obj.slot_start;
        slots.push({ start: obj.slot_start, end: end as string });
      }
    }
  }
  return slots;
}

export type ToolStep = { tool: string; input: Record<string, unknown>; output: unknown };

export function stageAfterTurn(previous: string, steps: ToolStep[], replyOffersTimes: boolean): string {
  const parsed = (o: unknown) => {
    if (typeof o !== 'string') return Array.isArray(o) ? o[0] : o;
    try {
      const v = JSON.parse(o);
      return Array.isArray(v) ? v[0] : v;
    } catch {
      return null;
    }
  };
  // A hand-off wins over a booking made in the same turn: the person owns the conversation now.
  if (
    steps.some(
      (s) => s.tool === 'handoff' && (parsed(s.output) as { handed_off?: boolean })?.handed_off !== false,
    )
  )
    return 'handoff';
  if (
    steps.some((s) => s.tool === 'book_slot' && (parsed(s.output) as { booked?: boolean })?.booked === true)
  )
    return 'booked';
  if (previous === 'booked') return 'booked';
  if (replyOffersTimes && steps.some((s) => s.tool === 'check_availability')) return 'offering_slots';
  if (previous === 'offering_slots') return 'offering_slots';
  return 'qualifying';
}

// ---------------------------------------------------------------------------------------------------------
// When the agent gives no usable reply
// ---------------------------------------------------------------------------------------------------------

/** Words that say when suits ("Monday arvo", "tomorrow", "earliest you can do", "next week"). */
const WHEN =
  /\b(mon|monday|tue|tues|tuesday|wed|weds|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday|sun|sunday|today|tonight|tomorrow|morning|afternoon|arvo|evening|weekend|(this|next) week|asap|as soon as|earliest|soonest|first available|any ?time|whenever)\b|\b\d{1,2}(:\d{2})?\s?(am|pm)\b/;

/** Words that name a job the vertical's pack books, read from a customer's own text. */
const JOB_WORDS: Record<string, RegExp> = {
  plumbing:
    /\b(taps?|toilets?|cisterns?|drains?|blocked|block(age|ed)|leak\w*|drip\w*|pipes?|hot water|hws|heater|showers?|basins?|sinks?|gas|sewer\w*|burst|flush\w*|plumb\w*|gutters?|downpipes?|valves?|washers?|cartridges?|running|overflow\w*|clog\w*)\b/,
  dental:
    /\b(check-?ups?|clean(ing)?|scale and clean|new patient|first visit|consult\w*|dentist|dental|appointment|hygien\w*|teeth|tooth)\b/,
};

const PLACE_SUFFIX = /^(north|south|east|west|heights|park|hill|downs|vale)$/;
/** Words just before a place that rule it out: "not Coburg", "isn't in Coburg", "no longer at Coburg". */
const RULES_OUT =
  /\b(?:not|isn'?t|is not|wasn'?t|no longer|never)\s+(?:(?:actually|really|even)\s+)?(?:in\s+|at\s+)?$/;
/** Capitalised words after "in" or "at" that are not places ("in March", "at The ..."). */
const NOT_PLACES =
  /^(the|a|an|my|our|your|his|her|their|this|that|one|mon|monday|tue|tues|tuesday|wed|wednesday|thu|thur|thurs|thursday|fri|friday|sat|saturday|sun|sunday|jan|january|feb|february|mar|march|apr|april|may|jun|june|jul|july|aug|august|sep|sept|september|oct|october|nov|november|dec|december|i|im|it|its|work|home)$/;

/**
 * Where a customer's text says the job is, against the client's service area: `served` when it names a served
 * suburb or postcode ("I'm in Thornbury", "3058"; "Coburg North" is not "Coburg"), `elsewhere` when it names a
 * place that is not served ("in Werribee", a postcode the client does not cover) or names a served suburb only
 * to rule it out ("Werribee, not Coburg"), and null when it names no place. A place that is not served wins
 * over a served one, so a text that moves the job somewhere else is never read as in the area.
 */
export function placeIn(
  text: string,
  area: { suburbs?: string[]; postcodes?: string[] },
): 'served' | 'elsewhere' | null {
  // Punctuation is kept for the negation check, so "won't flush, Thornbury" does not rule Thornbury out.
  const said = normalise(text);
  const t = said.replace(/[^a-z0-9' ]/g, ' ');
  const served = (area.suburbs ?? []).map((x) => normalise(x).replace(/[^a-z0-9 ]/g, ' '));
  const codes = area.postcodes ?? [];
  let affirmed = false;
  let ruledOut = false;
  for (const name of served)
    for (const m of t.matchAll(new RegExp(`\\b${name}\\b( \\w+)?`, 'g'))) {
      const next = (m[1] ?? '').trim();
      if (PLACE_SUFFIX.test(next) && !served.includes(`${name} ${next}`)) continue;
      if (RULES_OUT.test(said.slice(0, m.index ?? 0))) ruledOut = true;
      else affirmed = true;
    }
  let elsewhere = false;
  for (const m of t.matchAll(/\b\d{4}\b/g)) {
    if (/^(19|20)\d\d$/.test(m[0])) continue;
    if (codes.includes(m[0])) affirmed = true;
    else elsewhere = true;
  }
  // A named place the area does not include: a capitalised word after "in" or "at" ("in Werribee").
  for (const m of String(text ?? '').matchAll(/\b(?:[Ii]n|[Aa]t)\s+([A-Z][a-z']+(?:\s+[A-Z][a-z']+)?)/g)) {
    const place = normalise(String(m[1])).replace(/[^a-z0-9 ]/g, ' ');
    const first = place.split(' ')[0] ?? '';
    if (NOT_PLACES.test(first) || served.includes(place)) continue;
    if (
      served.some((name) => place.startsWith(`${name} `) && !PLACE_SUFFIX.test(place.slice(name.length + 1)))
    )
      continue;
    elsewhere = true;
  }
  if (elsewhere) return 'elsewhere';
  if (affirmed) return 'served';
  return ruledOut ? 'elsewhere' : null;
}

/**
 * Whether a conversation is a booking the agent may offer times for, by the same rules the prompt packs give
 * the agent before it looks up the calendar: the job is known, the customer has said roughly when suits, and for
 * plumbing the suburb is one the client serves (dental never turns anyone away for their suburb). The stored
 * fields (and this turn's draft) decide; where they say nothing yet, the customer's own text can show the job (a
 * word for one), a served suburb and when suits, so a first text that has them all qualifies. A suburb stored as
 * outside the area is never overridden, and a text that puts the job elsewhere (placeIn) overrides a served one.
 * `missing` names what is not known.
 */
export function qualifiedToBook(
  vertical: string,
  fields: Fields,
  customerText: string,
  area: { suburbs?: string[]; postcodes?: string[] } = {},
): { ok: boolean; missing: string[] } {
  const text = normalise(customerText);
  const missing: string[] = [];
  if (!fields.job_type && !(JOB_WORDS[vertical] ?? JOB_WORDS.plumbing)?.test(text)) missing.push('job_type');
  // The customer's own words that put the job outside the area overrule a served suburb stored earlier.
  const place = placeIn(customerText, area);
  const served =
    place === 'elsewhere' ? false : (fields.in_service_area ?? (place === 'served' || undefined));
  if (vertical !== 'dental' && served !== true) missing.push('service_area');
  if (!fields.preferred_time && !WHEN.test(text)) missing.push('preferred_time');
  return { ok: missing.length === 0, missing };
}

/** Hand-off reasons that mean a person is needed, whatever else the turn did. */
const ESCALATIONS = ['asked_for_person', 'complaint', 'possible_emergency', 'out_of_area'];

/** The first of a turn's hand-off reasons (made or refused) that needs a person, or null. */
export function escalationIn(reasons: unknown[]): string | null {
  return (reasons.map((r) => String(r ?? '').trim()).find((r) => ESCALATIONS.includes(r)) as string) ?? null;
}

const ASKS_FOR_PERSON =
  /\b(speak|talk|chat) (to|with) (a |an |the |your )?(real |actual )?(person|human|someone|somebody|plumber|manager|owner|boss|dentist|receptionist|office|front desk)\b|\b(real|actual) (person|human)\b|\b(call|ring|phone) me( back)?\b|\bcan (someone|somebody|you) (call|ring|phone)\b/;
const COMPLAINS =
  /\b(complain\w*|complaint|not happy|unhappy|disgusted|furious|terrible service|useless|rip-?off|ripped off|refund)\b/;

/** What the customer's own message asks a person for, read without the model: a person, or a complaint. */
export function escalationInText(text: string): string | null {
  const t = normalise(text);
  if (ASKS_FOR_PERSON.test(t)) return 'asked_for_person';
  if (COMPLAINS.test(t)) return 'complaint';
  return null;
}

/** What one agent turn left behind, read when it ended without a reply that can be sent. */
export type TurnFacts = {
  vertical: string;
  /** Stored fields merged with what this turn's draft learnt (the service area worked out from config). */
  fields: Fields;
  /** The client's service area, for a suburb the customer's text names. */
  serviceArea: { suburbs?: string[]; postcodes?: string[] };
  customerText: string;
  /** The conversation's stage now, after this turn's tool calls. */
  stage: string;
  /** A hand-off this turn's model asked for with a reason that needs a person, made or refused. */
  escalation: string | null;
  /** The booking this turn confirmed, if any. */
  bookedThisTurn: Slot | null;
  /** A live booking the conversation already had before this turn. */
  earlierBooking: boolean;
  /** The customer was offered slots and this message answers them without turning them down or asking for
   *  other times (it picks one, agrees, or asks about them): a person follows it up, not a new offer. */
  answersOffer: boolean;
  /** This turn's latest successful calendar answer (empty slots included), or null if there was none. */
  answer: { slots: Slot[] } | null;
};

export type FallbackPlan =
  | { action: 'handed_off' }
  | { action: 'confirm_booking'; booking: Slot }
  | { action: 'offer_slots'; slots: Slot[] }
  | { action: 'handoff'; reason: string; why: string };

/**
 * What a turn that ended without a usable reply sends instead (its model errored or ran to the tool-call cap,
 * or its draft and the rewrite both failed the checks). In order:
 *   handed_off       the turn already handed the conversation to a person: tell the customer they will call
 *   handoff          a person is needed: the model asked for one (a person, a complaint, a possible emergency,
 *                    out of area), or the customer's message asks for a person or complains
 *   confirm_booking  the turn booked the job: confirm the booking, and the conversation stays booked
 *   handoff          anything else that is not a qualified booking in progress, a conversation that is
 *                    already booked, a reply to an offer that does not decline it (a pick the model did not
 *                    book, a "yes", a question about it), or a turn whose latest calendar answer is empty
 *   offer_slots      otherwise: the calendar answer, for slotsToOffer to choose from
 * A slot offer is the only one of these the model's tool calls alone can lead to, and only for a conversation
 * the rules in qualifiedToBook would let the agent book.
 */
export function planFallback(f: TurnFacts): FallbackPlan {
  if (f.stage === 'handoff' || f.stage === 'emergency') return { action: 'handed_off' };
  const escalation = f.escalation ?? escalationInText(f.customerText);
  if (escalation) return { action: 'handoff', reason: escalation, why: 'escalation_requested' };
  if (f.bookedThisTurn) return { action: 'confirm_booking', booking: f.bookedThisTurn };
  const handoff = (why: string) => ({ action: 'handoff' as const, reason: 'reply_failed_checks', why });
  if (f.fields.urgency === 'emergency')
    return { action: 'handoff', reason: 'possible_emergency', why: 'urgent' };
  if (f.earlierBooking) return handoff('already_booked');
  if (f.answersOffer) return handoff('answers_offer');
  const qualified = qualifiedToBook(f.vertical, f.fields, f.customerText, f.serviceArea);
  if (!qualified.ok) return handoff(`not_qualified: ${qualified.missing.join(', ')}`);
  if (!f.answer) return handoff('no_calendar_answer');
  if (!f.answer.slots.length) return handoff('no_free_slots');
  return { action: 'offer_slots', slots: f.answer.slots };
}

// ---------------------------------------------------------------------------------------------------------
// Hand-off requests
// ---------------------------------------------------------------------------------------------------------

/** What a hand-off summary says a person is needed for, beyond the booking itself. */
const NEEDS_A_PERSON =
  /\b(chang\w*|cancel\w*|reschedul\w*|rearrang\w*|move (it|the|their|his|her)|quote|question\w*|asks?|asked|asking|wants?|would like|speak|talk|call (them|him|her|back)|call-?back|ring (them|him|her|back)|discuss|complain\w*|upset|unhappy|commercial|strata|renovation|clinical|cost of|price of|not on the (price )?list|outside (our|the) area)\b/;

/**
 * A hand-off creates a CRM task a person acts on, so it needs a real summary. Models occasionally fire the tool
 * with a stub ("placeholder") while still working out the booking, or with a note of the booking right after
 * making it; neither must end the conversation. In the turn that has just booked the job (`bookedThisTurn`), a
 * hand-off for a person, a complaint, a possible emergency or an out-of-area job goes ahead; book_by_phone does
 * not (it is booked); any other reason must say what the person is needed for (a change or cancellation, a
 * question the agent cannot answer, a commercial job), not just record the booking.
 */
export function checkHandoff(
  reason: string,
  summary: string,
  bookedThisTurn = false,
): { ok: boolean; problem: string | null } {
  const s = String(summary ?? '').trim();
  if (s.length < 25) return { ok: false, problem: 'summary_too_short' };
  if (/\b(placeholder|todo|tbd|lorem|n\/a|test summary)\b/i.test(s))
    return { ok: false, problem: 'summary_is_placeholder' };
  const r = String(reason ?? '').trim();
  if (!r) return { ok: false, problem: 'reason_missing' };
  if (
    bookedThisTurn &&
    !ESCALATIONS.includes(r) &&
    (r === 'book_by_phone' || !NEEDS_A_PERSON.test(normalise(s)))
  )
    return { ok: false, problem: 'already_booked' };
  return { ok: true, problem: null };
}

/** What the handoff tool tells the model when it refuses. */
export function handoffRefusal(problem: string | null): string {
  if (problem === 'already_booked')
    return 'This job was booked in this reply: tell the customer the booking. Hand off only if they need a person for something else, and say what in the summary (a change or cancellation, a question you cannot answer, a complaint, something urgent).';
  if (problem === 'already_handed_off')
    return 'This conversation is already with the team: tell the customer someone will call, and stop.';
  return 'Write one or two real sentences for the team (who, what job, where, when suits), or carry on helping without a hand-off.';
}
