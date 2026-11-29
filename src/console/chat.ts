// Free chat: the visitor texts Sam as a Stringybark customer, and a live model answers.
//
// The visitor's text goes in exactly like a real customer's: a signed GHL InboundMessage to the production
// webhook path. Before anything is reserved, a message must be eligible (eligibleText): free chat on, the text
// non-empty and at most two SMS segments (the composer's own rule, gsm7.ts), and the global daily USD cap not
// reached (read from llm_calls; the gateway enforces it again on every call, because it cannot tell visitors
// apart). Then one transaction, holding the session's row lock, admits the message (admitChatMessage): it
// checks the session's message allowance, gives the session its phone number if it has none, takes one
// message from the allowance, switches to a chat workspace when the current one is not one for that number,
// and registers the conversation in llm_free_chat under the id the gateway derives from a request's first
// customer message (lib/conversation.ts); the gateway sends nothing upstream for a conversation it cannot find
// there. A refused message changes nothing.
//
// Numbers: each visitor texts from their own number out of a small reserved pool (the fixture's
// `seed_pool_*` entries). The number is held on the session row (visitor_sessions.chat_phone, UNIQUE, so two
// sessions cannot hold one number) until the session ends or is swept. When every number is held by another
// live session, the chat is refused with that reason.
//
// After sending, the console watches for Sam's reply (below). A timeout, an incident or a capped gateway
// falls back to "demo limit reached" and points the visitor at the replayed scenarios.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { conversationHash } from '../lib/conversation.js';
import { pool } from '../lib/db.js';
import { spentTodayUsd } from '../lib/llm-spend.js';
import { within } from '../lib/within.js';
import { publish } from './feed.js';
import { chatFits, chatText, smsInfo } from './gsm7.js';
import { recordSent } from './phone.js';
import { scenarioFile } from './scenarios/catalog.js';
import { deliverWebhook } from './scenarios/delivery.js';
import {
  insertWorkspace,
  LIVE,
  purgeSandboxTenant,
  type Session,
  type SessionMeta,
  updateMeta,
  withLiveSession,
} from './sessions.js';
import { settings } from './settings.js';

const GHL_LOCATION = 'loc-stringybark-demo';

export type ChatRefusal =
  | 'disabled'
  | 'empty'
  | 'too_long'
  | 'session_limit'
  | 'daily_cap'
  | 'numbers_in_use'
  | 'client_numbers'
  | 'session_ended'
  | 'send_failed';

export const REFUSAL_TEXT: Record<ChatRefusal, string> = {
  disabled: 'Texting Sam yourself is switched off on this copy (replay mode). The scenarios run in full.',
  empty: 'Type a message first.',
  too_long: `That does not fit in two SMS segments: keep it to ${Math.min(settings.freeChat.maxChars, 306)} plain characters, or ${Math.min(settings.freeChat.maxChars, 134)} when it has an emoji or another character outside the SMS alphabet.`,
  session_limit:
    'Demo limit reached: you have used this session’s free messages. The replayed scenarios are unlimited.',
  daily_cap:
    'Demo limit reached for today: the live model’s daily budget is spent. The replayed scenarios still work.',
  numbers_in_use:
    'Every demo phone number is in use by other visitors right now. Try again in a few minutes; the replayed scenarios still work.',
  client_numbers:
    'Your network already has the most demo chats open at once. Carry on in one of those, or try again once one has gone quiet.',
  session_ended: 'This demo session has ended. Reload for a fresh one.',
  send_failed: 'The message could not reach the workflows just now. Try a scenario instead.',
};

/** Refusals about the text itself: shown as a notice, never recorded on the workspace. */
const INPUT_REFUSALS: ReadonlySet<ChatRefusal> = new Set(['disabled', 'empty', 'too_long', 'session_ended']);
export const isInputRefusal = (reason: ChatRefusal) => INPUT_REFUSALS.has(reason);

/** The fixture keys of the numbers free chat gives visitors (ACMA-reserved mobiles no scenario uses). */
const CHAT_POOL_KEY = /^seed_pool_\d+$/;
/**
 * Serialises giving out numbers, so the free-number lookup and the write that takes one cannot interleave.
 * Taken after the session's row lock, never before it (the lock order in sessions.ts).
 */
const CHAT_PHONE_LOCK = 7262102;

/** The free-chat number pool, in the order numbers are handed out. */
export function chatPhonePool(): string[] {
  return Object.entries(scenarioFile().phone_allocation)
    .filter(([k]) => CHAT_POOL_KEY.test(k))
    .map(([, v]) => v)
    .reverse();
}

/** The first pool number not taken; null when none is. */
export function chooseChatPhone(pool: string[], taken: ReadonlySet<string>): string | null {
  return pool.find((p) => !taken.has(p)) ?? null;
}

/**
 * A number for a session that has none, inside the caller's transaction (which holds the session row), or why
 * there is none. A session that has expired or gone idle can never come back (sessions.ts), so the numbers
 * such sessions still hold before the sweep reaches them are freed here first; rows another transaction has
 * locked are skipped rather than waited for, so this never waits on a lock while holding the number lock.
 * The sessions of one client address (the keyed hash admission stored) may hold only so many numbers.
 */
async function reserveNumber(
  db: pg.PoolClient,
  ipHash: string | null,
): Promise<{ ok: true; phone: string } | { ok: false; reason: 'numbers_in_use' | 'client_numbers' }> {
  const candidates = chatPhonePool();
  await db.query('SELECT pg_advisory_xact_lock($1)', [CHAT_PHONE_LOCK]);
  await db.query(
    `UPDATE visitor_sessions SET chat_phone = NULL
      WHERE session_id IN (
        SELECT session_id FROM visitor_sessions
         WHERE chat_phone IS NOT NULL AND NOT (${LIVE('$1')})
           FOR UPDATE SKIP LOCKED)`,
    [settings.session.idleMinutes],
  );
  const perClient = settings.freeChat.numbersPerClient;
  if (ipHash && perClient > 0) {
    const { rows } = await db.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM visitor_sessions WHERE ip_hash = $1 AND chat_phone IS NOT NULL',
      [ipHash],
    );
    if ((rows[0]?.n ?? 0) >= perClient) return { ok: false, reason: 'client_numbers' };
  }
  const { rows } = await db.query<{ phone: string }>(
    'SELECT chat_phone AS phone FROM visitor_sessions WHERE chat_phone = ANY($1)',
    [candidates],
  );
  const phone = chooseChatPhone(candidates, new Set(rows.map((r) => r.phone)));
  return phone ? { ok: true, phone } : { ok: false, reason: 'numbers_in_use' };
}

export type ChatAdmission =
  | {
      ok: true;
      /** The session on the workspace the message belongs to. */
      session: Session;
      phone: string;
      /** The message's number: the session's allowance count once it was taken (see below). */
      message: number;
      /** The workspace this message replaced, when it started a new chat workspace. */
      replaced?: string;
    }
  | { ok: false; reason: ChatRefusal };

/**
 * Admits one eligible free-chat message for the session, in one transaction on the session as stored (see
 * the header). Refused, it changes nothing: no number is taken, no allowance is used, no workspace changes.
 */
export async function admitChatMessage(sid: string, text: string): Promise<ChatAdmission> {
  const limit = settings.freeChat.messagesPerSession;
  const out = await withLiveSession(sid, async (db, s): Promise<ChatAdmission> => {
    if (s.chatUsed >= limit) return { ok: false, reason: 'session_limit' };
    let phone = s.chatPhone;
    if (!phone) {
      const reserved = await reserveNumber(db, s.ipHash);
      if (!reserved.ok) return reserved;
      phone = reserved.phone;
    }
    const { rows } = await db.query<{ used: number }>(
      `UPDATE visitor_sessions SET chat_used = chat_used + 1, chat_phone = $2 WHERE session_id = $1
       RETURNING chat_used AS used`,
      [sid, phone],
    );
    // The current workspace carries on the chat only if it is a chat on this same number; anything else
    // (an idle or scenario workspace, a chat made for another number) is replaced by a fresh chat.
    let { tenantId, meta, createdAt } = s.workspace;
    let replaced: string | undefined;
    if (meta.kind !== 'chat' || meta.chat_phone !== phone) {
      replaced = tenantId;
      ({ tenantId, meta } = await insertWorkspace(db, sid, s.workspace, s.expiresAt, 'chat', {
        chat_phone: phone,
      }));
      createdAt = new Date();
    }
    // Free-chat provenance for the gateway: the conversation is keyed by its first customer message, which is
    // this message, or (when the first turn merges several quick messages) all of them so far.
    const texts = [...(meta.chat_texts ?? []), text].slice(0, limit);
    const message = rows[0]?.used ?? s.chatUsed + 1;
    const patch: Partial<SessionMeta> = { chat_texts: texts, chat_fallback: '', chat_message: message };
    meta = { ...meta, ...patch, chat_fallback: undefined };
    await db.query('UPDATE tenants SET meta = meta || $2::jsonb WHERE tenant_id = $1', [
      tenantId,
      JSON.stringify(patch),
    ]);
    const hashes = [...new Set([text, texts.join('\n')].map(conversationHash))];
    await db.query(
      `INSERT INTO llm_free_chat (conversation_hash, tenant_id, expires_at)
       SELECT h, $2, $3 FROM unnest($1::text[]) AS h
       ON CONFLICT (conversation_hash) DO NOTHING`,
      [hashes, tenantId, s.expiresAt],
    );
    const session: Session = {
      sid,
      tenantId,
      meta,
      expiresAt: s.expiresAt,
      createdAt,
      chatUsed: message,
    };
    return { ok: true, session, phone, message, ...(replaced ? { replaced } : {}) };
  });
  if (out?.ok && out.replaced) void purgeSandboxTenant(out.replaced);
  return out ?? { ok: false, reason: 'session_ended' };
}

export function chatRemaining(session: Session): number {
  return Math.max(0, settings.freeChat.messagesPerSession - (session.chatUsed ?? 0));
}

/** The checks a message must pass before anything is reserved for it; the normalised text when it does. */
export async function eligibleText(
  rawText: string,
): Promise<{ ok: true; text: string } | { ok: false; reason: ChatRefusal }> {
  const text = chatText(rawText);
  if (!settings.freeChat.enabled) return { ok: false, reason: 'disabled' };
  if (!text) return { ok: false, reason: 'empty' };
  if (!chatFits(smsInfo(text), settings.freeChat.maxChars)) return { ok: false, reason: 'too_long' };
  if ((await spentTodayUsd()) >= settings.freeChat.dailyUsdCap) return { ok: false, reason: 'daily_cap' };
  return { ok: true, text };
}

/**
 * Sends an admitted message to the workflows as the visitor's text and starts watching for Sam's reply. The
 * caller has already set up a new chat workspace (its demo clock) when the admission made one.
 */
export async function deliverChat(
  admitted: Extract<ChatAdmission, { ok: true }>,
  text: string,
): Promise<{ ok: true } | { ok: false; reason: ChatRefusal }> {
  const { session, phone, message } = admitted;
  const digits = phone.slice(-6);
  const messageId = `${session.tenantId}-chat-${randomBytes(4).toString('hex')}`;
  const alloc = scenarioFile().phone_allocation;
  const payload = {
    type: 'InboundMessage',
    locationId: GHL_LOCATION,
    attachments: [],
    contactId: `ghl-contact-${digits}`,
    conversationId: `ghl-conv-${digits}`,
    dateAdded: new Date().toISOString(),
    direction: 'inbound',
    messageType: 'SMS',
    messageId,
    from: phone,
    to: alloc.stringybark_sms_number,
    body: text,
    contentType: 'text/plain',
    status: 'delivered',
    messageTypeId: 2,
    messageTypeString: 'TYPE_SMS',
  };
  const raw = JSON.stringify(payload);
  const path = 'ghl/inbound-message';
  // Watched from the moment delivery starts: the phone shows Sam typing at once, and a reply stored before the
  // webhook call returns still counts.
  const watch = watchForReply(session.tenantId, phone, message);
  recordSent(session.tenantId, { key: messageId, at: Date.now(), kind: 'sms', body: text });
  const delivered = await deliverWebhook('ghl', path, { raw }, 'application/json', session.tenantId, 15_000)
    .then((res) => res.status < 300)
    .catch(() => false);
  if (delivered) return { ok: true };
  if (watch) end(watch, 'send_failed');
  return { ok: false, reason: 'send_failed' };
}

/** Records a refused message on the workspace, so the phone shows why until the next message. */
export async function recordFallback(
  session: Session,
  reason: ChatRefusal,
): Promise<{ ok: false; reason: ChatRefusal }> {
  if (watches.get(session.tenantId)?.ended) watches.delete(session.tenantId);
  session.meta.chat_fallback = reason;
  await updateMeta(session.tenantId, { chat_fallback: reason });
  return { ok: false, reason };
}

// ---- waiting for Sam's reply --------------------------------------------------------------------------------
//
// Each admitted message has a number: the session's allowance count once it was taken, so a later message of
// the session always has a higher one. The workspace stores the number of its latest message
// (meta.chat_message). This process keeps one watch per workspace, for its latest message, made when that
// message's delivery starts. A watch looks back to that moment, makes one look at a time, and ends exactly once:
// with the reply; with the reason when the turn deliberately sent nothing (the visitor opted out, or a rule such
// as the autoresponder check stopped it), so the phone explains it at once; or with a fallback when its deadline
// passes, an incident is logged or the message could not be delivered. The deadline is a timer of its own and
// every database call is bounded, so a stuck look cannot hold a watch open. The outcome is shown from here at
// once, then stored on the workspace only while that message is still its latest, so a late write can never
// overwrite a newer message's state.

/**
 * Why a free-chat text got no reply on purpose: the visitor opted out, an opted-out number wrote in again (the
 * text goes to a person; nothing may be sent to it), or another rule ended the turn silently.
 */
export type NoReplyReason = 'opted_out' | 'suppressed' | 'no_reply_needed';

/**
 * Events that mean a turn ended without a text. Every other way a turn ends sends one: hand-offs and the turn
 * cap send a canned reply; only the loop and suppressed routes skip it (sub-agent-turn, Prepare hand-off).
 */
export const NO_REPLY_EVENTS = [
  'optout.recorded',
  'agent.turn_skipped',
  'guard.autoresponder',
  'guard.suppressed',
];

export type ChatOutcome = 'no_reply' | 'daily_cap' | 'send_failed' | NoReplyReason;

type Watch = {
  tenantId: string;
  phone: string;
  message: number;
  /** When the message's delivery started: what ends the watch is stored after it. */
  since: Date;
  ended: boolean;
  outcome?: ChatOutcome;
  deadline?: ReturnType<typeof setTimeout>;
  nextLook?: ReturnType<typeof setTimeout>;
};

const watches = new Map<string, Watch>();
const LOOK_EVERY_MS = 1500;
/** The longest a watch waits for one database call; past it the call is abandoned and the watch goes on. */
const DB_CALL_MS = 3000;

export const isAwaitingReply = (tenantId: string) => watches.get(tenantId)?.ended === false;
export const awaitingTenants = (): string[] => [...watches.keys()];
/** How the workspace's latest message ended, as this process saw it (shown even if storing it failed). */
export const chatOutcome = (tenantId: string): ChatOutcome | undefined => watches.get(tenantId)?.outcome;

function stop(watch: Watch): void {
  watch.ended = true;
  clearTimeout(watch.deadline);
  clearTimeout(watch.nextLook);
}

/**
 * Starts watching for Sam's reply to the workspace's message number `message`, sent from `phone`, as its
 * delivery starts. It replaces an older message's watch; when a newer message already has one it watches
 * nothing and returns undefined. Starting a new workspace cancels it (cancelAwait).
 */
export function watchForReply(tenantId: string, phone: string, message: number): Watch | undefined {
  const current = watches.get(tenantId);
  if (current && current.message > message) return undefined;
  if (current) stop(current);
  const watch: Watch = { tenantId, phone, message, since: new Date(), ended: false };
  watch.deadline = setTimeout(() => void giveUp(watch), settings.freeChat.replyTimeoutMs);
  watch.nextLook = setTimeout(() => void look(watch), LOOK_EVERY_MS);
  watches.set(tenantId, watch);
  return watch;
}

/** One look for what ends the watch; a look that fails or takes too long decides nothing. */
async function look(watch: Watch): Promise<void> {
  const seen = await within(
    pool.query<{ replied: boolean; no_reply: NoReplyReason | null; incident: boolean }>(
      `SELECT
         EXISTS (SELECT 1 FROM messages m JOIN contacts c ON c.contact_id = m.contact_id
                  WHERE m.tenant_id = $1 AND m.direction = 'outbound' AND c.phone_e164 = $2 AND m.created_at >= $3)
      OR EXISTS (SELECT 1 FROM events WHERE tenant_id = $1 AND type = 'sms.sent' AND payload->>'to' = $2 AND created_at >= $3)
           AS replied,
         (SELECT CASE WHEN count(*) = 0 THEN NULL
                      WHEN bool_or(type = 'optout.recorded' OR payload->>'route' = 'opt_out') THEN 'opted_out'
                      WHEN bool_or(type = 'guard.suppressed') THEN 'suppressed'
                      ELSE 'no_reply_needed' END
            FROM events WHERE tenant_id = $1 AND created_at >= $3 AND type = ANY($4)) AS no_reply,
         EXISTS (SELECT 1 FROM incidents WHERE tenant_id = $1 AND created_at >= $3) AS incident`,
      [watch.tenantId, watch.phone, watch.since, NO_REPLY_EVENTS],
    ),
    DB_CALL_MS,
  ).then(
    (r) => r.rows[0],
    (err: Error) => void console.error(`[console] free-chat reply check: ${err.message}`),
  );
  if (watch.ended) return;
  if (seen?.replied) return end(watch);
  if (seen?.no_reply) return end(watch, seen.no_reply);
  if (seen?.incident) return giveUp(watch);
  watch.nextLook = setTimeout(() => void look(watch), LOOK_EVERY_MS);
}

/** Ends the watch with the fallback: the daily cap when the live model's budget is spent, otherwise no reply. */
async function giveUp(watch: Watch): Promise<void> {
  if (watch.ended) return;
  const capped = await within(spentTodayUsd(), DB_CALL_MS).then(
    (usd) => usd >= settings.freeChat.dailyUsdCap,
    () => false,
  );
  end(watch, capped ? 'daily_cap' : 'no_reply');
}

/** Ends a watch that is still running and current: shows the outcome, then stores it (best effort). */
function end(watch: Watch, outcome?: ChatOutcome): void {
  if (watch.ended || watches.get(watch.tenantId) !== watch) return;
  stop(watch);
  watch.outcome = outcome;
  publish(watch.tenantId, { kind: 'refresh', target: 'phone' });
  if (!outcome) return;
  within(
    pool.query(
      `UPDATE tenants SET meta = meta || jsonb_build_object('chat_fallback', $2::text)
        WHERE tenant_id = $1 AND meta->>'chat_message' = $3`,
      [watch.tenantId, outcome, String(watch.message)],
    ),
    DB_CALL_MS,
  ).catch((err: Error) => console.error(`[console] free-chat outcome not stored: ${err.message}`));
}

/** Drops the workspace's watch and its outcome (the workspace is being replaced or was deleted). */
export function cancelAwait(tenantId: string): void {
  const watch = watches.get(tenantId);
  if (watch) stop(watch);
  watches.delete(tenantId);
}
