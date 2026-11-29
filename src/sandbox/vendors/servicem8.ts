// ServiceM8 REST API mock (https://api.servicem8.com/api_1.0), mounted at /vendors/servicem8.
// Shapes follow the official reference (developer.servicem8.com, OpenAPI per endpoint), checked 2026-11-28:
// bare JSON arrays for lists, `$filter` (eq/ne/gt/lt joined by `and`, max 10), cursor paging with
// `x-next-cursor`, `x-record-uuid` on create, `{errorCode, message}` errors, 180 req/min and 20,000/day.
import { ids, nowFor, onClockChange, onTenantInit, type TenantState, table } from './core.js';
import type { MockCtx, RouteDef, VendorDef } from './mount.js';
import { partsIn, sqlStamp, zonedInstant } from './time.js';

const ref = (slug: string) => `https://developer.servicem8.com/reference/${slug}`;
export const SERVICEM8_API_KEY = process.env.SERVICEM8_API_KEY ?? 'smk-local-demo-key';
export const SERVICEM8_OAUTH_CLIENT = {
  client_id: process.env.SERVICEM8_CLIENT_ID ?? 'servicem8-local-app-id',
  client_secret: process.env.SERVICEM8_CLIENT_SECRET ?? 'servicem8-local-app-secret',
};
/** ServiceM8 account timezone for the demo plumbing business (record timestamps are account-local). */
export const SERVICEM8_TZ = 'Australia/Melbourne';

type Rec = Record<string, unknown>;

export const SERVICEM8_BASELINE = {
  staff: [
    {
      uuid: '7b3c6a10-1f2e-4c1a-9e51-5a0c00000001',
      first: 'Dan',
      last: 'Morrow',
      job_title: 'Licensed plumber (on call)',
      mobile: '0491570313',
    },
    {
      uuid: '7b3c6a10-1f2e-4c1a-9e51-5a0c00000002',
      first: 'Priya',
      last: 'Nair',
      job_title: 'Licensed plumber and gasfitter',
      mobile: '',
    },
    {
      uuid: '7b3c6a10-1f2e-4c1a-9e51-5a0c00000003',
      first: 'Tom',
      last: 'Ellery',
      job_title: 'Apprentice plumber',
      mobile: '',
    },
  ],
  /** Hours each staff member is bookable per business day (for utilisation). */
  staff_hours_per_day: 8,
  /** Baseline booked load: hours per staff member per business day over the next 10 business days. */
  baseline_booked_hours: 4,
};

const nowStamp = (t: TenantState) => sqlStamp(nowFor(t), SERVICEM8_TZ);

function baseRecord(t: TenantState, extra: Rec): Rec {
  return { uuid: ids.uuid(), active: 1, edit_date: nowStamp(t), ...extra };
}

/** Scheduled bookings (JobActivity, activity_was_scheduled = 1) for the next 10 business days. */
function seedSchedule(t: TenantState) {
  if (t.meta['sm8:pack_schedule']) return;
  const acts = table(t, 'servicem8', 'jobactivity');
  for (const [k, a] of acts) if (a.__baseline) acts.delete(k);
  const jobs = table(t, 'servicem8', 'job');
  for (const [k, j] of jobs) if (j.__baseline) jobs.delete(k);
  const companies = table(t, 'servicem8', 'company');
  let company = [...companies.values()].find((c) => c.__baseline);
  if (!company) {
    company = baseRecord(t, { name: 'Booked work (synthetic)', is_individual: 0, __baseline: true });
    companies.set(String(company.uuid), company);
  }
  let day = nowFor(t);
  let added = 0;
  while (added < 10) {
    day = new Date(day.getTime() + 86_400_000);
    const local = partsIn(day, SERVICEM8_TZ);
    if (local.weekday === 'sat' || local.weekday === 'sun') continue;
    added += 1;
    for (const s of SERVICEM8_BASELINE.staff) {
      const job = baseRecord(t, {
        status: 'Work Order',
        company_uuid: company.uuid,
        job_address: 'Synthetic booked job, Brunswick VIC 3056',
        job_description: 'Booked maintenance visit (synthetic)',
        date: local.date,
        work_order_date: `${local.date} 08:00:00`,
        __baseline: true,
      });
      jobs.set(String(job.uuid), job);
      const start = zonedInstant(local.date, '08:00:00', SERVICEM8_TZ);
      const hours = t.meta['sm8:booked_hours'] ?? SERVICEM8_BASELINE.baseline_booked_hours;
      const end = new Date(start.getTime() + hours * 3_600_000);
      const act = baseRecord(t, {
        job_uuid: job.uuid,
        staff_uuid: s.uuid,
        start_date: sqlStamp(start, SERVICEM8_TZ),
        end_date: sqlStamp(end, SERVICEM8_TZ),
        activity_was_scheduled: '1',
        activity_was_recorded: '0',
        activity_was_automated: '0',
        __baseline: true,
      });
      acts.set(String(act.uuid), act);
    }
  }
}

onTenantInit((t) => {
  const staff = table(t, 'servicem8', 'staff');
  for (const s of SERVICEM8_BASELINE.staff)
    staff.set(s.uuid, { ...s, email: '', active: 1, hide_from_schedule: 0, edit_date: nowStamp(t) });
  seedSchedule(t);
});
onClockChange(seedSchedule);

/**
 * A seed pack that brings its own staff and bookings replaces the built-in baseline schedule (staff, booked
 * jobs and their activities), so capacity is computed from the pack's week alone.
 */
export function usePackSchedule(t: TenantState) {
  t.meta['sm8:pack_schedule'] = true;
  for (const object of ['staff', 'jobactivity', 'job', 'company']) {
    const tbl = table(t, 'servicem8', object);
    for (const [k, r] of tbl)
      if (r.__baseline || (object === 'staff' && SERVICEM8_BASELINE.staff.some((s) => s.uuid === k)))
        tbl.delete(k);
  }
}

/** Re-derives the baseline schedule with a different booked load (the busy-week seed pack). */
export function setBookedHours(t: TenantState, hours: number) {
  t.meta['sm8:booked_hours'] = Math.min(Math.max(hours, 0), SERVICEM8_BASELINE.staff_hours_per_day);
  seedSchedule(t);
}

// ---- $filter, cursor paging, views -------------------------------------------------------------------------

type Condition = { field: string; op: 'eq' | 'ne' | 'gt' | 'lt'; value: string | number };

function parseFilter(expr: string): Condition[] | { error: string } {
  const parts = expr
    .split(/\s+and\s+/i)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 10) {
    return {
      error:
        'Maximum of 10 filter conditions allowed. Please reduce the number of conditions or use multiple requests.',
    };
  }
  const out: Condition[] = [];
  for (const p of parts) {
    const m = /^([a-z_][a-z0-9_]*)\s+(eq|ne|gt|lt|ge|le)\s+(?:'((?:[^']|'')*)'|(-?\d+(?:\.\d+)?))$/i.exec(p);
    if (!m) return { error: 'Invalid Record Filter Specified' };
    const op = (m[2] as string).toLowerCase();
    if (op === 'ge' || op === 'le') return { error: 'Invalid Record Filter Specified' };
    const raw = m[3] ?? m[4] ?? '';
    if (raw.length > 255) return { error: 'Invalid Record Filter Specified' };
    out.push({
      field: m[1] as string,
      op: op as Condition['op'],
      value: m[3] !== undefined ? raw.replaceAll("''", "'") : Number(raw),
    });
  }
  return out;
}

function test(rec: Rec, c: Condition): boolean {
  const got = rec[c.field];
  const numeric = typeof c.value === 'number';
  const a = numeric ? Number(got) : String(got ?? '');
  const b = c.value;
  switch (c.op) {
    case 'eq':
      return a === b;
    case 'ne':
      return a !== b;
    case 'gt':
      return a > b;
    case 'lt':
      return a < b;
  }
}

/** Public view of a record (internal bookkeeping keys start with "__"). */
export const view = (r: Rec): Rec =>
  Object.fromEntries(Object.entries(r).filter(([k]) => !k.startsWith('__')));

function list(x: MockCtx, object: string, fields: readonly string[]): Response {
  let rows = [...table(x.tenant, 'servicem8', object).values()];
  const filter = x.query.get('$filter');
  if (filter) {
    const parsed = parseFilter(filter);
    if ('error' in parsed) return x.error(400, parsed.error);
    const unknown = parsed.find((c) => !fields.includes(c.field));
    if (unknown) return x.error(400, 'Invalid Record Filter Specified');
    rows = rows.filter((r) => parsed.every((c) => test(r, c)));
  }
  const topRaw = x.query.get('$top');
  const top = topRaw && /^\d+$/.test(topRaw) ? Number(topRaw) : undefined;
  const cursor = x.query.get('cursor');
  const sort = x.query.get('$sort');
  if (sort && cursor) return x.error(400, '$sort cannot be combined with cursor');
  if (sort) {
    const [field = 'edit_date', dir = 'asc'] = sort.trim().split(/\s+/);
    rows.sort(
      (a, b) =>
        String(a[field] ?? '').localeCompare(String(b[field] ?? '')) *
        (dir.toLowerCase() === 'desc' ? -1 : 1),
    );
  }
  if (cursor) {
    const pageSize = top && top >= 1 && top <= 999 ? top : 1000;
    let start = 0;
    if (cursor !== '-1') {
      const idx = rows.findIndex((r) => r.uuid === cursor);
      if (idx < 0) return x.error(400, 'Invalid cursor');
      start = idx;
    }
    const page = rows.slice(start, start + pageSize);
    const next = rows[start + pageSize];
    if (next) x.c.header('x-next-cursor', String(next.uuid));
    return x.c.json(page.map(view));
  }
  return x.c.json((top && top > 0 ? rows.slice(0, top) : rows).map(view));
}

function get(x: MockCtx, object: string): Response {
  const rec = table(x.tenant, 'servicem8', object).get(String(x.params.uuid));
  return rec
    ? x.c.json(view(rec))
    : x.error(404, 'Resource not found. The requested record does not exist or has been deleted.');
}

const JOB_FIELDS = [
  'uuid',
  'active',
  'edit_date',
  'status',
  'company_uuid',
  'date',
  'job_address',
  'billing_address',
  'job_description',
  'work_done_description',
  'generated_job_id',
  'quote_date',
  'quote_sent',
  'quote_sent_stamp',
  'work_order_date',
  'completion_date',
  'unsuccessful_date',
  'total_invoice_amount',
  'payment_received',
  'payment_received_stamp',
  'payment_date',
  'invoice_sent',
  'invoice_sent_stamp',
  'category_uuid',
  'badges',
  'geo_postcode',
  'geo_state',
  'geo_city',
] as const;
const COMPANY_FIELDS = [
  'uuid',
  'active',
  'edit_date',
  'name',
  'is_individual',
  'address',
  'address_city',
  'address_state',
  'address_postcode',
  'parent_company_uuid',
] as const;
const CONTACT_FIELDS = [
  'uuid',
  'active',
  'edit_date',
  'company_uuid',
  'first',
  'last',
  'phone',
  'mobile',
  'email',
  'type',
  'is_primary_contact',
] as const;
/** Job contacts: the people attached to a job (type JOB, BILLING, PROPERTY_MANAGER, ...). */
const JOB_CONTACT_FIELDS = [
  'uuid',
  'active',
  'edit_date',
  'job_uuid',
  'first',
  'last',
  'phone',
  'mobile',
  'email',
  'type',
  'is_primary_contact',
] as const;
const ACTIVITY_FIELDS = [
  'uuid',
  'active',
  'edit_date',
  'job_uuid',
  'staff_uuid',
  'start_date',
  'end_date',
  'activity_was_scheduled',
  'activity_was_recorded',
  'activity_was_automated',
] as const;
const STAFF_FIELDS = [
  'uuid',
  'active',
  'edit_date',
  'first',
  'last',
  'email',
  'mobile',
  'job_title',
  'hide_from_schedule',
] as const;
const JOB_STATUSES = ['Quote', 'Work Order', 'Unsuccessful', 'Completed'];

// ---- routes -----------------------------------------------------------------------------------------------

const routes: RouteDef[] = [
  {
    method: 'POST',
    path: '/oauth/access_token',
    summary: 'OAuth 2.0 token endpoint (authorization_code, refresh_token; refresh tokens rotate)',
    doc: 'https://developer.servicem8.com/docs/authentication',
    public: true,
    handler: (x) => {
      const b = x.body;
      if (
        b.client_id !== SERVICEM8_OAUTH_CLIENT.client_id ||
        b.client_secret !== SERVICEM8_OAUTH_CLIENT.client_secret
      ) {
        return x.c.json({ error: 'invalid_client', error_description: 'Client authentication failed' }, 401);
      }
      x.tenant.meta['sm8:refresh'] ??= new Map();
      const refresh = x.tenant.meta['sm8:refresh'];
      if (b.grant_type === 'refresh_token') {
        const token = String(b.refresh_token ?? '');
        const valid =
          token === 'servicem8-local-refresh-token' ? !refresh.has(token) : refresh.get(token) === true;
        if (!valid)
          return x.c.json({ error: 'invalid_grant', error_description: 'Invalid refresh token' }, 400);
        refresh.set(token, false);
      } else if (b.grant_type !== 'authorization_code') {
        return x.c.json(
          { error: 'unsupported_grant_type', error_description: 'Use authorization_code or refresh_token' },
          400,
        );
      }
      const access = `sm8-at-${ids.uuid()}`;
      const next = `sm8-rt-${ids.uuid()}`;
      refresh.set(next, true);
      x.tenant.meta['sm8:access'] ??= new Map();
      x.tenant.meta['sm8:access'].set(access, Date.now() + 3_600_000);
      return x.c.json({
        access_token: access,
        expires_in: 3600,
        token_type: 'bearer',
        scope: 'read_jobs read_customers read_customer_contacts read_schedule read_staff',
        refresh_token: next,
      });
    },
  },
  {
    method: 'GET',
    path: '/api_1.0/job.json',
    summary: 'List jobs ($filter, cursor paging; quotes are jobs with status Quote)',
    doc: ref('listjobs'),
    limits: ['minute', 'day'],
    handler: (x) => list(x, 'job', JOB_FIELDS),
  },
  {
    method: 'POST',
    path: '/api_1.0/job.json',
    summary: 'Create a job (new uuid in the x-record-uuid header)',
    doc: ref('createjobs'),
    limits: ['minute', 'day'],
    handler: (x) => {
      if (x.body.__invalid_json) return x.error(400, 'Invalid JSON body');
      const status = String(x.body.status ?? 'Quote');
      if (!JOB_STATUSES.includes(status))
        return x.error(400, `Invalid status. Valid values are [${JOB_STATUSES.join(',')}]`);
      const uuid = typeof x.body.uuid === 'string' ? x.body.uuid : ids.uuid();
      const jobs = table(x.tenant, 'servicem8', 'job');
      const allowed = new Set<string>(JOB_FIELDS);
      const rec = baseRecord(x.tenant, { uuid, status, date: partsIn(x.now, SERVICEM8_TZ).date });
      for (const [k, v] of Object.entries(x.body)) if (allowed.has(k) && k !== 'edit_date') rec[k] = v;
      rec.generated_job_id = String(1000 + jobs.size + 1);
      jobs.set(uuid, rec);
      x.c.header('x-record-uuid', uuid);
      return x.c.json({ errorCode: 0, message: 'OK' });
    },
  },
  {
    method: 'GET',
    path: '/api_1.0/job/{uuid}.json',
    summary: 'Retrieve a job (the thin-webhook re-fetch)',
    doc: ref('getjobs'),
    limits: ['minute', 'day'],
    handler: (x) => get(x, 'job'),
  },
  {
    method: 'GET',
    path: '/api_1.0/company/{uuid}.json',
    summary: 'Retrieve a client (Company)',
    doc: ref('getclients'),
    limits: ['minute', 'day'],
    handler: (x) => get(x, 'company'),
  },
  {
    method: 'GET',
    path: '/api_1.0/company.json',
    summary: 'List clients ($filter)',
    doc: ref('listclients'),
    limits: ['minute', 'day'],
    handler: (x) => list(x, 'company', COMPANY_FIELDS),
  },
  {
    method: 'GET',
    path: '/api_1.0/companycontact.json',
    summary: "List a client's contacts (mobile, email, primary contact)",
    doc: ref('listcompanycontacts'),
    limits: ['minute', 'day'],
    handler: (x) => list(x, 'companycontact', CONTACT_FIELDS),
  },
  {
    method: 'GET',
    path: '/api_1.0/jobcontact.json',
    summary: "List a job's contacts (who to text or email about a quote)",
    doc: ref('listjobcontacts'),
    limits: ['minute', 'day'],
    handler: (x) => list(x, 'jobcontact', JOB_CONTACT_FIELDS),
  },
  {
    method: 'GET',
    path: '/api_1.0/jobactivity.json',
    summary: 'List job activities (scheduled bookings = activity_was_scheduled 1; used for capacity)',
    doc: ref('listjobactivities'),
    limits: ['minute', 'day'],
    handler: (x) => list(x, 'jobactivity', ACTIVITY_FIELDS),
  },
  {
    method: 'GET',
    path: '/api_1.0/staff.json',
    summary: 'List staff members (bookable capacity)',
    doc: ref('liststaffmembers'),
    limits: ['minute', 'day'],
    handler: (x) => list(x, 'staff', STAFF_FIELDS),
  },
  {
    method: 'POST',
    path: '/webhook_subscriptions/object',
    summary: 'Subscribe a callback URL to field changes on an object (thin webhooks)',
    doc: ref('post_object_webhook_subscription'),
    limits: ['minute', 'day'],
    handler: (x) => {
      const b = x.body;
      const objects = [
        'job',
        'jobactivity',
        'jobpayment',
        'note',
        'task',
        'material',
        'company',
        'attachment',
        'formresponse',
      ];
      if (!b.object || !b.callback_url || !b.fields)
        return x.c.json({ success: false, message: 'object, fields and callback_url are required' }, 400);
      if (!objects.includes(String(b.object).toLowerCase()))
        return x.c.json({ success: false, message: `Object ${b.object} does not support webhooks` }, 400);
      const subs = table(x.tenant, 'servicem8', 'webhook_subscription');
      const key = `${String(b.object).toLowerCase()}:${b.unique_id ?? ''}:${b.callback_url}`;
      subs.set(key, {
        type: 'object',
        object: String(b.object).toLowerCase(),
        callback_url: b.callback_url,
        fields: String(b.fields)
          .split(',')
          .map((f) => f.trim()),
        unique_id: b.unique_id ?? null,
        active: true,
        last_failure_reason: null,
        last_failure_at: null,
      });
      return x.c.json({ success: true });
    },
  },
];

/** The thin webhook body ServiceM8 POSTs when a subscribed field changes (UTC time, no values). */
export function servicem8WebhookBody(object: string, uuid: string, changed: string[], at: Date) {
  return {
    object,
    entry: [{ changed_fields: changed, time: sqlStamp(at, 'UTC'), uuid }],
    resource_url: `https://api.servicem8.com/api_1.0/${object}/${uuid}.json`,
  };
}

/** Booked utilisation over the next `days` business days (scheduled activity hours / staff capacity). */
export function bookedUtilisation(t: TenantState, days = 5): number {
  const from = nowFor(t);
  const dates: string[] = [];
  for (let d = from; dates.length < days; ) {
    d = new Date(d.getTime() + 86_400_000);
    const p = partsIn(d, SERVICEM8_TZ);
    if (p.weekday !== 'sat' && p.weekday !== 'sun') dates.push(p.date);
  }
  let booked = 0;
  for (const a of table(t, 'servicem8', 'jobactivity').values()) {
    if (Number(a.active) !== 1 || String(a.activity_was_scheduled) !== '1') continue;
    if (!dates.includes(String(a.start_date).slice(0, 10))) continue;
    booked +=
      (Date.parse(`${String(a.end_date).replace(' ', 'T')}Z`) -
        Date.parse(`${String(a.start_date).replace(' ', 'T')}Z`)) /
      3_600_000;
  }
  const schedulable = [...table(t, 'servicem8', 'staff').values()].filter(
    (s) => Number(s.active) === 1 && Number(s.hide_from_schedule ?? 0) !== 1,
  ).length;
  const capacity = Math.max(schedulable, 1) * SERVICEM8_BASELINE.staff_hours_per_day * days;
  return Math.round((booked / capacity) * 1000) / 1000;
}

export const servicem8: VendorDef = {
  id: 'servicem8',
  title: 'ServiceM8 REST API',
  baseUrl: 'https://api.servicem8.com',
  docs: 'https://developer.servicem8.com/docs/rest-overview',
  errorBody: (status, message) => {
    if (status === 401)
      return { errorCode: 401, message: 'Authentication failed. Please check your API key or OAuth token.' };
    if (status === 429)
      return { errorCode: 429, message: 'Number of allowed API requests per minute exceeded' };
    if (status === 404 && message === 'Not Found') {
      return {
        errorCode: 404,
        message: 'Resource not found. The requested record does not exist or has been deleted.',
      };
    }
    if (status >= 500 && message === 'Internal Server Error')
      return { errorCode: 1000, message: 'An error occurred completing your request' };
    return { errorCode: status, message };
  },
  auth: (x) => {
    const key = x.c.req.header('x-api-key');
    if (key && key === SERVICEM8_API_KEY) return { kind: 'api_key' };
    const bearer = /^Bearer\s+(.+)$/i.exec(x.c.req.header('authorization') ?? '')?.[1]?.trim();
    const exp = x.tenant.meta['sm8:access']?.get(bearer ?? '');
    if (bearer && exp !== undefined && exp > Date.now()) return { kind: 'oauth' };
    return x.c.json(
      { errorCode: 401, message: 'Authentication failed. Please check your API key or OAuth token.' },
      401,
    );
  },
  rateLimits: [
    { name: 'minute', max: 180, intervalMs: 60_000 },
    { name: 'day', max: 20_000, intervalMs: 86_400_000 },
  ],
  routes,
};
