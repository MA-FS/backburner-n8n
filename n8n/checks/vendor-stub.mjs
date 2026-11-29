// Minimal recording stand-in for the vendor APIs the shared sub-workflows call, used by
// n8n/checks/sub-workflows.ts to run them headlessly. It answers with the documented success shapes, records
// every request, and can be told to fail the next N matching calls (429 with Retry-After, 5xx, Twilio 21610).
// It also answers the senders' message lookups from what it accepted.
// The full vendor mocks (paging, auth checks, per-tenant state) live in src/sandbox/vendors; this stub only
// exists so the shared workflows can be checked in isolation. Dependency-free: `node vendor-stub.mjs [port]`.
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

const port = Number(process.argv[2] ?? 4010);
let requests = [];
let faults = [];
const ghlContacts = new Map(); // phone -> id
const hubspotContacts = new Map(); // phone_e164|email -> id
const sent = []; // messages the stub accepted, for the senders' lookups after a lost answer

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

function route(method, path, body) {
  // GoHighLevel v2
  if (method === 'POST' && path === '/ghl/contacts/upsert') {
    const key = body.phone ?? body.email;
    const isNew = !ghlContacts.has(key);
    if (isNew) ghlContacts.set(key, `ghl-contact-${ghlContacts.size + 1}`);
    return [
      200,
      {
        new: isNew,
        contact: { id: ghlContacts.get(key), locationId: body.locationId, phone: body.phone },
        traceId: randomUUID(),
      },
    ];
  }
  if (method === 'POST' && path === '/ghl/conversations/messages') {
    const id = `ghl-msg-${randomUUID().slice(0, 8)}`;
    sent.push({
      id,
      contactId: body.contactId,
      to: body.toNumber,
      body: body.message,
      at: new Date().toISOString(),
    });
    return [
      200,
      {
        conversationId: `ghl-conv-${body.contactId}`,
        messageId: id,
        msg: 'Message queued',
      },
    ];
  }
  // Lookups after a lost answer: the contact's conversation, then its messages.
  if (method === 'GET' && path === '/ghl/conversations/search') {
    const contactId = body.__query?.contactId;
    const has = sent.some((x) => x.contactId === contactId);
    return [
      200,
      { conversations: has ? [{ id: `ghl-conv-${contactId}`, contactId }] : [], total: has ? 1 : 0 },
    ];
  }
  const c = /^\/ghl\/conversations\/ghl-conv-([^/]+)\/messages$/.exec(path);
  if (method === 'GET' && c) {
    const messages = sent
      .filter((x) => x.contactId === c[1])
      .map((x) => ({ id: x.id, body: x.body, direction: 'outbound', toNumber: x.to, dateAdded: x.at }));
    return [200, { messages: { lastMessageId: messages.at(-1)?.id ?? null, nextPage: false, messages } }];
  }
  // Search before create: the stub holds no opportunities of its own, so the workflow creates one.
  if (method === 'GET' && path === '/ghl/opportunities/search')
    return [200, { opportunities: [], meta: { total: 0 } }];
  if (method === 'POST' && path === '/ghl/opportunities/') {
    return [201, { opportunity: { id: `ghl-opp-${randomUUID().slice(0, 8)}`, ...body } }];
  }
  let m = /^\/ghl\/opportunities\/([^/]+)$/.exec(path);
  if (method === 'PUT' && m) return [200, { opportunity: { id: m[1], ...body } }];
  m = /^\/ghl\/contacts\/([^/]+)\/(tasks|notes)$/.exec(path);
  if (method === 'POST' && m) {
    const kind = m[2] === 'tasks' ? 'task' : 'note';
    return [201, { [kind]: { id: `ghl-${kind}-${randomUUID().slice(0, 8)}`, contactId: m[1], ...body } }];
  }
  // Twilio
  m = /^\/twilio\/2010-04-01\/Accounts\/([^/]+)\/Messages\.json$/.exec(path);
  if (method === 'GET' && m) {
    const to = body.__query?.To;
    const messages = sent
      .filter((x) => x.sid && (!to || x.to === to))
      .map((x) => ({ sid: x.sid, body: x.body, to: x.to, direction: 'outbound-api', date_created: x.at }));
    return [200, { messages, page: 0, page_size: 50, next_page_uri: null }];
  }
  if (method === 'POST' && m) {
    const sid = `SM${randomUUID().replace(/-/g, '')}`;
    sent.push({ sid, to: body.To, body: body.Body, at: new Date().toUTCString() });
    return [
      201,
      {
        sid,
        account_sid: m[1],
        to: body.To,
        from: body.From,
        body: body.Body,
        status: 'queued',
        num_segments: '1',
        error_code: null,
        error_message: null,
      },
    ];
  }
  // HubSpot CRM v3
  if (method === 'POST' && path === '/hubspot/crm/v3/objects/contacts/batch/upsert') {
    const results = (body.inputs ?? []).map((input) => {
      const isNew = !hubspotContacts.has(input.id);
      if (isNew) hubspotContacts.set(input.id, String(9000 + hubspotContacts.size));
      return { id: hubspotContacts.get(input.id), new: isNew, properties: input.properties };
    });
    return [200, { status: 'COMPLETE', results }];
  }
  m = /^\/hubspot\/crm\/v3\/objects\/(deals|tasks|notes)(?:\/([^/]+))?$/.exec(path);
  if (m && method === 'POST' && !m[2])
    return [201, { id: String(Math.floor(Math.random() * 1e9)), properties: body.properties }];
  if (m && method === 'PATCH' && m[2]) return [200, { id: m[2], properties: body.properties }];
  return [404, { message: `stub has no route for ${method} ${path}` }];
}

createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    const url = new URL(req.url, 'http://stub');
    const path = url.pathname;
    if (path === '/_requests') {
      if (req.method === 'DELETE') requests = [];
      return send(res, 200, requests);
    }
    if (path === '/_faults') {
      if (req.method === 'POST') faults.push({ ...JSON.parse(raw || '{}'), used: 0 });
      if (req.method === 'DELETE') faults = [];
      return send(res, 200, faults);
    }
    const type = req.headers['content-type'] ?? '';
    let body = {};
    try {
      body = type.includes('x-www-form-urlencoded')
        ? Object.fromEntries(new URLSearchParams(raw))
        : JSON.parse(raw || '{}');
    } catch {}
    if (req.method === 'GET') body = { __query: Object.fromEntries(url.searchParams) };
    requests.push({ method: req.method, path, headers: req.headers, body, raw });
    const fault = faults.find((f) => new RegExp(f.path).test(path) && f.used < (f.times ?? 1));
    if (fault) {
      fault.used += 1;
      return send(res, fault.status, fault.body ?? { message: 'injected fault' }, fault.headers ?? {});
    }
    const [status, payload] = route(req.method, path, body);
    send(res, status, payload);
  });
}).listen(port, () => console.log(`vendor stub on :${port}`));
