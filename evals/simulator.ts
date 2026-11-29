// The three agent tools: their definitions as the n8n Agent sends them, and in-process simulations of what
// the tool workflows return. The calendar is generated from a fixed weekly pattern per vertical, so a
// recorded run replays exactly. Nothing here touches n8n, the vendor mocks or the database.
import { checkHandoff, handoffRefusal } from '../src/code-nodes/agent-turn.js';
import {
  isFreeStart,
  isoInZone,
  localDate,
  planSlotQuery,
  shapeFreeSlots,
} from '../src/code-nodes/calendar.js';
import type { EvalClient } from './inputs.js';

// ---- tool definitions (part of every agent request; property order is part of the recorded hash) ----------
const str = (description: string) => ({ type: 'string', description });
const schema = (props: Record<string, unknown>, required: string[]) => ({
  type: 'object',
  properties: props,
  required,
  additionalProperties: false,
  $schema: 'http://json-schema.org/draft-07/schema#',
});
export const TOOLS = [
  {
    name: 'handoff',
    description:
      'Hand the conversation to a person at the business, who will call the customer back. Use it for complaints, requests for a person, out-of-area suburbs, anything you cannot handle from your instructions, and anything that sounds urgent or dangerous.',
    input_schema: schema(
      {
        reason: str(
          'Short reason code: asked_for_person, complaint, out_of_area, possible_emergency, book_by_phone, other',
        ),
        summary: str('One or two sentences for the team: who, what job, where, when suits'),
      },
      ['reason', 'summary'],
    ),
  },
  {
    name: 'check_availability',
    description:
      'Look up free appointment slots in the business calendar between two dates. Returns the timezone and a list of slots, each with an exact start and end. Only ever offer slots from this list.',
    input_schema: schema(
      {
        date_from: str('First day to search, as YYYY-MM-DD'),
        date_to: str('Last day to search, as YYYY-MM-DD (at most 14 days after date_from)'),
      },
      ['date_from', 'date_to'],
    ),
  },
  {
    name: 'book_slot',
    description:
      "Book one of the slots returned by check_availability, once the customer has chosen it. Pass that slot's exact start and end. Returns booked=true with a booking_id, or booked=false with a reason (slot_taken, not_offered, already_booked, calendar_error).",
    input_schema: schema(
      {
        slot_end: str('Exact end of the chosen slot, copied from check_availability'),
        slot_start: str('Exact start of the chosen slot, copied from check_availability'),
      },
      ['slot_end', 'slot_start'],
    ),
  },
];

// ---- simulated calendar (what the GHL free-slots endpoint would return) -------------------------------------
const PATTERN = {
  plumbing: { days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'], hours: [7, 9, 11, 13, 15], minutes: 120 },
  dental: {
    days: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'],
    hours: [8, 9, 10, 11, 13, 14, 15],
    minutes: 60,
  },
};
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

function freeSlotsResponse(
  cfg: EvalClient,
  startMs: number,
  endMs: number,
  nowMs: number,
  taken: Set<number>,
) {
  const p = PATTERN[cfg.vertical];
  const out: Record<string, { slots: string[] }> = {};
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: cfg.timezone,
    weekday: 'short',
    hour: 'numeric',
    hourCycle: 'h23',
  });
  for (let ms = Math.ceil(startMs / HOUR_MS) * HOUR_MS; ms < endMs; ms += HOUR_MS) {
    const at = Object.fromEntries(parts.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
    const weekday = at.weekday ?? '';
    const hour = Number(at.hour);
    if (!p.days.includes(weekday) || !p.hours.includes(hour)) continue;
    if (weekday === 'Sat' && hour >= 12) continue;
    if (ms <= nowMs || taken.has(ms)) continue;
    const day = localDate(ms, cfg.timezone);
    out[day] ??= { slots: [] };
    out[day].slots.push(isoInZone(ms, cfg.timezone));
  }
  return out;
}

export type Booking = { start: string; end: string };
export type SimulatedTools = {
  run(name: string, input: Record<string, unknown>): unknown;
  /** The simulated calendar's booking for this conversation, if one was made. */
  booking(): Booking | null;
  /** A new customer text starts a turn (what "booked in this turn" counts from). */
  customerTurn(): void;
};

/** Tool simulations for one conversation. `empty` models a calendar with no free slots at all. */
export function simulatedTools(
  cfg: EvalClient,
  opts: { calendar: 'default' | 'empty'; nowMs: number },
): SimulatedTools {
  const { nowMs } = opts;
  const empty = opts.calendar === 'empty';
  const minutes = PATTERN[cfg.vertical].minutes;
  let booking: Booking | null = null;
  // As tool-handoff sees it: a confirmed booking made since the customer's latest text.
  let bookedThisTurn = false;

  const checkAvailability = (input: Record<string, unknown>) => {
    const q = planSlotQuery(String(input.date_from ?? ''), String(input.date_to ?? ''), cfg.timezone, nowMs);
    if (empty) return { timezone: cfg.timezone, slots: [], note: 'no_free_slots' };
    const taken = new Set(booking ? [Date.parse(booking.start)] : []);
    const slots = shapeFreeSlots(
      freeSlotsResponse(cfg, q.start_ms, q.end_ms, nowMs, taken),
      minutes,
      cfg.timezone,
    );
    return slots.length
      ? { timezone: cfg.timezone, slots }
      : { timezone: cfg.timezone, slots, note: 'no_free_slots' };
  };

  const bookSlot = (input: Record<string, unknown>) => {
    const notBooked = (reason: string) => ({
      booked: false,
      booking_id: null,
      slot_start: input.slot_start,
      reason,
    });
    const start = Date.parse(String(input.slot_start ?? ''));
    if (Number.isNaN(start)) return notBooked('not_offered');
    if (booking && Date.parse(booking.start) === start)
      return {
        booked: true,
        booking_id: 'bk-eval-1',
        slot_start: booking.start,
        slot_end: booking.end,
        reason: 'duplicate',
      };
    if (booking) return notBooked('already_booked');
    const day = freeSlotsResponse(cfg, start - DAY_MS, start + DAY_MS, nowMs, new Set());
    if (empty || !isFreeStart(day, String(input.slot_start))) return notBooked('not_offered');
    bookedThisTurn = true;
    booking = {
      start: isoInZone(start, cfg.timezone),
      end: isoInZone(start + minutes * 60_000, cfg.timezone),
    };
    return {
      booked: true,
      booking_id: 'bk-eval-1',
      slot_start: booking.start,
      slot_end: booking.end,
      reason: null,
    };
  };

  const handoff = (input: Record<string, unknown>) => {
    const check = checkHandoff(String(input.reason ?? ''), String(input.summary ?? ''), bookedThisTurn);
    if (!check.ok)
      return {
        handed_off: false,
        task_external_id: null,
        reason: check.problem,
        detail: handoffRefusal(check.problem),
      };
    return { handed_off: true, task_external_id: 'task-eval-1' };
  };

  return {
    run(name, input) {
      if (name === 'check_availability') return checkAvailability(input);
      if (name === 'book_slot') return bookSlot(input);
      if (name === 'handoff') return handoff(input);
      return { error: `unknown tool ${name}` };
    },
    booking: () => booking,
    customerTurn: () => {
      bookedThisTurn = false;
    },
  };
}
