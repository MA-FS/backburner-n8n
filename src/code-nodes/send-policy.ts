// The send-time compliance gate. Every SMS passes through this function before a carrier sees it, whatever
// workflow produced it. It is deliberately boring: deterministic rules, checked in a fixed order, each with a
// reason code that lands in the ledger.
import { type PreparedSms, prepareSms } from './gsm7.js';
import { checkSendWindow, recipientTimezone, type SendWindow } from './send-window.js';

export type SmsPurpose = 'conversational' | 'marketing' | 'transactional' | 'emergency';
export type ConsentBasis = 'express' | 'inferred' | 'withdrawn';

export type SendPolicyInput = {
  purpose: SmsPurpose;
  body: string;
  now: string;
  max_segments: number;
  client_timezone: string;
  hours: { conversational: SendWindow; reactivation: SendWindow };
  contact: { timezone?: string | null; state?: string | null } | null;
  /** Channels with an active suppression for this contact: 'all', 'sms', ... */
  suppressed_channels: string[];
  /** Latest SMS consent basis on record, or null if there is none. */
  consent_basis: ConsentBasis | null;
  marketing_sends_last_7_days: number;
  marketing_touches_per_week: number;
  /** A message with this business key was already sent. */
  already_sent: boolean;
};

export type SendDecision = {
  decision: 'send' | 'blocked' | 'held' | 'duplicate';
  /** Reason code, e.g. 'suppressed', 'no_consent', 'outside_window'. Null when sending. */
  reason: string | null;
  /** For held sends: the earliest time a retry can succeed (ISO), when known. */
  retry_at: string | null;
  timezone: string | null;
  local_time: string | null;
  sms: PreparedSms;
};

/**
 * Rules, in order:
 *  1. a business key that already sent is a duplicate (idempotency);
 *  2. an empty body after normalisation is blocked;
 *  3. a suppressed contact is blocked, unless the message is an emergency safety script;
 *  4. withdrawn consent blocks everything but emergencies; marketing also needs consent on record;
 *  5. a body over the client's segment cap is blocked (callers rewrite, the gate never truncates);
 *  6. the send window, in the recipient's timezone: reactivation hours for marketing, conversational hours
 *     otherwise. Marketing to an unknown timezone is held; replies fall back to the business timezone.
 *     Emergencies ignore the window;
 *  7. marketing is held once the weekly per-contact cap is reached.
 */
export function decideSend(input: SendPolicyInput): SendDecision {
  const sms = prepareSms(input.body, input.max_segments);
  const emergency = input.purpose === 'emergency';
  const marketing = input.purpose === 'marketing';
  const result = (
    decision: SendDecision['decision'],
    reason: string | null,
    extra: Partial<SendDecision> = {},
  ): SendDecision => ({ decision, reason, retry_at: null, timezone: null, local_time: null, sms, ...extra });

  if (input.already_sent) return result('duplicate', 'business_key_already_sent');
  if (sms.normalised_body === '') return result('blocked', 'empty_body');

  const suppressed = input.suppressed_channels.some((c) => c === 'all' || c === 'sms');
  if (suppressed && !emergency) return result('blocked', 'suppressed');
  if (input.consent_basis === 'withdrawn' && !emergency) return result('blocked', 'consent_withdrawn');
  if (marketing && input.consent_basis === null) return result('blocked', 'no_consent');

  if (!sms.within_cap) return result('blocked', 'too_many_segments');

  if (!emergency) {
    const contactTz = recipientTimezone(input.contact ?? {});
    if (marketing && !contactTz) return result('held', 'unknown_timezone');
    const timezone = contactTz ?? input.client_timezone;
    const window = marketing ? input.hours.reactivation : input.hours.conversational;
    const check = checkSendWindow(input.now, timezone, window);
    if (!check.open) {
      return result('held', 'outside_window', {
        retry_at: check.next_open_at,
        timezone,
        local_time: check.local_time,
      });
    }
    if (marketing && input.marketing_sends_last_7_days >= input.marketing_touches_per_week) {
      return result('held', 'weekly_cap_reached', { timezone, local_time: check.local_time });
    }
    return result('send', null, { timezone, local_time: check.local_time });
  }
  return result('send', null);
}

export type ExistingSend = {
  dispatch_state?: string | null;
  status?: string | null;
  dispatch_until?: string | null;
  created_at?: string | null;
} | null;

/**
 * What an earlier message with the same business key means for this send:
 *   none         no earlier message, or one that never reached a carrier (failed, refused): claim the key
 *   accepted     the provider accepted it: this send is a duplicate
 *   in_progress  another execution holds the key and its deadline has not passed: leave it alone
 *   reconcile    an attempt went out and no answer was recorded (the worker died mid-call, or the provider
 *                lookup failed): ask the provider before deciding anything
 * A claim whose deadline passed without any attempt (`claimed`, `retry_wait`) is `none`: no request is in
 * flight, so the key can be taken over.
 */
export function classifyExistingSend(
  existing: ExistingSend,
  nowMs: number,
): 'none' | 'accepted' | 'in_progress' | 'reconcile' {
  if (!existing) return 'none';
  // A row written with only `status` reads as the messages_dispatch_default trigger fills it in: the dispatch
  // state its status maps to, and a deadline two minutes after it was created.
  const fromStatus: Record<string, string> = {
    queued: 'claimed',
    sent: 'accepted',
    delivered: 'accepted',
    failed: 'failed',
    blocked: 'rejected',
  };
  const state = existing.dispatch_state ?? fromStatus[String(existing.status)] ?? 'failed';
  const untilRaw =
    existing.dispatch_until ??
    (existing.created_at ? new Date(Date.parse(existing.created_at) + 2 * 60_000).toISOString() : null);
  const live = untilRaw !== null && Date.parse(untilRaw) > nowMs;
  if (state === 'accepted') return 'accepted';
  if (state === 'unknown') return 'reconcile';
  if (state === 'dispatching') return live ? 'in_progress' : 'reconcile';
  if (state === 'claimed' || state === 'retry_wait') return live ? 'in_progress' : 'none';
  return 'none';
}
