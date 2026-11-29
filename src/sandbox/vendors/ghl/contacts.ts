// GoHighLevel contacts and conversations: the CRM record of a customer, tasks and notes on it, and the SMS
// thread the location's number holds with them.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../../lib/config.js';
import { ids, nowFor, onTenantInit, type TenantState, table } from '../core.js';
import { onDeliver } from '../deliver.js';
import type { RouteDef } from '../mount.js';
import {
  badAssignee,
  badLocation,
  doc,
  GHL_BASELINE,
  locationOf,
  type Rec,
  requireFields,
  unprocessable,
} from './account.js';

/** Contacts the scenarios refer to already exist in the CRM (they called or texted before the webhook). */
function scenarioContacts(): Array<{ id: string; phone: string; locationId: string }> {
  try {
    const file = JSON.parse(readFileSync(join(config.fixturesDir, 'scenarios.json'), 'utf8')) as {
      scenarios: Array<{ steps: Array<{ vendor?: string; payload?: Rec }> }>;
    };
    const seen = new Map<string, { id: string; phone: string; locationId: string }>();
    for (const s of file.scenarios) {
      for (const step of s.steps) {
        const p = step.payload;
        if (step.vendor === 'ghl' && p && typeof p.contactId === 'string' && typeof p.from === 'string') {
          seen.set(p.contactId, { id: p.contactId, phone: p.from, locationId: String(p.locationId) });
        }
      }
    }
    return [...seen.values()];
  } catch {
    return [];
  }
}

export function ghlContact(
  t: TenantState,
  input: {
    id?: string;
    phone?: string;
    locationId?: string;
    firstName?: string;
    lastName?: string;
    email?: string;
  },
): Rec {
  const contacts = table(t, 'ghl', 'contact');
  const now = nowFor(t).toISOString();
  const existing = input.id ? contacts.get(input.id) : undefined;
  if (existing) return existing;
  const rec: Rec = {
    id: input.id ?? ids.ghl(),
    locationId: input.locationId ?? GHL_BASELINE.location.id,
    firstName: input.firstName ?? null,
    lastName: input.lastName ?? null,
    name: [input.firstName, input.lastName].filter(Boolean).join(' ') || null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    type: 'lead',
    source: 'sms',
    tags: [],
    dnd: false,
    dateAdded: now,
    dateUpdated: now,
    customFields: [],
  };
  contacts.set(String(rec.id), rec);
  return rec;
}

onTenantInit((t) => {
  for (const c of scenarioContacts()) ghlContact(t, c);
});

// A contact who texts or calls the location exists in GHL before the webhook fires: register them (and the
// conversation) so the workflow's reply to that contactId works for any phone, not only the scenarios'.
onDeliver('ghl', (t, _input, body) => {
  if (typeof body.contactId !== 'string' || typeof body.from !== 'string') return;
  const contact = ghlContact(t, {
    id: body.contactId,
    phone: body.from,
    locationId: String(body.locationId ?? GHL_BASELINE.location.id),
  });
  if (typeof body.conversationId === 'string') {
    table(t, 'ghl', 'conversation').set(body.conversationId, {
      id: body.conversationId,
      contactId: contact.id,
      locationId: contact.locationId,
    });
  }
});

/**
 * GoHighLevel's permissive phone matching for upserts: punctuation is dropped, a leading 0 is an Australian
 * national number (+61), and anything else gets a +. Deliberately looser than the workflows' E.164 check
 * (src/code-nodes/phone.ts).
 */
function normalisePhone(p: unknown): string | null {
  if (typeof p !== 'string' || !p.trim()) return null;
  const digits = p.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) return digits;
  if (digits.startsWith('0')) return `+61${digits.slice(1)}`;
  return `+${digits}`;
}

export const contactRoutes: RouteDef[] = [
  {
    method: 'POST',
    path: '/contacts/upsert',
    summary: 'Create or update a contact (matched on phone or email within the location)',
    doc: doc('contacts', 'upsert-contact'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const bad = requireFields(x, ['locationId']) ?? badLocation(x, locationOf(x));
      if (bad) return bad;
      const b = x.body;
      const phone = normalisePhone(b.phone);
      const email = typeof b.email === 'string' ? b.email.toLowerCase() : null;
      if (!phone && !email) return unprocessable(x, ['phone or email is required to upsert a contact']);
      const contacts = table(x.tenant, 'ghl', 'contact');
      const existing =
        b.createNewIfDuplicateAllowed === true
          ? undefined
          : [...contacts.values()].find((c) => (phone && c.phone === phone) || (email && c.email === email));
      const now = x.now.toISOString();
      const fields = [
        'firstName',
        'lastName',
        'name',
        'address1',
        'city',
        'state',
        'postalCode',
        'timezone',
        'source',
        'companyName',
        'assignedTo',
        'dnd',
        'country',
      ];
      if (existing) {
        for (const f of fields) if (b[f] !== undefined) existing[f] = b[f];
        if (phone) existing.phone = phone;
        if (email) existing.email = email;
        if (Array.isArray(b.tags))
          existing.tags = [...new Set([...(existing.tags as string[]), ...(b.tags as string[])])];
        if (b.firstName !== undefined || b.lastName !== undefined) {
          existing.name = [existing.firstName, existing.lastName].filter(Boolean).join(' ') || null;
        }
        existing.dateUpdated = now;
        return x.c.json({ new: false, contact: existing, traceId: ids.uuid() });
      }
      const rec = ghlContact(x.tenant, {
        phone: phone ?? undefined,
        email: email ?? undefined,
        locationId: locationOf(x),
      });
      for (const f of fields) if (b[f] !== undefined) rec[f] = b[f];
      rec.tags = Array.isArray(b.tags) ? b.tags : [];
      rec.name = b.name ?? ([rec.firstName, rec.lastName].filter(Boolean).join(' ') || null);
      return x.c.json({ new: true, contact: rec, traceId: ids.uuid() });
    },
  },
  {
    method: 'GET',
    path: '/contacts/{contactId}',
    summary: 'Get a contact',
    doc: doc('contacts', 'get-contact'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const rec = table(x.tenant, 'ghl', 'contact').get(String(x.params.contactId));
      return rec ? x.c.json({ contact: rec }) : x.error(400, 'Contact not found');
    },
  },
  {
    method: 'POST',
    path: '/contacts/{contactId}/tasks',
    summary: 'Create a task on a contact',
    doc: doc('contacts', 'create-task'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      if (!table(x.tenant, 'ghl', 'contact').has(String(x.params.contactId)))
        return x.error(400, 'Contact not found');
      const bad = requireFields(x, ['title', 'dueDate']) ?? badAssignee(x, x.body.assignedTo);
      if (bad) return bad;
      if (typeof x.body.completed !== 'boolean')
        return unprocessable(x, ['completed must be a boolean value']);
      const task: Rec = {
        id: ids.ghl(),
        title: x.body.title,
        body: x.body.body ?? '',
        assignedTo: x.body.assignedTo ?? null,
        dueDate: x.body.dueDate,
        completed: x.body.completed,
        contactId: x.params.contactId,
        dateAdded: x.now.toISOString(),
      };
      table(x.tenant, 'ghl', 'task').set(String(task.id), task);
      return x.c.json({ task }, 201);
    },
  },
  {
    method: 'POST',
    path: '/contacts/{contactId}/notes',
    summary: 'Add a note to a contact',
    doc: doc('contacts', 'create-note'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      if (!table(x.tenant, 'ghl', 'contact').has(String(x.params.contactId)))
        return x.error(400, 'Contact not found');
      const bad = requireFields(x, ['body']);
      if (bad) return bad;
      if (String(x.body.body).length > 5000)
        return unprocessable(x, ['body must be shorter than or equal to 5000 characters']);
      const note: Rec = {
        id: ids.ghl(),
        body: x.body.body,
        userId: x.body.userId ?? null,
        dateAdded: x.now.toISOString(),
        contactId: x.params.contactId,
        createdBy: { id: x.body.userId ?? 'integration', name: 'Integration' },
      };
      table(x.tenant, 'ghl', 'note').set(String(note.id), note);
      return x.c.json({ note }, 201);
    },
  },
];

export const conversationRoutes: RouteDef[] = [
  {
    method: 'POST',
    path: '/conversations/messages',
    summary: 'Send an SMS (or email) to a contact through the location number',
    doc: doc('conversations', 'send-a-new-message'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const bad = requireFields(x, ['type', 'contactId']);
      if (bad) return bad;
      const b = x.body;
      const types = ['SMS', 'RCS', 'Email', 'WhatsApp', 'IG', 'FB', 'Custom', 'Live_Chat', 'TIKTOK'];
      if (!types.includes(String(b.type)))
        return unprocessable(x, [`type must be one of the following values: ${types.join(', ')}`]);
      const contact = table(x.tenant, 'ghl', 'contact').get(String(b.contactId));
      if (!contact) return x.error(400, 'Contact not found');
      if (b.type === 'SMS') {
        if (!b.message && !(Array.isArray(b.attachments) && b.attachments.length))
          return x.error(400, 'Message body is required');
        if (!contact.phone && !b.toNumber) return x.error(400, 'Contact does not have a phone number');
        if (contact.dnd === true) return x.error(400, 'Cannot send message as DND is active for SMS.');
      }
      const conversations = table(x.tenant, 'ghl', 'conversation');
      let conv = [...conversations.values()].find((cv) => cv.contactId === contact.id);
      if (!conv) {
        conv = {
          id: `ghl-conv-${String(contact.id).replace(/^ghl-contact-/, '')}`,
          contactId: contact.id,
          locationId: contact.locationId,
        };
        conversations.set(String(conv.id), conv);
      }
      const msg: Rec = {
        id: ids.ghl(),
        conversationId: conv.id,
        contactId: contact.id,
        locationId: contact.locationId,
        type: b.type,
        direction: 'outbound',
        status: 'delivered',
        body: b.message ?? '',
        fromNumber: b.fromNumber ?? null,
        toNumber: b.toNumber ?? contact.phone,
        dateAdded: x.now.toISOString(),
      };
      table(x.tenant, 'ghl', 'message').set(String(msg.id), msg);
      return x.c.json({
        conversationId: conv.id,
        messageId: msg.id,
        status: 'pending',
        msg: 'Message queued successfully.',
      });
    },
  },
  {
    method: 'GET',
    path: '/conversations/search',
    summary: "Search a location's conversations (by contactId); used to find where a send landed",
    doc: doc('conversations', 'search-conversation'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const location = x.query.get('locationId');
      if (!location) return unprocessable(x, ['locationId should not be empty']);
      const bad = badLocation(x, location);
      if (bad) return bad;
      const contactId = x.query.get('contactId');
      const limit = Math.min(Number(x.query.get('limit') ?? 20) || 20, 100);
      const all = [...table(x.tenant, 'ghl', 'conversation').values()].filter(
        (cv) => (!contactId || cv.contactId === contactId) && (!cv.locationId || cv.locationId === location),
      );
      const messages = [...table(x.tenant, 'ghl', 'message').values()];
      const conversations = all.slice(0, limit).map((cv) => {
        const last = messages
          .filter((m) => m.conversationId === cv.id)
          .sort((a, b) => String(b.dateAdded).localeCompare(String(a.dateAdded)))[0];
        const contact = table(x.tenant, 'ghl', 'contact').get(String(cv.contactId));
        return {
          id: cv.id,
          contactId: cv.contactId,
          locationId: cv.locationId ?? location,
          lastMessageBody: last?.body ?? null,
          lastMessageType: last ? 'TYPE_SMS' : null,
          type: 'TYPE_PHONE',
          unreadCount: 0,
          fullName: contact?.name ?? null,
          contactName: contact?.name ?? null,
          email: contact?.email ?? null,
          phone: contact?.phone ?? null,
        };
      });
      return x.c.json({ conversations, total: all.length });
    },
  },
  {
    method: 'GET',
    path: '/conversations/{conversationId}/messages',
    summary: 'List the messages in a conversation, newest first (paged by lastMessageId)',
    doc: doc('conversations', 'get-messages'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const conv = table(x.tenant, 'ghl', 'conversation').get(String(x.params.conversationId));
      if (!conv) return x.error(400, 'Conversation not found');
      const limit = Math.min(Number(x.query.get('limit') ?? 20) || 20, 100);
      const all = [...table(x.tenant, 'ghl', 'message').values()]
        .filter((m) => m.conversationId === conv.id)
        .sort((a, b) => String(b.dateAdded).localeCompare(String(a.dateAdded)));
      const after = x.query.get('lastMessageId');
      const from = after ? all.findIndex((m) => m.id === after) + 1 : 0;
      const page = all.slice(from, from + limit);
      return x.c.json({
        messages: {
          lastMessageId: page.at(-1)?.id ?? null,
          nextPage: page.length === limit && from + limit < all.length,
          messages: page.map((m) => ({
            id: m.id,
            type: 2,
            messageType: 'TYPE_SMS',
            locationId: m.locationId,
            contactId: m.contactId,
            conversationId: m.conversationId,
            dateAdded: m.dateAdded,
            body: m.body,
            direction: m.direction,
            status: m.status,
            contentType: 'text/plain',
            source: 'api',
            from: m.fromNumber ?? null,
            to: m.toNumber ?? null,
            toNumber: m.toNumber ?? null,
          })),
        },
      });
    },
  },
];
