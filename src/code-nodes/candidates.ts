// Reactivation candidates as campaign-reactivation-enqueue reads them, from ServiceM8 records or a client's CSV
// export: the same cleaning for both sources, so the eligibility gates compare like with like. The phone rule
// here is the campaign's own (Australian numbers only); toE164Au in phone.ts is the general one.
import { STATE_TIMEZONES } from './send-window.js';

/** A trimmed string, or null for a missing or blank value. */
export function blankToNull(value: unknown): string | null {
  return value === undefined || value === null || String(value).trim() === '' ? null : String(value).trim();
}

/** An Australian number in E.164 ('+61...', '0X...' or '61...', punctuation ignored), else null. */
export function candidatePhone(raw: unknown): string | null {
  const d = String(raw || '').replace(/[^0-9+]/g, '');
  if (/^\+61[0-9]{9}$/.test(d)) return d;
  if (/^0[2-478][0-9]{8}$/.test(d)) return `+61${d.slice(1)}`;
  if (/^61[0-9]{9}$/.test(d)) return `+${d}`;
  return null;
}

/** The recipient's timezone from their state. Broken Hill (2880) is in NSW but keeps South Australian time. */
export function candidateTimezone(state: string | null | undefined, postcode: unknown): string | null {
  return postcode === '2880'
    ? 'Australia/Broken_Hill'
    : (STATE_TIMEZONES[(state || '').toUpperCase()] ?? null);
}

const JOB_SUMMARIES: Array<[RegExp, string]> = [
  [/hot water|hws/i, 'hot water system'],
  [/drain|sewer/i, 'blocked drain'],
  [/tap|mixer/i, 'tap repair'],
  [/toilet|cistern/i, 'toilet'],
  [/gas heater/i, 'gas heater service'],
  [/rainwater|tank/i, 'rainwater pump'],
  [/bathroom/i, 'bathroom'],
  [/laundry/i, 'laundry plumbing'],
  [/water (line|main)|pipe/i, 'water pipe repair'],
];

/** A few words for the job in the message copy ("your hot water system"), from its description. */
export function jobSummary(description: string | null | undefined): string {
  return (JOB_SUMMARIES.find(([re]) => re.test(description || '')) ?? [null, 'plumbing'])[1];
}

/** The month a local 'YYYY-MM-DD...' stamp falls in, in words ("March"). */
export function monthName(localStamp: unknown): string {
  return new Date(`${String(localStamp).slice(0, 10)}T12:00:00Z`).toLocaleString('en-AU', {
    month: 'long',
    timeZone: 'UTC',
  });
}
