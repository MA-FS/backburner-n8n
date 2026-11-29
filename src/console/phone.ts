// What the visitor's phone shows: the customer's side of the conversation with the business.
// Inbound items are what the console itself sent as the customer (it *is* the customer's phone), backed by
// the `inbox` table so they survive a restart. Outbound items are the SMS rows the workflows stored, with
// the trace events as a fallback for workflows that only log.
import { pool } from '../lib/db.js';

export type PhoneItem = {
  key: string;
  at: number;
  direction: 'in' | 'out';
  kind: 'sms' | 'call' | 'voice' | 'note';
  body: string;
  segments?: number | null;
  encoding?: string | null;
  status?: string;
};

const sent = new Map<string, PhoneItem[]>();

export function recordSent(tenantId: string, item: Omit<PhoneItem, 'direction'>): void {
  const list = sent.get(tenantId) ?? [];
  if (!list.some((i) => i.key === item.key)) list.push({ ...item, direction: 'in' });
  sent.set(tenantId, list);
}

export function forgetTenant(tenantId: string): void {
  sent.delete(tenantId);
}

export const phoneTenants = (): string[] => [...sent.keys()];

type Row = Record<string, unknown>;

export async function phoneThread(tenantId: string, phone: string | null): Promise<PhoneItem[]> {
  if (!phone) return [];
  const local = sent.get(tenantId) ?? [];
  const [inbox, outbound, events] = await Promise.all([
    pool.query<Row>(
      `SELECT event_key, payload, received_at FROM inbox
        WHERE tenant_id = $1 AND source = 'ghl' AND payload->>'from' = $2 ORDER BY inbox_id`,
      [tenantId, phone],
    ),
    pool.query<Row>(
      `SELECT m.message_id::text AS id, m.body, m.segments, m.encoding, m.status, m.created_at
         FROM messages m JOIN contacts c ON c.contact_id = m.contact_id
        WHERE m.tenant_id = $1 AND m.direction = 'outbound' AND m.channel = 'sms' AND c.phone_e164 = $2
        ORDER BY m.created_at`,
      [tenantId, phone],
    ),
    pool.query<Row>(
      `SELECT event_id, payload, created_at FROM events
        WHERE tenant_id = $1 AND type IN ('sms.sent', 'campaign.touch_sent', 'review.requested')
          AND payload->>'to' = $2 ORDER BY event_id`,
      [tenantId, phone],
    ),
  ]);

  const items: PhoneItem[] = [...local];
  const keys = new Set(items.map((i) => i.key));
  for (const r of inbox.rows) {
    const key = String(r.event_key);
    if (keys.has(key)) continue;
    const p = (r.payload ?? {}) as Row;
    const isCall = String(p.messageType ?? '').toUpperCase() === 'CALL';
    items.push({
      key,
      at: new Date(r.received_at as string).getTime(),
      direction: 'in',
      kind: isCall ? 'call' : 'sms',
      body: isCall ? 'Missed call' : String(p.body ?? ''),
    });
    keys.add(key);
  }
  const outBodies = new Set<string>();
  for (const r of outbound.rows) {
    items.push({
      key: `out:${r.id}`,
      at: new Date(r.created_at as string).getTime(),
      direction: 'out',
      kind: 'sms',
      body: String(r.body ?? ''),
      segments: (r.segments as number | null) ?? null,
      encoding: (r.encoding as string | null) ?? null,
      status: String(r.status ?? ''),
    });
    outBodies.add(String(r.body ?? ''));
  }
  // Workflows that log a send without a messages row still show up, if the event carries the text.
  for (const r of events.rows) {
    const p = (r.payload ?? {}) as Row;
    const body = String(p.normalised_body ?? p.body ?? '');
    if (!body || outBodies.has(body)) continue;
    outBodies.add(body);
    items.push({
      key: `ev:${r.event_id}`,
      at: new Date(r.created_at as string).getTime(),
      direction: 'out',
      kind: 'sms',
      body,
      segments: typeof p.segments === 'number' ? p.segments : null,
      encoding: typeof p.encoding === 'string' ? p.encoding : null,
    });
  }
  return items.sort((a, b) => a.at - b.at);
}
