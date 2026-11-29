// Shared helpers for the stack suites in tests/e2e: faults, holds and the request log on the sandbox's admin
// API, the carrier mocks' own records, Mailpit's receipts, and GHL inbound deliveries. Holds are the
// synchronisation points: a test parks a vendor request at a named point, checks the system while it is
// parked, then releases it.
import {
  type AdminExpectation,
  admin,
  callWorkflow,
  createTenant,
  OPS_TOKEN,
  SANDBOX,
  sql,
  workflowSql,
} from '../support/stack.js';

const offset = Number(process.env.PORT_OFFSET ?? 0);
export const MAILPIT =
  process.env.MAILPIT_URL ?? `http://127.0.0.1:${process.env.MAILPIT_PORT ?? 8025 + offset}`;
export const LLM_TENANT = '_llm';
/** Faults and holds on the SMTP relay live under this pseudo-tenant (SMTP carries no tenant). */
export const SMTP_TENANT = '_smtp';

/** A tenant with copies of the demo clients and its demo clock pinned in the workflows and the mocks. */
export async function tenantAt(prefix: string, clock: string, into: string[]) {
  const t = createTenant(prefix);
  into.push(t);
  await admin(t, '/clock', { now: clock });
  return t;
}

export type LoggedRequest = {
  at: string;
  received_at: string;
  method: string;
  route?: string;
  path?: string;
  status: number;
  fault?: string;
};

export async function requestLog(tenant: string, vendor: string): Promise<LoggedRequest[]> {
  const res = await fetch(`${SANDBOX}/vendors/_admin/requests?vendor=${vendor}&limit=500`, {
    headers: { 'x-backburner-tenant': tenant, 'x-backburner-ops-token': OPS_TOKEN },
  });
  return ((await res.json()) as { requests: LoggedRequest[] }).requests;
}

/** POSTs that sent an SMS (GHL Conversations or Twilio Messages), with the mock's own timestamps. */
export async function carrierSends(tenant: string, vendor: 'ghl' | 'twilio' = 'ghl') {
  const path = vendor === 'ghl' ? '/conversations/messages' : '/Messages.json';
  return (await requestLog(tenant, vendor)).filter(
    (r) => r.method === 'POST' && String(r.route ?? r.path).includes(path),
  );
}

/** SMS records the carrier mock holds for a number (what the provider would show in its own log). */
export async function carrierMessages(tenant: string, to: string, vendor: 'ghl' | 'twilio' = 'ghl') {
  const res = await admin<AdminExpectation>(tenant, '/expect', {
    vendor,
    expect: vendor === 'ghl' ? { object: 'message', toNumber: to } : { object: 'message', to },
  });
  return res.matched;
}

export async function holds(tenant: string): Promise<Array<{ name: string; since: string }>> {
  return (await admin<{ holds: Array<{ name: string; since: string }> }>(tenant, '/holds', {}, 'GET')).holds;
}

/** Wait until a request is parked at the named hold. */
export async function parkedAt(tenant: string, name: string, timeoutMs = 60_000): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if ((await holds(tenant)).some((h) => h.name === name)) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`nothing reached hold ${name} within ${timeoutMs} ms`);
}

export const release = (tenant: string, name: string) => admin(tenant, '/release', { hold: name });

export const fault = (tenant: string, vendor: string, route: string, sequence: unknown[]) =>
  admin(tenant, '/fault', { vendor, route, sequence });

/** Messages Mailpit received for an address (the SMTP side's own receipts). */
export async function mailpitReceipts(
  to: string,
): Promise<Array<{ ID: string; Created: string; Subject: string }>> {
  const res = await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:"${to}"`)}&limit=50`);
  if (!res.ok) throw new Error(`mailpit search: ${res.status}`);
  return ((await res.json()) as { messages: Array<{ ID: string; Created: string; Subject: string }> })
    .messages;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A GHL InboundMessage webhook body for the plumbing demo client. */
export function ghlInbound(tenant: string, id: string, from: string, body: string) {
  return JSON.stringify({
    type: 'InboundMessage',
    locationId: 'loc-stringybark-demo',
    attachments: [],
    contactId: `ghl-contact-${from.slice(-6)}`,
    conversationId: `ghl-conv-${from.slice(-6)}`,
    dateAdded: new Date().toISOString(),
    direction: 'inbound',
    messageType: 'SMS',
    messageId: `${tenant}-${id}`,
    from,
    to: '+61491570006',
    body,
    contentType: 'text/plain',
    status: 'delivered',
    messageTypeId: 2,
    messageTypeString: 'TYPE_SMS',
  });
}

export const deliverGhl = (tenant: string, raw: string) =>
  admin(tenant, '/deliver', { vendor: 'ghl', path: 'ghl/inbound-message', raw }) as Promise<{
    status: number;
  }>;

/** A local contact for a number (what an agent reply or a campaign touch always has). */
export const contactFor = (tenant: string, phone: string, client = 'stringybark-plumbing') =>
  sql(
    `INSERT INTO contacts (tenant_id, client_id, phone_e164, first_name, state, timezone)
     VALUES ('${tenant}', '${client}', '${phone}', 'Test', 'VIC', 'Australia/Melbourne') RETURNING contact_id;`,
  );

/** A local contact with an SMS conversation at `stage` (what a customer mid-conversation has). */
export function conversationFor(
  tenant: string,
  phone: string,
  stage = 'offering_slots',
): { contact_id: string; conversation_id: string } {
  return JSON.parse(
    sql(`
    WITH c AS (
      INSERT INTO contacts (tenant_id, client_id, phone_e164, first_name, state, timezone)
      VALUES ('${tenant}', 'stringybark-plumbing', '${phone}', 'Test', 'VIC', 'Australia/Melbourne')
      RETURNING contact_id
    ), v AS (
      INSERT INTO conversations (tenant_id, client_id, contact_id, channel, origin, stage)
      SELECT '${tenant}', 'stringybark-plumbing', contact_id, 'sms', 'inbound_sms', '${stage}' FROM c
      RETURNING conversation_id, contact_id
    )
    SELECT json_build_object('contact_id', contact_id, 'conversation_id', conversation_id) FROM v;`),
  );
}

/** Create (or find) a contact at the GHL mock as sub-send-sms does before it claims a key; returns its id. */
export async function ghlContactId(tenant: string, phone: string): Promise<string> {
  const res = await fetch(`${SANDBOX}/vendors/ghl/contacts/upsert`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${process.env.GHL_TOKEN ?? 'ghl-local-private-integration-token'}`,
      version: '2021-07-28',
      'x-backburner-tenant': tenant,
    },
    body: JSON.stringify({ locationId: 'loc-stringybark-demo', phone, source: 'backburner' }),
  });
  const json = (await res.json()) as { contact?: { id: string } };
  if (!res.ok || !json.contact?.id) throw new Error(`ghl upsert: ${res.status} ${JSON.stringify(json)}`);
  return json.contact.id;
}

/** The agent's reply goes out through sub-send-sms, then Save turn stores the slots it offered (real SQL). */
export async function replyOffering(
  tenant: string,
  c: { contact_id: string; conversation_id: string },
  phone: string,
  key: string,
  body: string,
  slots: Array<{ start: string; end: string }>,
) {
  const sent = await callWorkflow<{ status: string }>('sub-send-sms', {
    tenant_id: tenant,
    client_id: 'stringybark-plumbing',
    contact_id: c.contact_id,
    to: phone,
    body,
    purpose: 'conversational',
    conversation_id: c.conversation_id,
    business_key: key,
    source_workflow: 'sub-agent-turn',
  });
  workflowSql('sub-agent-turn', 'Save turn', [
    tenant,
    c.conversation_id,
    '{}',
    'offering_slots',
    sent.status === 'sent' ? 'true' : 'false',
    '',
    0,
    'stringybark-plumbing',
    'sub-agent-turn',
    'test',
    c.contact_id,
    '[]',
    JSON.stringify(slots),
    'cal-stringybark-service',
    '',
    key,
    '',
  ]);
  return sent;
}
