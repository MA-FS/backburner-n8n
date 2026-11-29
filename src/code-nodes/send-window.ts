// Send windows in the recipient's own timezone.
//
// Quiet hours are client policy (not SMS law), but they are applied in the timezone of the person
// receiving the message, not the business. Queensland has no daylight saving, so a 9am send from Melbourne
// lands at 8am in Brisbane for half the year. An unknown timezone holds marketing sends instead of guessing.

export type Weekday = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export type SendWindow = { days: Weekday[]; start: string; end: string };

/** IANA timezone for each Australian state and territory (capital city zones). */
export const STATE_TIMEZONES: Record<string, string> = {
  NSW: 'Australia/Sydney',
  ACT: 'Australia/Sydney',
  VIC: 'Australia/Melbourne',
  TAS: 'Australia/Hobart',
  QLD: 'Australia/Brisbane',
  SA: 'Australia/Adelaide',
  NT: 'Australia/Darwin',
  WA: 'Australia/Perth',
};

/** The contact's own timezone if stored, else the one implied by their state, else null (unknown). */
export function recipientTimezone(contact: {
  timezone?: string | null;
  state?: string | null;
}): string | null {
  if (contact.timezone) return contact.timezone;
  if (contact.state && STATE_TIMEZONES[contact.state]) return STATE_TIMEZONES[contact.state] ?? null;
  return null;
}

const WEEKDAYS: Weekday[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export type LocalTime = { year: number; month: number; day: number; weekday: Weekday; minutes: number };

/** Wall-clock date, weekday and minutes since midnight of an instant in a timezone. */
export function localTime(at: Date, timezone: string): LocalTime {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const weekday = WEEKDAYS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] as Weekday;
  return { year, month, day, weekday, minutes: get('hour') * 60 + get('minute') };
}

function offsetMs(at: Date, timezone: string): number {
  const t = localTime(at, timezone);
  const asUtc = Date.UTC(t.year, t.month - 1, t.day, Math.floor(t.minutes / 60), t.minutes % 60);
  return asUtc - Math.floor(at.getTime() / 60000) * 60000;
}

/** The instant at which the wall clock in `timezone` shows the given date and time. */
export function zonedTimeToUtc(
  year: number,
  month: number,
  day: number,
  minutes: number,
  timezone: string,
): Date {
  const guess = Date.UTC(year, month - 1, day, Math.floor(minutes / 60), minutes % 60);
  let at = new Date(guess - offsetMs(new Date(guess), timezone));
  // A second pass settles instants near a daylight-saving change.
  at = new Date(guess - offsetMs(at, timezone));
  return at;
}

function hhmmToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
}

export type WindowCheck = {
  open: boolean;
  /** Next instant the window opens (ISO, UTC), or null when it is open now. */
  next_open_at: string | null;
  /** The recipient's local time, for the ledger. */
  local_time: string;
};

/** Is `now` inside the window (start inclusive, end exclusive) in `timezone`? If not, when does it open? */
export function checkSendWindow(now: Date | string, timezone: string, window: SendWindow): WindowCheck {
  const at = typeof now === 'string' ? new Date(now) : now;
  const local = localTime(at, timezone);
  const start = hhmmToMinutes(window.start);
  const end = hhmmToMinutes(window.end);
  const pad = (n: number) => String(n).padStart(2, '0');
  const localLabel = `${local.weekday} ${pad(Math.floor(local.minutes / 60))}:${pad(local.minutes % 60)} ${timezone}`;
  if (window.days.includes(local.weekday) && local.minutes >= start && local.minutes < end) {
    return { open: true, next_open_at: null, local_time: localLabel };
  }
  for (let offset = 0; offset <= 7; offset += 1) {
    const date = new Date(Date.UTC(local.year, local.month - 1, local.day + offset));
    const weekday = WEEKDAYS[date.getUTCDay()] as Weekday;
    if (!window.days.includes(weekday)) continue;
    if (offset === 0 && local.minutes >= start) continue;
    const opens = zonedTimeToUtc(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate(),
      start,
      timezone,
    );
    return { open: false, next_open_at: opens.toISOString(), local_time: localLabel };
  }
  return { open: false, next_open_at: null, local_time: localLabel };
}
