// Wall-clock and timestamp formats the mocks answer in: zoned ISO 8601 (GoHighLevel slots), account-local SQL
// stamps (ServiceM8) and RFC 2822 (Twilio). DST-safe for the hours a business is open.

// Building an Intl.DateTimeFormat is far slower than using one, and a week of free slots formats a few hundred
// instants, so each zone's two formatters are made once.
const offsetFormats = new Map<string, Intl.DateTimeFormat>();
const partFormats = new Map<string, Intl.DateTimeFormat>();

function formatFor(
  cache: Map<string, Intl.DateTimeFormat>,
  timeZone: string,
  make: () => Intl.DateTimeFormat,
) {
  let format = cache.get(timeZone);
  if (!format) {
    format = make();
    cache.set(timeZone, format);
  }
  return format;
}

/** "GMT+11:00" style offset of an IANA zone at an instant, as "+11:00". */
function offsetOf(at: Date, timeZone: string): string {
  const format = formatFor(
    offsetFormats,
    timeZone,
    () => new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' }),
  );
  const name = format.formatToParts(at).find((p) => p.type === 'timeZoneName')?.value ?? 'GMT';
  const m = /GMT([+-]\d{2}):?(\d{2})?/.exec(name);
  return m ? `${m[1]}:${m[2] ?? '00'}` : '+00:00';
}

/** Wall-clock parts of an instant in an IANA zone. */
export function partsIn(at: Date, timeZone: string) {
  const format = formatFor(
    partFormats,
    timeZone,
    () =>
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
      }),
  );
  const parts = Object.fromEntries(format.formatToParts(at).map((p) => [p.type, p.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    weekday: String(parts.weekday).toLowerCase().slice(0, 3),
  };
}

/** ISO 8601 with the zone's offset, e.g. 2026-12-02T09:00:00+11:00 (GoHighLevel slot format). */
export function isoInZone(at: Date, timeZone: string): string {
  const p = partsIn(at, timeZone);
  return `${p.date}T${p.time}${offsetOf(at, timeZone)}`;
}

/** The instant of a wall-clock time in an IANA zone (DST-safe for the hours a business is open). */
export function zonedInstant(date: string, time: string, timeZone: string): Date {
  const guess = new Date(`${date}T${time}Z`);
  const off = offsetOf(guess, timeZone);
  const first = new Date(`${date}T${time}${off}`);
  const off2 = offsetOf(first, timeZone);
  return off2 === off ? first : new Date(`${date}T${time}${off2}`);
}

/** "YYYY-MM-DD HH:MM:SS" in a zone (ServiceM8 record timestamps are account-local; webhooks are UTC). */
export function sqlStamp(at: Date, timeZone = 'UTC'): string {
  const p = partsIn(at, timeZone);
  return `${p.date} ${p.time}`;
}

/** RFC 2822 date in UTC, e.g. "Tue, 01 Dec 2026 10:00:00 +0000" (Twilio's date format). */
export function rfc2822(at: Date): string {
  return at.toUTCString().replace('GMT', '+0000');
}
