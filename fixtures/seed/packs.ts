// Demo seed packs. A pack turns the synthetic customer lists in this folder into
//   * the records a vendor mock serves (ServiceM8 jobs, job contacts, clients, schedule, staff; GHL objects), and
//   * idempotent SQL for the app database (what the business already knows: tags, consent, opt-outs, and the
//     pre-existing campaign state a scenario starts from).
// Every date is relative to `asOf`, so a pack loaded "now" or at a fixed demo clock looks the same.
//
// Packs (fixtures/scenarios.json `seed` steps):
//   stringybark-quotes         50 stale quotes + overdue annual services, a normal week of bookings (~60% full)
//   stringybark-busy-week      the same, plus enough bookings to cross the capacity throttle (> 85% full)
//   stringybark-completed-job  one completed, invoiced and paid job for the closed-loop scenario (args.phone)
//   quandong-recall            nothing for the mocks: the dental recall list arrives as a CSV upload
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const PACKS = [
  'stringybark-quotes',
  'stringybark-busy-week',
  'stringybark-completed-job',
  'quandong-recall',
] as const;
export type PackName = (typeof PACKS)[number];

type Row = Record<string, string>;
type Rec = Record<string, string | number>;

export type ServiceM8Records = {
  company: Rec[];
  job: Rec[];
  jobcontact: Rec[];
  jobactivity: Rec[];
  staff: Rec[];
};
export type GhlRecords = { contacts: Rec[]; opportunities: Rec[] };

export type ResolvedPack = {
  pack: PackName;
  tenant_id: string;
  client_id: string;
  as_of: string;
  /** Records for the ServiceM8 mock, keyed by REST resource name (`/api_1.0/<resource>.json`). */
  servicem8: ServiceM8Records;
  /** Records for the GHL mock. */
  ghl: GhlRecords;
  /** Idempotent SQL for the app database (run as one simple query). */
  sql: string;
  /** Ids that scenario fixtures refer to (e.g. the completed job's uuid for the ServiceM8 webhook). */
  refs: Record<string, string>;
  /** For CSV-sourced campaigns: the export as the client would send it, with real dates. */
  csv?: string;
};

// The CSVs sit next to this file in the repo; a compiled copy (the sandbox image) reads them from FIXTURES_DIR.
const DIR = existsSync(join(import.meta.dirname, 'stringybark-customers.csv'))
  ? import.meta.dirname
  : join(process.env.FIXTURES_DIR ?? join(process.cwd(), 'fixtures'), 'seed');
const DAY = 86_400_000;

// ---- small helpers ----------------------------------------------------------------------------------------
/** Minimal RFC 4180 CSV parser (quoted fields, doubled quotes, commas and newlines inside quotes). */
export function parseCsv(text: string): Row[] {
  const records: string[][] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') {
      record.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      record.push(field);
      records.push(record);
      record = [];
      field = '';
    } else field += ch;
  }
  if (field !== '' || record.length) {
    record.push(field);
    records.push(record);
  }
  const [header, ...body] = records.filter((r) => r.length > 1 || r[0] !== '');
  return body.map((r) => Object.fromEntries((header ?? []).map((h, i) => [h, r[i] ?? ''])));
}

export const readCsv = (file: string): Row[] => parseCsv(readFileSync(join(DIR, file), 'utf8'));

/** Deterministic, valid-looking UUID (v5 layout) so fixtures and scenario files can refer to records. */
export function seedUuid(name: string): string {
  const h = createHash('sha1').update(`backburner-seed:${name}`).digest('hex');
  const variant = ((Number.parseInt(h[16] ?? '0', 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** ServiceM8 timestamps are account-local `YYYY-MM-DD HH:MM:SS` (webhooks are the exception: UTC). */
export function sm8Stamp(at: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-AU', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(at)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

/** Australian phone as written in a CRM -> E.164 (+61...). Returns '' when it is not a usable AU number. */
export function auE164(raw: string): string {
  const digits = raw.replace(/[^0-9+]/g, '');
  if (/^\+61[0-9]{9}$/.test(digits)) return digits;
  if (/^0[2-478][0-9]{8}$/.test(digits)) return `+61${digits.slice(1)}`;
  if (/^61[0-9]{9}$/.test(digits)) return `+${digits}`;
  return '';
}

export const STATE_TIMEZONES: Record<string, string> = {
  NSW: 'Australia/Sydney',
  ACT: 'Australia/Sydney',
  VIC: 'Australia/Melbourne',
  QLD: 'Australia/Brisbane',
  SA: 'Australia/Adelaide',
  WA: 'Australia/Perth',
  TAS: 'Australia/Hobart',
  NT: 'Australia/Darwin',
};

const q = (v: string | number | boolean | null | undefined): string =>
  v === null || v === undefined || v === ''
    ? 'NULL'
    : typeof v === 'string'
      ? `'${v.replaceAll("'", "''")}'`
      : String(v);
const ago = (asOf: string, days: number) =>
  asOf === 'now()'
    ? `(now() - interval '${days} days')`
    : `(${q(asOf)}::timestamptz - interval '${days} days')`;
const ahead = (asOf: string, days: number) => ago(asOf, -days);

// ---- ServiceM8 records ------------------------------------------------------------------------------------
const STAFF = [
  ['Dan', 'Kearney', 'Licensed plumber and gasfitter'],
  ['Mel', 'Ostrowski', 'Licensed plumber'],
  ['Raj', 'Pillai', 'Licensed plumber'],
  ['Josh', 'Tran', 'Licensed plumber'],
  ['Kate', 'Brennan', 'Gasfitter'],
  ['Sione', 'Fifita', 'Apprentice'],
];

function staffRecords(stamp: string): Rec[] {
  return [
    ...STAFF.map(([first, last, title]) => ({
      uuid: seedUuid(`staff:${first}`),
      active: 1,
      first: first ?? '',
      last: last ?? '',
      job_title: title ?? '',
      email: `${(first ?? '').toLowerCase()}@stringybark.example.com`,
      mobile: '',
      hide_from_schedule: 0,
      edit_date: stamp,
    })),
    {
      uuid: seedUuid('staff:office'),
      active: 1,
      first: 'Front',
      last: 'Office',
      job_title: 'Office manager',
      email: 'office@stringybark.example.com',
      mobile: '',
      hide_from_schedule: 1,
      edit_date: stamp,
    },
  ];
}

/** Bookings for the next business days so the capacity throttle has something to measure. Business hours
 *  are 07:00-17:00 (10 h); `hoursPerDay` per tradie sets the utilisation (6 h = 60%, 9 h = 90%). */
function scheduleRecords(asOf: Date, tz: string, hoursPerDay: number, tag: string) {
  const jobs: Rec[] = [];
  const activities: Rec[] = [];
  const companies: Rec[] = [];
  let day = new Date(asOf.getTime());
  let businessDays = 0;
  while (businessDays < 5) {
    day = new Date(day.getTime() + DAY);
    const dow = new Intl.DateTimeFormat('en-AU', { timeZone: tz, weekday: 'short' }).format(day);
    if (dow === 'Sat' || dow === 'Sun') continue;
    businessDays++;
    const date = sm8Stamp(day, tz).slice(0, 10);
    STAFF.forEach(([first], s) => {
      let start = 7;
      let left = hoursPerDay;
      let n = 0;
      while (left > 0) {
        const len = Math.min(3, left);
        const key = `${tag}:${date}:${first}:${n}`;
        const companyUuid = seedUuid(`booked-company:${key}`);
        const jobUuid = seedUuid(`booked-job:${key}`);
        companies.push({
          uuid: companyUuid,
          active: 1,
          name: `Booked customer ${date} ${s + 1}.${n + 1}`,
          is_individual: 1,
          address_state: 'VIC',
          address_country: 'Australia',
          badges: '[]',
        });
        jobs.push({
          uuid: jobUuid,
          active: 1,
          status: 'Work Order',
          company_uuid: companyUuid,
          date,
          job_description: 'Booked job',
          work_order_date: `${date} 08:00:00`,
          total_invoice_amount: '0.00',
          geo_state: 'VIC',
        });
        const hh = (h: number) => `${String(Math.floor(h)).padStart(2, '0')}:${h % 1 ? '30' : '00'}:00`;
        activities.push({
          uuid: seedUuid(`activity:${key}`),
          active: 1,
          job_uuid: jobUuid,
          staff_uuid: seedUuid(`staff:${first}`),
          start_date: `${date} ${hh(start)}`,
          end_date: `${date} ${hh(start + len)}`,
          activity_was_scheduled: 1,
          activity_was_recorded: 0,
        });
        start += len + 0.5;
        left -= len;
        n++;
      }
    });
  }
  return { jobs, activities, companies };
}

function stringybarkRecords(rows: Row[], asOf: Date, tz: string): ServiceM8Records {
  const company: Rec[] = [];
  const job: Rec[] = [];
  const jobcontact: Rec[] = [];
  const seen = new Set<string>();
  for (const r of rows) {
    const person = r.mobile || r.email || r.record_id || '';
    const companyUuid = seedUuid(`company:${r.company_name || person}`);
    if (!seen.has(companyUuid)) {
      seen.add(companyUuid);
      company.push({
        uuid: companyUuid,
        active: 1,
        name: r.company_name || `${r.first_name} ${r.last_name}`,
        is_individual: r.account_type === 'commercial' ? 0 : 1,
        address: r.job_address ?? '',
        address_street: (r.job_address ?? '').split(',')[0] ?? '',
        address_city: r.suburb ?? '',
        address_state: r.state ?? '',
        address_postcode: r.postcode ?? '',
        address_country: 'Australia',
        badges: '[]',
        edit_date: sm8Stamp(asOf, tz),
      });
    }
    const days = Number(r.days_ago);
    const at = new Date(asOf.getTime() - days * DAY);
    const stamp = sm8Stamp(at, tz);
    const jobUuid = seedUuid(`job:${r.record_id}`);
    const status = r.job_status ?? 'Quote';
    job.push({
      uuid: jobUuid,
      active: 1,
      generated_job_id: String(1000 + Number((r.record_id ?? '0').replace(/\D/g, ''))),
      status,
      company_uuid: companyUuid,
      date: stamp.slice(0, 10),
      job_address: r.job_address ?? '',
      job_description: r.job_description ?? '',
      quote_date: stamp,
      quote_sent: 1,
      quote_sent_stamp: stamp,
      work_order_date: status === 'Quote' ? '' : stamp,
      completion_date: status === 'Completed' ? stamp : '',
      total_invoice_amount: r.amount_aud ?? '0.00',
      invoice_sent: status === 'Completed' ? 1 : 0,
      payment_received: status === 'Completed' ? 1 : 0,
      payment_received_stamp: status === 'Completed' ? stamp : '',
      geo_city: r.suburb ?? '',
      geo_state: 'VIC',
      geo_postcode: r.postcode ?? '',
      edit_date: stamp,
    });
    jobcontact.push({
      uuid: seedUuid(`jobcontact:${r.record_id}`),
      active: 1,
      job_uuid: jobUuid,
      first: r.first_name ?? '',
      last: r.last_name ?? '',
      phone: r.phone ?? '',
      mobile: r.mobile ?? '',
      email: r.email ?? '',
      type: 'JOB',
    });
  }
  return { company, job, jobcontact, jobactivity: [], staff: [] };
}

// ---- app-side SQL (what the business already knows) -------------------------------------------------------
type ContactFacts = {
  phone: string;
  email: string;
  first: string;
  last: string;
  suburb: string;
  postcode: string;
  state: string;
  commercial: boolean;
  tags: string[];
};

function upsertContactSql(tenant: string, client: string, c: ContactFacts): string {
  const tz = STATE_TIMEZONES[c.state] ?? '';
  const tags = `ARRAY[${c.tags.map(q).join(',')}]::text[]`;
  const cols = `tenant_id, client_id, phone_e164, email, first_name, last_name, suburb, postcode, state, timezone, is_commercial, tags, synthetic`;
  const vals = [tenant, client, c.phone, c.email, c.first, c.last, c.suburb, c.postcode, c.state, tz]
    .map(q)
    .join(', ');
  const conflict = c.phone
    ? `ON CONFLICT (tenant_id, client_id, phone_e164) WHERE phone_e164 IS NOT NULL`
    : `ON CONFLICT (tenant_id, client_id, lower(email)) WHERE email IS NOT NULL AND phone_e164 IS NULL`;
  return `INSERT INTO contacts (${cols}) VALUES (${vals}, ${c.commercial}, ${tags}, true)
  ${conflict} DO UPDATE SET tags = ARRAY(SELECT DISTINCT unnest(contacts.tags || EXCLUDED.tags)), updated_at = now();`;
}

const contactRef = (tenant: string, client: string, c: { phone: string; email: string }) =>
  c.phone
    ? `(SELECT contact_id FROM contacts WHERE tenant_id = ${q(tenant)} AND client_id = ${q(client)} AND phone_e164 = ${q(c.phone)})`
    : `(SELECT contact_id FROM contacts WHERE tenant_id = ${q(tenant)} AND client_id = ${q(client)} AND phone_e164 IS NULL AND lower(email) = lower(${q(c.email)}))`;

function consentSql(
  tenant: string,
  client: string,
  c: { phone: string; email: string },
  basis: string,
  source: string,
  at: string,
  ref: string,
): string {
  const contact = contactRef(tenant, client, c);
  return ['sms', 'email']
    .map(
      (
        channel,
      ) => `INSERT INTO consent_events (tenant_id, contact_id, channel, basis, source, occurred_at, evidence)
  SELECT ${q(tenant)}, ${contact}, '${channel}', ${q(basis)}, ${q(source)}, ${at}, jsonb_build_object('seed_ref', ${q(ref)})
  WHERE NOT EXISTS (SELECT 1 FROM consent_events WHERE tenant_id = ${q(tenant)} AND contact_id = ${contact}
                    AND channel = '${channel}' AND evidence->>'seed_ref' = ${q(ref)});`,
    )
    .join('\n');
}

const facts = (r: Row): ContactFacts => ({
  phone: auE164(r.mobile || r.phone || ''),
  email: r.email ?? '',
  first: r.first_name ?? '',
  last: r.last_name ?? '',
  suburb: r.suburb ?? '',
  postcode: r.postcode ?? '',
  state: r.state ?? '',
  commercial: r.account_type === 'commercial',
  tags: (r.tags ?? '').split(/[;|]/).filter(Boolean),
});

/** CRM-side facts for the plumbing list: tags, prior opt-outs and consent captured outside ServiceM8. */
function stringybarkBaselineSql(rows: Row[], tenant: string, asOf: string): string {
  const client = 'stringybark-plumbing';
  const out: string[] = [];
  const done = new Set<string>();
  for (const r of rows) {
    const known = r.tags || r.suppressed || r.consent_basis !== 'inferred';
    const f = facts(r);
    if (!known || done.has(f.phone || f.email)) continue;
    done.add(f.phone || f.email);
    out.push(upsertContactSql(tenant, client, f));
    if (r.consent_basis !== 'inferred') {
      out.push(
        consentSql(
          tenant,
          client,
          f,
          r.consent_basis ?? '',
          r.consent_source ?? '',
          ago(asOf, Number(r.consent_days_ago || 0)),
          `${r.record_id}:consent`,
        ),
      );
    }
    if (r.suppressed) {
      out.push(`INSERT INTO suppressions (tenant_id, client_id, contact_id, channel, reason, created_at)
  VALUES (${q(tenant)}, ${q(client)}, ${contactRef(tenant, client, f)}, 'sms', ${q(r.suppressed)}, ${ago(asOf, 300)})
  ON CONFLICT (tenant_id, contact_id, channel) DO NOTHING;`);
    }
  }
  return out.join('\n');
}

/** Scenario 4's starting point: the contact was enrolled yesterday, step 1 went out, step 2 is due tomorrow
 *  and step 3 in five days. */
function alreadyEnrolledSql(rows: Row[], tenant: string, asOf: string): string {
  const client = 'stringybark-plumbing';
  const r = rows.find((x) => x.expected_gate === 'already_enrolled');
  if (!r) return '';
  const f = facts(r);
  const contact = contactRef(tenant, client, f);
  const jobUuid = seedUuid(`job:${r.record_id}`);
  const enrollment = seedUuid(`enrollment:${tenant}:${r.record_id}`);
  const payload = `jsonb_build_object('first_name', ${q(r.first_name)}, 'job_summary', ${q(r.job_description)}, 'quote_days_ago', ${Number(r.days_ago) - 1}, 'seeded', true)`;
  const touch = (step: number, channel: string, due: string, status: string) =>
    `INSERT INTO outbox (tenant_id, client_id, contact_id, enrollment_id, business_key, channel, purpose, template, payload, due_at, status, attempt, outcome)
  VALUES (${q(tenant)}, ${q(client)}, ${contact}, ${q(enrollment)}, ${q(`stale-quote:${jobUuid}:step-${step}`)}, '${channel}', 'marketing',
          'stale-quote/${channel}-${step}', ${payload}, ${due}, '${status}', ${status === 'sent' ? 1 : 0},
          ${status === 'sent' ? `jsonb_build_object('status', 'sent', 'sent_at', ${due}, 'seeded', true)` : 'NULL'})
  ON CONFLICT (tenant_id, business_key) DO NOTHING;`;
  return [
    upsertContactSql(tenant, client, f),
    consentSql(
      tenant,
      client,
      f,
      'inferred',
      'quote_request',
      ago(asOf, Number(r.days_ago)),
      `${r.record_id}:quote`,
    ),
    `INSERT INTO enrollments (enrollment_id, tenant_id, client_id, contact_id, campaign, source_ref, quoted_value_cents, step, status, enrolled_at)
  VALUES (${q(enrollment)}, ${q(tenant)}, ${q(client)}, ${contact}, 'stale-quote', ${q(jobUuid)},
          ${Math.round(Number(r.amount_aud) * 100)}, 1, 'active', ${ago(asOf, 1)})
  ON CONFLICT (tenant_id, client_id, campaign, contact_id, source_ref) DO NOTHING;`,
    touch(1, 'sms', ago(asOf, 1), 'sent'),
    touch(2, 'email', ahead(asOf, 1), 'pending'),
    touch(3, 'sms', ahead(asOf, 5), 'pending'),
  ].join('\n');
}

function completedJobPack(tenant: string, asOf: Date, asOfSql: string, phone: string, tz: string) {
  const client = 'stringybark-plumbing';
  const digits = phone.slice(-6);
  const jobUuid = seedUuid(`completed-job:${phone}`);
  const companyUuid = seedUuid(`completed-company:${phone}`);
  const conversation = seedUuid(`completed-conversation:${tenant}:${phone}`);
  const opportunity = `ghl-opp-${digits}`;
  const ghlContact = `ghl-contact-${digits}`;
  const completed = sm8Stamp(new Date(asOf.getTime() - 3_600_000), tz);
  const f: ContactFacts = {
    phone,
    email: 'harper.quinlan@example.com',
    first: 'Harper',
    last: 'Quinlan',
    suburb: 'Northcote',
    postcode: '3070',
    state: 'VIC',
    commercial: false,
    tags: [],
  };
  const contact = contactRef(tenant, client, f);
  const servicem8: ServiceM8Records = {
    company: [
      {
        uuid: companyUuid,
        active: 1,
        name: 'Harper Quinlan',
        is_individual: 1,
        address: '41 Westgarth St, Northcote VIC 3070',
        address_city: 'Northcote',
        address_state: 'VIC',
        address_postcode: '3070',
        address_country: 'Australia',
        badges: '[]',
      },
    ],
    job: [
      {
        uuid: jobUuid,
        active: 1,
        generated_job_id: '2417',
        status: 'Completed',
        company_uuid: companyUuid,
        date: completed.slice(0, 10),
        job_address: '41 Westgarth St, Northcote VIC 3070',
        job_description: 'Replace leaking hot water tempering valve',
        work_done_description: 'Replaced tempering valve, tested outlet temperature at 50C',
        quote_date: sm8Stamp(new Date(asOf.getTime() - 3 * DAY), tz),
        work_order_date: sm8Stamp(new Date(asOf.getTime() - 2 * DAY), tz),
        completion_date: completed,
        total_invoice_amount: '486.20',
        invoice_sent: 1,
        invoice_sent_stamp: completed,
        payment_received: 1,
        payment_received_stamp: completed,
        geo_city: 'Northcote',
        geo_state: 'VIC',
        geo_postcode: '3070',
        edit_date: completed,
      },
    ],
    jobcontact: [
      {
        uuid: seedUuid(`completed-jobcontact:${phone}`),
        active: 1,
        job_uuid: jobUuid,
        first: f.first,
        last: f.last,
        phone: '',
        mobile: `0${phone.slice(3, 6)} ${phone.slice(6, 9)} ${phone.slice(9)}`,
        email: f.email,
        type: 'JOB',
      },
    ],
    jobactivity: [],
    staff: [],
  };
  const ghl: GhlRecords = {
    contacts: [
      {
        id: ghlContact,
        locationId: 'loc-stringybark-demo',
        firstName: f.first,
        lastName: f.last,
        phone,
        email: f.email,
      },
    ],
    opportunities: [
      {
        id: opportunity,
        locationId: 'loc-stringybark-demo',
        pipelineId: 'pipe-stringybark-jobs',
        pipelineStageId: 'stg-stringybark-booked',
        name: 'Harper Quinlan - tempering valve',
        status: 'open',
        monetaryValue: 0,
        contactId: ghlContact,
      },
    ],
  };
  const sql = [
    upsertContactSql(tenant, client, f),
    consentSql(
      tenant,
      client,
      f,
      'inferred',
      'missed_call',
      ago(asOfSql, 3),
      `completed-job:${phone}:consent`,
    ),
    `INSERT INTO conversations (conversation_id, tenant_id, client_id, contact_id, origin, stage, status, fields, owner)
  VALUES (${q(conversation)}, ${q(tenant)}, ${q(client)}, ${contact}, 'missed_call', 'booked', 'closed',
          '{"job_type": "hot water", "suburb": "Northcote", "in_service_area": true}'::jsonb, 'Dan Kearney')
  ON CONFLICT (conversation_id) DO NOTHING;`,
    `INSERT INTO crm_mappings (tenant_id, client_id, system, object, local_id, external_id) VALUES
    (${q(tenant)}, ${q(client)}, 'ghl', 'contact', ${contact}::text, ${q(ghlContact)}),
    (${q(tenant)}, ${q(client)}, 'ghl', 'opportunity', ${q(conversation)}, ${q(opportunity)}),
    (${q(tenant)}, ${q(client)}, 'servicem8', 'job', ${q(conversation)}, ${q(jobUuid)})
  ON CONFLICT DO NOTHING;`,
  ].join('\n');
  return {
    servicem8,
    ghl,
    sql,
    refs: { job_uuid: jobUuid, conversation_id: conversation, opportunity_id: opportunity },
  };
}

const empty = (): ServiceM8Records => ({ company: [], job: [], jobcontact: [], jobactivity: [], staff: [] });

/** Resolve a pack for one tenant at one point in time. */
export function resolvePack(
  pack: PackName,
  opts: { tenantId: string; asOf?: Date; args?: Record<string, unknown> },
): ResolvedPack {
  const asOf = opts.asOf ?? new Date();
  const asOfIso = asOf.toISOString();
  const tenant = opts.tenantId;
  const tz = 'Australia/Melbourne';
  if (pack === 'stringybark-quotes' || pack === 'stringybark-busy-week') {
    const rows = readCsv('stringybark-customers.csv');
    const sm8 = stringybarkRecords(rows, asOf, tz);
    const sched = scheduleRecords(asOf, tz, pack === 'stringybark-busy-week' ? 9 : 6, pack);
    sm8.company.push(...sched.companies);
    sm8.job.push(...sched.jobs);
    sm8.jobactivity = sched.activities;
    sm8.staff = staffRecords(sm8Stamp(asOf, tz));
    const sql = [
      stringybarkBaselineSql(rows, tenant, asOfIso),
      alreadyEnrolledSql(rows, tenant, asOfIso),
    ].join('\n');
    const s4 = rows.find((r) => r.expected_gate === 'already_enrolled');
    return {
      pack,
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      as_of: asOfIso,
      servicem8: sm8,
      ghl: { contacts: [], opportunities: [] },
      sql,
      refs: { already_enrolled_job_uuid: seedUuid(`job:${s4?.record_id}`) },
    };
  }
  if (pack === 'stringybark-completed-job') {
    const phone = String(opts.args?.phone ?? '+61491570159');
    const p = completedJobPack(tenant, asOf, asOfIso, phone, tz);
    return { pack, tenant_id: tenant, client_id: 'stringybark-plumbing', as_of: asOfIso, ...p };
  }
  return {
    pack,
    tenant_id: tenant,
    client_id: 'quandong-street-dental',
    as_of: asOfIso,
    servicem8: empty(),
    ghl: { contacts: [], opportunities: [] },
    sql: '',
    refs: {},
    csv: recallExportCsv(readCsv('quandong-recall.csv'), asOf, 'Australia/Brisbane'),
  };
}

const csvField = (v: string) => (/[",\n]/.test(v) ? `"${v.replaceAll('"', '""')}"` : v);

/** The recall list as a practice system would export it: real dates instead of "days ago". */
function recallExportCsv(rows: Row[], asOf: Date, tz: string): string {
  const date = (days: number) => sm8Stamp(new Date(asOf.getTime() - days * DAY), tz).slice(0, 10);
  const cols = [
    'patient_ref',
    'first_name',
    'last_name',
    'mobile',
    'phone',
    'email',
    'suburb',
    'postcode',
    'state',
    'last_visit_date',
    'recall_interval_months',
    'consent_basis',
    'consent_source',
    'consent_date',
  ];
  const lines = rows.map((r) =>
    [
      r.patient_ref,
      r.first_name,
      r.last_name,
      r.mobile,
      r.phone,
      r.email,
      r.suburb,
      r.postcode,
      r.state,
      date(Number(r.last_visit_days_ago)),
      r.recall_interval_months,
      r.consent_basis,
      r.consent_source,
      r.consent_days_ago ? date(Number(r.consent_days_ago)) : '',
    ]
      .map((v) => csvField(v ?? ''))
      .join(','),
  );
  return `${[cols.join(','), ...lines].join('\n')}\n`;
}

export const SEED_SQL_HEADER = `-- Demo CRM facts for the local tenant: tags, earlier opt-outs and consent captured outside ServiceM8 for the
-- Stringybark customer list (fixtures/seed/stringybark-customers.csv). Synthetic people only. Idempotent: the
-- bootstrap re-applies it on every boot. Generated by localBaselineSql() in fixtures/seed/packs.ts; scenario
-- state (enrollments, outbox, vendor records) is loaded per tenant by the seed packs instead.`;

/** The local tenant's baseline (db/seed.sql): CRM-side facts only, relative to the boot time. */
export function localBaselineSql(): string {
  return stringybarkBaselineSql(readCsv('stringybark-customers.csv'), 'local', 'now()');
}
