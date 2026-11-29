// The GoHighLevel demo sub-account (location) the mock serves, and the request checks its routes share.
import type { MockCtx } from '../mount.js';

export const GHL_BASE = 'https://services.leadconnectorhq.com';
export const doc = (app: string, op: string) => `https://marketplace.gohighlevel.com/docs/ghl/${app}/${op}`;

export type Rec = Record<string, unknown>;

export const GHL_BASELINE = {
  location: {
    id: 'loc-stringybark-demo',
    name: 'Stringybark Plumbing & Gas',
    timezone: 'Australia/Melbourne',
  },
  users: [
    { id: 'usr-stringybark-dan', name: 'Dan (on call)', role: 'on_call' },
    { id: 'usr-stringybark-office', name: 'Office', role: 'office' },
  ],
  pipeline: {
    id: 'pipe-stringybark-jobs',
    name: 'Jobs',
    stages: [
      { id: 'stg-stringybark-new', name: 'New enquiry', position: 0 },
      { id: 'stg-stringybark-qualified', name: 'Qualified', position: 1 },
      { id: 'stg-stringybark-booked', name: 'Booked', position: 2 },
      { id: 'stg-stringybark-quoted', name: 'Quoted', position: 3 },
      { id: 'stg-stringybark-completed', name: 'Job completed', position: 4 },
    ],
  },
  calendar: {
    id: 'cal-stringybark-service',
    name: 'Service visits',
    timezone: 'Australia/Melbourne',
    days: ['mon', 'tue', 'wed', 'thu', 'fri'],
    first_slot: '07:00',
    last_slot_start: '15:00',
    slot_minutes: 120,
    min_notice_minutes: 120,
    assigned_user_id: 'usr-stringybark-dan',
  },
};

export const unprocessable = (x: MockCtx, messages: string[]) =>
  x.c.json({ statusCode: 422, message: messages, error: 'Unprocessable Entity' }, 422);

export function requireFields(x: MockCtx, fields: string[]): Response | undefined {
  const missing = fields.filter((f) => x.body[f] === undefined || x.body[f] === null || x.body[f] === '');
  if (x.body.__invalid_json) return x.error(400, 'Unexpected token in JSON body');
  return missing.length
    ? unprocessable(
        x,
        missing.map((f) => `${f} should not be empty`),
      )
    : undefined;
}

export const locationOf = (x: MockCtx) =>
  String(x.body.locationId ?? x.query.get('locationId') ?? x.query.get('location_id') ?? '');
export const badLocation = (x: MockCtx, loc: string) =>
  loc && loc !== GHL_BASELINE.location.id
    ? x.error(403, 'The token does not have access to this location')
    : undefined;

/** `assignedTo` is a GHL user id ("User Id to whom the task is assigned"); a display name is refused. */
export const badAssignee = (x: MockCtx, value: unknown) =>
  value === undefined || value === null || value === ''
    ? undefined
    : GHL_BASELINE.users.some((u) => u.id === value)
      ? undefined
      : unprocessable(x, [
          `assignedTo must be the id of a user in this location (got ${JSON.stringify(value)})`,
        ]);
