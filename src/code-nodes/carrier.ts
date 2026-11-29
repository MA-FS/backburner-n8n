// Turns a carrier HTTP response into an outcome, and works out how long to wait before trying again.
// The HTTP Request nodes run with "never error" and the full response, so the workflow, not the node,
// decides what a 409, a 429 or a Twilio 21610 means.
//
// The outcomes separate what is known from what is not:
//   sent      the provider accepted the message (it returned an id)
//   retry     the provider refused before doing anything (429), and the wait is short enough to sit out
//   defer     the same, but the provider asked for a longer wait (Retry-After): the caller re-queues it
//   unknown   the request may or may not have taken effect (timeout, 5xx, 409, 2xx without an id): look the
//             message up at the provider before deciding whether to send again
//   rejected  the provider refused this message for good (bad number, opted out at the carrier)
//   failed    retries are exhausted and there is evidence the message was not accepted

export type CarrierOutcome = {
  outcome: 'sent' | 'retry' | 'defer' | 'unknown' | 'rejected' | 'failed';
  /** Reason code for the ledger, e.g. 'carrier_rate_limited', 'carrier_error_21610'. */
  reason: string | null;
  provider_sid: string | null;
  /** Wait before the next attempt (retry and defer). */
  retry_after_ms: number;
  /** The recipient has opted out at the carrier: suppress them locally too. */
  suppress: boolean;
  http_status: number;
};

/** Longest wait a sender sits out inside one execution; anything longer is handed back to the outbox. */
export const IN_EXECUTION_WAIT_MAX_MS = 30_000;

export type HttpResponse = {
  statusCode: number;
  headers?: Record<string, unknown>;
  body?: unknown;
};

function header(headers: Record<string, unknown> | undefined, name: string): string | null {
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === name.toLowerCase()) return String(value);
  }
  return null;
}

/** A vendor's JSON body, read field by field: nothing in it is trusted. */
type JsonObject = Record<string, unknown>;

function asObject(body: unknown): JsonObject {
  if (body && typeof body === 'object') return body as JsonObject;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** The provider's own Retry-After (seconds or an HTTP date) in ms, uncapped; null when it sent none. */
export function retryAfterMs(headers: Record<string, unknown> | undefined, nowMs: number): number | null {
  const retryAfter = header(headers, 'retry-after');
  if (retryAfter === null) return null;
  const seconds = Number(retryAfter);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(retryAfter);
  return Number.isFinite(at) ? Math.max(0, at - nowMs) : null;
}

/**
 * Delay before attempt `attempt + 1`. A Retry-After header (seconds or an HTTP date) wins; GHL sends none
 * but reports X-RateLimit-Remaining / X-RateLimit-Interval-Milliseconds, so an exhausted 10-second window is
 * waited out. Otherwise exponential backoff with full jitter, capped.
 */
export function backoffMs(
  attempt: number,
  headers: Record<string, unknown> | undefined,
  nowMs: number,
  random: () => number = Math.random,
  baseMs = 1000,
  capMs = 30000,
): number {
  const retryAfter = header(headers, 'retry-after');
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.min(Math.max(0, seconds * 1000), capMs);
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) return Math.min(Math.max(0, at - nowMs), capMs);
  }
  if (header(headers, 'x-ratelimit-remaining') === '0') {
    const interval = Number(header(headers, 'x-ratelimit-interval-milliseconds') ?? 10000);
    return Math.min(Number.isFinite(interval) ? interval : 10000, capMs);
  }
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

/** Classifies a GHL `POST /conversations/messages` or Twilio `POST .../Messages.json` response. */
export function classifyCarrierResponse(
  provider: 'ghl' | 'twilio',
  response: HttpResponse,
  attempt: number,
  maxAttempts: number,
  nowMs: number,
  random: () => number = Math.random,
): CarrierOutcome {
  const raw = Number(response.statusCode);
  // No status at all: the request failed on our side (client timeout, connection reset) after it may have
  // reached the provider. That is ambiguous, never a rejection.
  const status = Number.isFinite(raw) ? raw : 0;
  const body = asObject(response.body);
  const base = { provider_sid: null, retry_after_ms: 0, suppress: false, http_status: status };

  if (status >= 200 && status < 300) {
    const sid = provider === 'ghl' ? (body.messageId ?? null) : (body.sid ?? null);
    // Accepted, but without an id the message cannot be tied to this request: look it up.
    if (!sid) return { ...base, outcome: 'unknown', reason: 'carrier_response_without_id' };
    if (provider === 'twilio' && body.status === 'failed') {
      return { ...base, outcome: 'failed', reason: `carrier_error_${body.error_code ?? 'unknown'}` };
    }
    return { ...base, outcome: 'sent', reason: null, provider_sid: String(sid) };
  }

  // Twilio: the handset replied STOP to this sender. Never retry, and suppress locally.
  if (provider === 'twilio' && Number(body.code) === 21610) {
    return { ...base, outcome: 'rejected', reason: 'carrier_error_21610', suppress: true };
  }
  // 409: the provider already has something for this request, so the first attempt may have gone out.
  if (status === 409) return { ...base, outcome: 'unknown', reason: 'carrier_conflict' };

  // 429: refused before anything happened, so a retry cannot double-send.
  if (status === 429) {
    const asked = retryAfterMs(response.headers, nowMs);
    if (asked !== null && asked > IN_EXECUTION_WAIT_MAX_MS) {
      return { ...base, outcome: 'defer', reason: 'carrier_rate_limited', retry_after_ms: asked };
    }
    if (attempt < maxAttempts) {
      return {
        ...base,
        outcome: 'retry',
        reason: 'carrier_rate_limited',
        retry_after_ms: backoffMs(attempt, response.headers, nowMs, random),
      };
    }
    return { ...base, outcome: 'failed', reason: 'carrier_rate_limited_retries_exhausted' };
  }

  // Timeouts and server errors are ambiguous: the provider may have accepted the message.
  if (status === 408 || status >= 500 || status === 0) {
    return {
      ...base,
      outcome: 'unknown',
      reason: `carrier_http_${status}`,
      retry_after_ms: backoffMs(attempt, response.headers, nowMs, random),
    };
  }
  const code = provider === 'twilio' && body.code ? `carrier_error_${body.code}` : `carrier_http_${status}`;
  return { ...base, outcome: 'rejected', reason: code };
}

export type ProviderMessage = {
  id: string;
  to: string | null;
  body: string;
  at: string | null;
  outbound: boolean;
};

/** The fields read from a GHL conversation message and from a Twilio Message resource. */
type GhlMessage = {
  id?: string;
  toNumber?: string | null;
  to?: string | null;
  body?: string;
  dateAdded?: string | null;
  direction?: string;
};
type TwilioMessage = {
  sid?: string;
  to?: string | null;
  body?: string;
  date_created?: string | null;
  direction?: string;
};

/**
 * Outbound messages from a provider lookup: GHL `GET /conversations/{id}/messages` ({ messages: { messages } })
 * or Twilio `GET .../Messages.json?To=&From=` ({ messages }).
 */
export function providerMessages(
  provider: 'ghl' | 'twilio',
  response: HttpResponse,
): ProviderMessage[] | null {
  const status = Number(response.statusCode);
  if (!(status >= 200 && status < 300)) return null;
  const body = asObject(response.body);
  if (provider === 'ghl') {
    const page = body.messages;
    const list = page && typeof page === 'object' ? (page as JsonObject).messages : undefined;
    if (!Array.isArray(list)) return null;
    return list.map((m: GhlMessage) => ({
      id: String(m.id ?? ''),
      to: m.toNumber ?? m.to ?? null,
      body: String(m.body ?? ''),
      at: m.dateAdded ?? null,
      outbound: m.direction === 'outbound',
    }));
  }
  const list = body.messages;
  if (!Array.isArray(list)) return null;
  return list.map((m: TwilioMessage) => ({
    id: String(m.sid ?? ''),
    to: m.to ?? null,
    body: String(m.body ?? ''),
    at: m.date_created ?? null,
    outbound: String(m.direction ?? '').startsWith('outbound'),
  }));
}

/** One carrier attempt as recorded by begin_dispatch (send_attempts): what the provider was actually given. */
export type AttemptRecord = {
  attempt_id: number | string;
  recipient: string | null;
  body: string;
  /** When the attempt started on the business clock (the clock the provider mocks stamp records with). */
  started_business_at: string | null;
  started_at?: string | null;
};

export type Reconciliation =
  | { result: 'found'; attempt_id: number | string; provider_sid: string }
  | { result: 'not_found'; attempt_id: null; provider_sid: null }
  | { result: 'inconclusive'; attempt_id: null; provider_sid: null; reason: string };

/**
 * Did one of a message's unanswered attempts reach the provider? Each attempt is matched on what it actually
 * handed over (its own body and recipient, from send_attempts), never on the text of the call doing the
 * lookup: a retry whose wording changed must still recognise the original. A provider message matches when it
 * is outbound, not already recorded against another message, has an attempt's body and recipient, and was
 * created no earlier than that attempt began (less a minute of clock skew).
 *
 * The answer is only `not_found` when the lookup is conclusive: the provider answered, and the page it
 * returned reaches back past the earliest attempt (a full page of newer messages could hide it). Anything
 * else is `inconclusive`, and the caller must treat the outcome as unknown (no resend).
 */
export function reconcileSend(
  provider: 'ghl' | 'twilio',
  lookup: { search?: HttpResponse | null; messages: HttpResponse | null },
  expected: {
    to: string;
    attempts: AttemptRecord[];
    knownIds: string[];
    /** GHL is searched by contact: without the contact's GHL id the search proves nothing. */
    contactKnown?: boolean;
    pageSize?: number;
    skewMs?: number;
  },
): Reconciliation {
  const none = { attempt_id: null, provider_sid: null } as const;
  if (provider === 'ghl' && expected.contactKnown === false) {
    return { result: 'inconclusive', ...none, reason: 'provider_contact_unknown' };
  }
  const skew = expected.skewMs ?? 60_000;
  const attempts = expected.attempts.filter((a) => a && typeof a.body === 'string');
  if (attempts.length === 0) return { result: 'inconclusive', ...none, reason: 'no_attempt_on_record' };
  if (provider === 'ghl' && lookup.search) {
    const status = Number(lookup.search.statusCode);
    if (!(status >= 200 && status < 300))
      return { result: 'inconclusive', ...none, reason: 'provider_lookup_failed' };
    const conversations = asObject(lookup.search.body).conversations;
    if (!Array.isArray(conversations))
      return { result: 'inconclusive', ...none, reason: 'provider_lookup_failed' };
    // GHL files every outbound SMS under the contact's conversation: no conversation, no message.
    if (conversations.length === 0) return { result: 'not_found', ...none };
  }
  const list = lookup.messages ? providerMessages(provider, lookup.messages) : null;
  if (!list) return { result: 'inconclusive', ...none, reason: 'provider_lookup_failed' };
  const known = new Set(expected.knownIds.map(String));
  const startOf = (a: AttemptRecord) => {
    const ms = Date.parse(String(a.started_business_at ?? a.started_at ?? ''));
    return Number.isNaN(ms) ? Number.NEGATIVE_INFINITY : ms;
  };
  for (const m of list) {
    if (!m.outbound || !m.id || known.has(m.id)) continue;
    const at = m.at ? Date.parse(m.at) : Number.NaN;
    const hit = attempts.find(
      (a) =>
        m.body.trim() === a.body.trim() &&
        (!m.to || m.to === (a.recipient ?? expected.to)) &&
        (Number.isNaN(at) || at >= startOf(a) - skew),
    );
    if (hit) return { result: 'found', attempt_id: hit.attempt_id, provider_sid: m.id };
  }
  // A full page whose every message is newer than the earliest attempt may not reach back far enough.
  const pageSize = expected.pageSize ?? 50;
  const earliest = Math.min(...attempts.map(startOf));
  const times = list.map((m) => (m.at ? Date.parse(m.at) : Number.NaN));
  if (list.length >= pageSize && times.every((t) => !Number.isNaN(t) && t >= earliest - skew)) {
    return { result: 'inconclusive', ...none, reason: 'lookup_page_incomplete' };
  }
  return { result: 'not_found', ...none };
}

export type SmtpOutcome = {
  outcome: 'accepted' | 'rejected' | 'unknown';
  reason: string | null;
  provider_sid: string | null;
};

/** SMTP errors that prove the server refused the message before taking it (nothing was queued). */
const SMTP_REFUSED: RegExp[] = [
  /\b(mail|recipient|rcpt) command failed\b/i,
  /\ball recipients were rejected\b/i,
  /\bno recipients defined\b/i,
  /\binvalid login\b|\bauthentication (failed|unsuccessful)\b|\b535\b/i,
  /\becon+refused\b|\benotfound\b|\beai_again\b/i,
  /\bgreeting never received\b/i,
  /\bmessage failed:? 5\d\d\b/i,
];

/** What n8n's Send Email node returns: the message id and recipients, or the error it caught. */
export type SmtpResult = {
  messageId?: string;
  accepted?: unknown[];
  rejected?: unknown[];
  response?: string;
  message?: string;
  error?: string | { message?: string; description?: string } | null;
};

/**
 * What an SMTP send's result proves. Accepted: the relay answered 250 to the message (n8n's Send Email node
 * returns the message id and the accepted recipients). Rejected: the relay refused the message or the
 * recipients before taking it, or the connection was never made. Everything else (a timeout, a dropped
 * connection, an error after the message was handed over) is unknown: the relay may have queued it, and
 * plain SMTP cannot be asked afterwards, so the key stays taken and nothing is resent.
 */
export function classifySmtpResult(out: SmtpResult | null | undefined): SmtpOutcome {
  const o = out ?? {};
  const err = o.error;
  if (!err) {
    const accepted = Array.isArray(o.accepted) ? o.accepted.length : null;
    const rejected = Array.isArray(o.rejected) ? o.rejected.length : 0;
    if (accepted === 0 && rejected > 0)
      return { outcome: 'rejected', reason: 'smtp_recipients_rejected', provider_sid: null };
    return { outcome: 'accepted', reason: null, provider_sid: o.messageId ? String(o.messageId) : null };
  }
  const detail = typeof err === 'string' ? [err] : [err.message, err.description];
  const text = [...detail, o.message].filter(Boolean).join(' ');
  if (SMTP_REFUSED.some((re) => re.test(text))) {
    return { outcome: 'rejected', reason: `smtp_refused: ${text.slice(0, 160)}`, provider_sid: null };
  }
  return {
    outcome: 'unknown',
    reason: `smtp_outcome_unknown: ${text.slice(0, 160) || 'no answer'}`,
    provider_sid: null,
  };
}
