// The right-hand pane: what the business would see in its own tools after the workflows ran. Everything is
// read from the visitor's tenant in the app database (trace payloads, bookings, enrollments, ledger,
// incidents), so the console never needs to reach into the vendor mocks. Email comes from Mailpit, filtered
// by the tenant tag the email workflow sets.
import { pool } from '../lib/db.js';
import { settings } from './settings.js';

type Row = Record<string, unknown>;

export type Opportunity = {
  name: string;
  stage: string;
  valueCents: number | null;
  owner: string | null;
  crm: string;
  externalId: string | null;
  won: boolean;
  updatedAt: string;
};

export type Outcomes = {
  opportunity: Opportunity | null;
  bookings: { slot_start: string; slot_end: string; status: string; calendar_id: string }[];
  tasks: { summary: string; at: string }[];
  notes: { summary: string; at: string }[];
  job: { summary: string; payload: Row; at: string } | null;
  roi: {
    firstReplySeconds: number | null;
    smsSent: number;
    segments: number;
    enrolled: number;
    quotedCents: number;
    replied: number;
    reopenedCents: number;
    booked: number;
    invoicedCents: number;
    spendCents: number;
    blocked: number;
    held: number;
  };
  ledger: {
    kind: string;
    channel: string | null;
    reason: string | null;
    segments: number | null;
    cost_cents: number | null;
    at: string;
  }[];
  incidents: {
    class: string;
    message: string;
    workflow_id: string;
    execution_id: string | null;
    at: string;
  }[];
  emails: Email[];
};

export type Email = {
  id: string;
  subject: string;
  to: string;
  snippet: string;
  at: string;
  source: 'mailpit' | 'db';
};

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Reads the opportunity card from the latest CRM event. Accepts the common payload spellings. */
export function opportunityFrom(
  events: { type: string; payload: Row; created_at: string }[],
): Opportunity | null {
  const relevant = events.filter(
    (e) => e.type === 'crm.opportunity_upserted' || e.type === 'crm.opportunity_won',
  );
  if (relevant.length === 0) return null;
  const merged: Row = {};
  for (const e of relevant) Object.assign(merged, e.payload);
  const last = relevant[relevant.length - 1] as { type: string; payload: Row; created_at: string };
  const won = relevant.some((e) => e.type === 'crm.opportunity_won');
  const centsOf = (p: Row): number | null =>
    num(p.invoiced_cents) ??
    num(p.value_cents) ??
    (num(p.monetaryValue) !== null ? Math.round((num(p.monetaryValue) as number) * 100) : null) ??
    (num(p.amount_aud) !== null ? Math.round((num(p.amount_aud) as number) * 100) : null);
  const wonEvent = [...relevant].reverse().find((e) => e.type === 'crm.opportunity_won');
  const cents = (wonEvent ? centsOf(wonEvent.payload) : null) ?? centsOf(merged);
  return {
    name: String(merged.name ?? merged.opportunity_name ?? 'Opportunity'),
    stage: won ? 'won' : String(merged.stage ?? 'new'),
    valueCents: cents,
    owner: (merged.owner ?? merged.assigned_to ?? null) as string | null,
    crm: String(merged.crm ?? 'ghl'),
    externalId: (merged.opportunity_external_id ?? merged.external_id ?? null) as string | null,
    won,
    updatedAt: last.created_at,
  };
}

export async function outcomesFor(tenantId: string): Promise<Outcomes> {
  const q = (sql: string) => pool.query<Row>(sql, [tenantId]).then((r) => r.rows);
  const [crmEvents, bookings, job, firstReply, sms, enroll, invoiced, spend, ledger, incidents, emailRows] =
    await Promise.all([
      q(
        `SELECT type, payload, summary, created_at FROM events WHERE tenant_id = $1 AND type LIKE 'crm.%' ORDER BY event_id`,
      ),
      q(
        `SELECT slot_start, slot_end, status, calendar_id FROM bookings WHERE tenant_id = $1 ORDER BY slot_start`,
      ),
      q(
        `SELECT summary, payload, created_at FROM events WHERE tenant_id = $1 AND type = 'job.completed' ORDER BY event_id DESC LIMIT 1`,
      ),
      q(`SELECT extract(epoch FROM (
            (SELECT min(created_at) FROM messages WHERE tenant_id = $1 AND direction = 'outbound' AND channel = 'sms')
          - (SELECT min(received_at) FROM inbox WHERE tenant_id = $1)))::float AS s`),
      q(`SELECT count(*)::int AS n, coalesce(sum(segments), 0)::int AS segs,
                count(*) FILTER (WHERE status = 'blocked')::int AS blocked
           FROM messages WHERE tenant_id = $1 AND direction = 'outbound' AND channel = 'sms'`),
      q(`SELECT count(*)::int AS n, coalesce(sum(quoted_value_cents), 0)::bigint AS quoted,
                count(*) FILTER (WHERE status IN ('replied', 'booked', 'completed'))::int AS replied,
                coalesce(sum(quoted_value_cents) FILTER (WHERE reply_class = 'interested' OR status IN ('booked', 'completed')), 0)::bigint AS reopened
           FROM enrollments WHERE tenant_id = $1`),
      q(`SELECT payload FROM events WHERE tenant_id = $1 AND type = 'crm.opportunity_won'`),
      q(`SELECT coalesce(sum(cost_cents), 0)::float AS cents,
                count(*) FILTER (WHERE kind = 'send_held')::int AS held,
                count(*) FILTER (WHERE kind = 'send_blocked')::int AS blocked
           FROM ledger WHERE tenant_id = $1`),
      q(`SELECT kind, channel, reason, segments, cost_cents::float AS cost_cents, occurred_at AS at
           FROM ledger WHERE tenant_id = $1 ORDER BY ledger_id DESC LIMIT 40`),
      q(
        `SELECT class, message, workflow_id, execution_id, created_at AS at FROM incidents WHERE tenant_id = $1 ORDER BY incident_id DESC LIMIT 10`,
      ),
      q(`SELECT m.message_id::text AS id, m.body, m.created_at, c.email FROM messages m LEFT JOIN contacts c ON c.contact_id = m.contact_id
          WHERE m.tenant_id = $1 AND m.channel = 'email' AND m.direction = 'outbound' ORDER BY m.created_at DESC LIMIT 10`),
    ]);

  const iso = (v: unknown) => new Date(v as string).toISOString();
  const typed = crmEvents.map((e) => ({
    type: String(e.type),
    payload: (e.payload ?? {}) as Row,
    created_at: iso(e.created_at),
  }));
  const invoicedCents = invoiced.reduce((sum, r) => {
    const p = (r.payload ?? {}) as Row;
    const cents = num(p.invoiced_cents) ?? num(p.value_cents) ?? (num(p.monetaryValue) ?? 0) * 100;
    return sum + (cents ?? 0);
  }, 0);
  const smsRow = sms[0] ?? {};
  const enrollRow = enroll[0] ?? {};
  const spendRow = spend[0] ?? {};
  const fr = num(firstReply[0]?.s);

  let emails: Email[] = await mailpitEmails(tenantId);
  if (emails.length === 0) {
    emails = emailRows.map((r) => {
      const body = String(r.body ?? '');
      return {
        id: `db:${r.id}`,
        subject: body.split('\n')[0]?.slice(0, 80) ?? '(email)',
        to: String(r.email ?? ''),
        snippet: body.slice(0, 160),
        at: iso(r.created_at),
        source: 'db' as const,
      };
    });
  }

  return {
    opportunity: opportunityFrom(typed),
    bookings: bookings.map((b) => ({
      slot_start: iso(b.slot_start),
      slot_end: iso(b.slot_end),
      status: String(b.status),
      calendar_id: String(b.calendar_id),
    })),
    tasks: typed
      .filter((e) => e.type === 'crm.task_created')
      .map((e, i) => ({
        summary: String(
          e.payload.title ?? crmEvents.filter((x) => x.type === 'crm.task_created')[i]?.summary ?? 'Task',
        ),
        at: e.created_at,
      })),
    notes: typed
      .filter((e) => e.type === 'crm.note_added')
      .map((e, i) => ({
        summary: String(
          e.payload.note ??
            e.payload.body ??
            crmEvents.filter((x) => x.type === 'crm.note_added')[i]?.summary ??
            'Note',
        ),
        at: e.created_at,
      })),
    job: job[0]
      ? {
          summary: String(job[0].summary),
          payload: (job[0].payload ?? {}) as Row,
          at: iso(job[0].created_at),
        }
      : null,
    roi: {
      firstReplySeconds: fr !== null && fr >= 0 ? fr : null,
      smsSent: Number(smsRow.n ?? 0),
      segments: Number(smsRow.segs ?? 0),
      enrolled: Number(enrollRow.n ?? 0),
      quotedCents: Number(enrollRow.quoted ?? 0),
      replied: Number(enrollRow.replied ?? 0),
      reopenedCents: Number(enrollRow.reopened ?? 0),
      booked: bookings.filter((b) => b.status === 'confirmed').length,
      invoicedCents,
      spendCents: Number(spendRow.cents ?? 0),
      blocked: Number(spendRow.blocked ?? 0) + Number(smsRow.blocked ?? 0),
      held: Number(spendRow.held ?? 0),
    },
    ledger: ledger.map((l) => ({
      kind: String(l.kind),
      channel: (l.channel as string | null) ?? null,
      reason: (l.reason as string | null) ?? null,
      segments: num(l.segments),
      cost_cents: num(l.cost_cents),
      at: iso(l.at),
    })),
    incidents: incidents.map((i) => ({
      class: String(i.class),
      message: String(i.message),
      workflow_id: String(i.workflow_id),
      execution_id: (i.execution_id as string | null) ?? null,
      at: iso(i.at),
    })),
    emails,
  };
}

// ---- Mailpit ---------------------------------------------------------------------------------------------
// A sender that can set headers tags each message with `X-Tags: tenant-<tenant_id>`; Mailpit turns that header
// into a tag, and its search API filters on it. A message is only ever served to the tenant whose tag it
// carries. n8n's Send Email node cannot add custom headers, so the workflows' emails are listed from the
// tenant's own `messages` rows instead (the fallback below), which are tenant-scoped by construction.
const mailpitTag = (tenantId: string) => `tenant-${tenantId}`;

type MailpitSummary = {
  ID: string;
  Subject?: string;
  Snippet?: string;
  Created?: string;
  To?: { Address?: string; Name?: string }[];
  Tags?: string[];
};

async function mailpitEmails(tenantId: string): Promise<Email[]> {
  try {
    const url = `${settings.mailpitUrl}/api/v1/search?limit=20&query=${encodeURIComponent(`tag:${mailpitTag(tenantId)}`)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (!res.ok) return [];
    const json = (await res.json()) as { messages?: MailpitSummary[] };
    return (json.messages ?? [])
      .filter((m) => (m.Tags ?? []).includes(mailpitTag(tenantId)))
      .map((m) => ({
        id: m.ID,
        subject: m.Subject ?? '(no subject)',
        to: (m.To ?? []).map((t) => t.Address ?? '').join(', '),
        snippet: m.Snippet ?? '',
        at: m.Created ?? new Date().toISOString(),
        source: 'mailpit' as const,
      }));
  } catch {
    return [];
  }
}

export type EmailDetail = { subject: string; from: string; to: string; at: string; text: string };

/** One email, only if it belongs to the tenant. IDs are Mailpit database ids or `db:<message uuid>`. */
export async function emailDetail(tenantId: string, id: string): Promise<EmailDetail | null> {
  if (id.startsWith('db:')) {
    const uuid = id.slice(3);
    if (!/^[0-9a-f-]{36}$/.test(uuid)) return null;
    const { rows } = await pool.query<Row>(
      `SELECT m.body, m.created_at, c.email FROM messages m LEFT JOIN contacts c ON c.contact_id = m.contact_id
        WHERE m.tenant_id = $1 AND m.message_id = $2 AND m.channel = 'email'`,
      [tenantId, uuid],
    );
    const r = rows[0];
    if (!r) return null;
    const body = String(r.body ?? '');
    return {
      subject: body.split('\n')[0] ?? '',
      from: '',
      to: String(r.email ?? ''),
      at: new Date(r.created_at as string).toISOString(),
      text: body,
    };
  }
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(id)) return null;
  try {
    const res = await fetch(`${settings.mailpitUrl}/api/v1/message/${id}`, {
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    const m = (await res.json()) as {
      Subject?: string;
      From?: { Address?: string; Name?: string };
      To?: { Address?: string }[];
      Date?: string;
      Text?: string;
      Tags?: string[];
    };
    if (!(m.Tags ?? []).includes(mailpitTag(tenantId))) return null;
    return {
      subject: m.Subject ?? '',
      from: m.From ? `${m.From.Name ? `${m.From.Name} ` : ''}<${m.From.Address ?? ''}>` : '',
      to: (m.To ?? []).map((t) => t.Address ?? '').join(', '),
      at: m.Date ?? '',
      text: m.Text ?? '',
    };
  } catch {
    return null;
  }
}
