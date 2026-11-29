// GoHighLevel calendars: free slots on the service calendar, and booking one of them.
import { ids, nowFor, type TenantState, table } from '../core.js';
import type { RouteDef } from '../mount.js';
import { isoInZone, partsIn, zonedInstant } from '../time.js';
import {
  badLocation,
  doc,
  GHL_BASELINE,
  locationOf,
  type Rec,
  requireFields,
  unprocessable,
} from './account.js';

function slotTaken(t: TenantState, calendarId: string, start: Date, end: Date): boolean {
  for (const a of table(t, 'ghl', 'appointment').values()) {
    if (a.calendarId !== calendarId || a.appointmentStatus === 'cancelled') continue;
    const s = new Date(String(a.startTime)).getTime();
    const e = new Date(String(a.endTime)).getTime();
    if (s < end.getTime() && start.getTime() < e) return true;
  }
  return false;
}

export function freeSlots(t: TenantState, calendarId: string, from: Date, to: Date, tz?: string) {
  const cal = GHL_BASELINE.calendar;
  const zone = tz || cal.timezone;
  const earliest = nowFor(t).getTime() + cal.min_notice_minutes * 60_000;
  const out: Record<string, { slots: string[] }> = {};
  const [fh = 7, fm = 0] = cal.first_slot.split(':').map(Number);
  const [lh = 15, lm = 0] = cal.last_slot_start.split(':').map(Number);
  // Step in 6-hour increments and visit each local date once, so 23- and 25-hour DST days are not skipped.
  const visited = new Set<string>();
  for (let at = from.getTime() - 86_400_000; at <= to.getTime() + 86_400_000; at += 6 * 3_600_000) {
    const local = partsIn(new Date(at), cal.timezone);
    if (visited.has(local.date)) continue;
    visited.add(local.date);
    if (!cal.days.includes(local.weekday)) continue;
    for (let m = fh * 60 + fm; m <= lh * 60 + lm; m += cal.slot_minutes) {
      const hhmm = `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00`;
      const start = zonedInstant(local.date, hhmm, cal.timezone);
      const end = new Date(start.getTime() + cal.slot_minutes * 60_000);
      if (start < from || start > to || start.getTime() < earliest) continue;
      if (slotTaken(t, calendarId, start, end)) continue;
      const key = partsIn(start, zone).date;
      out[key] ??= { slots: [] };
      if (!out[key].slots.includes(isoInZone(start, zone))) out[key].slots.push(isoInZone(start, zone));
    }
  }
  return out;
}

export const calendarRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/calendars/{calendarId}/free-slots',
    summary: 'Free slots by date (startDate/endDate in epoch ms, max 31 days)',
    doc: doc('calendars', 'get-slots'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      if (x.params.calendarId !== GHL_BASELINE.calendar.id) return x.error(400, 'Calendar not found');
      const s = Number(x.query.get('startDate'));
      const e = Number(x.query.get('endDate'));
      if (!Number.isFinite(s) || !Number.isFinite(e) || !s || !e) {
        return unprocessable(x, ['startDate must be a number', 'endDate must be a number']);
      }
      if (e < s) return x.error(400, 'endDate must be after startDate');
      if (e - s > 31 * 86_400_000) return x.error(400, 'The date range cannot exceed 31 days');
      const tz = x.query.get('timezone') ?? undefined;
      if (tz) {
        try {
          new Intl.DateTimeFormat('en', { timeZone: tz });
        } catch {
          return x.error(400, `Invalid timezone ${tz}`);
        }
      }
      return x.c.json(freeSlots(x.tenant, String(x.params.calendarId), new Date(s), new Date(e), tz));
    },
  },
  {
    method: 'POST',
    path: '/calendars/events/appointments',
    summary: 'Book an appointment (rejects a slot that is no longer free)',
    doc: doc('calendars', 'create-appointment'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const bad =
        requireFields(x, ['calendarId', 'locationId', 'contactId', 'startTime']) ??
        badLocation(x, locationOf(x));
      if (bad) return bad;
      const b = x.body;
      const cal = GHL_BASELINE.calendar;
      if (b.calendarId !== cal.id) return x.error(400, 'Calendar not found');
      if (!table(x.tenant, 'ghl', 'contact').has(String(b.contactId)))
        return x.error(400, 'Contact not found');
      const start = new Date(String(b.startTime));
      if (Number.isNaN(start.getTime()))
        return unprocessable(x, ['startTime must be a valid ISO 8601 date string']);
      const end = b.endTime
        ? new Date(String(b.endTime))
        : new Date(start.getTime() + cal.slot_minutes * 60_000);
      if (b.ignoreFreeSlotValidation !== true) {
        const free = freeSlots(
          x.tenant,
          cal.id,
          new Date(start.getTime() - 60_000),
          new Date(start.getTime() + 60_000),
        );
        const offered = Object.values(free).some((d) =>
          d.slots.some((s) => new Date(s).getTime() === start.getTime()),
        );
        if (!offered) return x.error(400, 'The slot you have selected is no longer available.');
      }
      const appt: Rec = {
        id: ids.ghl(),
        calendarId: b.calendarId,
        locationId: b.locationId,
        contactId: b.contactId,
        startTime: isoInZone(start, cal.timezone),
        endTime: isoInZone(end, cal.timezone),
        title: b.title ?? 'Service visit',
        meetingLocationType: b.meetingLocationType ?? 'address',
        appointmentStatus: b.appointmentStatus ?? 'confirmed',
        assignedUserId: b.assignedUserId ?? cal.assigned_user_id,
        address: b.address ?? null,
        isRecurring: false,
        dateAdded: x.now.toISOString(),
      };
      table(x.tenant, 'ghl', 'appointment').set(String(appt.id), appt);
      return x.c.json(appt);
    },
  },
  {
    method: 'GET',
    path: '/calendars/events/appointments/{eventId}',
    summary: 'Get an appointment',
    doc: doc('calendars', 'get-appointment'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const a = table(x.tenant, 'ghl', 'appointment').get(String(x.params.eventId));
      return a ? x.c.json({ event: a }) : x.error(400, 'Appointment not found');
    },
  },
];
