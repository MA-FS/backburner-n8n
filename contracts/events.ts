// Console event schema. Workflows write rows to the `events` table; the console streams them over SSE.
//
// SSE: GET /events/stream (cookie session -> tenant). Each message is
//   event: trace
//   id: <event_id>
//   data: <ConsoleEvent JSON>
// Reconnects send Last-Event-ID and the console replays newer rows for that tenant only.
import { z } from 'zod';
import { ClientId, IsoDateTime, TenantId, Uuid } from './common.js';

/** Event types the console knows how to render specially. Any `domain.action` type is accepted and shown
 *  generically, so a new type never breaks the feed; add it here when the console should style it. */
export const KnownEventType = z.enum([
  // delivery
  'inbound.received',
  'inbound.duplicate',
  'inbound.debounced',
  'inbound.recovered',
  'call.missed',
  'lead.received',
  'signature.rejected',
  // conversation + agent
  'conversation.opened',
  'conversation.stage_changed',
  'agent.turn_started',
  'agent.turn_completed',
  'llm.call',
  'tool.check_availability',
  'tool.book_slot',
  'tool.handoff',
  'tool.handoff_refused',
  'agent.turn_skipped',
  'agent.turn_superseded',
  // deterministic guards
  'guard.opt_out',
  'guard.emergency',
  'guard.autoresponder',
  'guard.max_turns',
  'guard.injection_refused',
  'guard.post_check_failed',
  'guard.slot_offer',
  'guard.booking_confirmed',
  'guard.handoff',
  'guard.handoff_failed',
  'guard.suppressed',
  // sending
  'sms.sent',
  'sms.blocked',
  'sms.held',
  'sms.queued',
  'sms.queued_sent',
  'sms.unknown',
  'sms.status',
  'sms.failed',
  'email.sent',
  // outcomes
  'booking.created',
  'booking.duplicate_prevented',
  'crm.contact_upserted',
  'crm.opportunity_upserted',
  'crm.task_created',
  'crm.note_added',
  'crm.opportunity_won',
  // campaigns + compliance
  'campaign.enqueued',
  'campaign.gated',
  'campaign.touch_sent',
  'campaign.touch_held',
  'campaign.reply_classified',
  'campaign.paused',
  'campaign.touch_cancelled',
  'campaign.touch_failed',
  'campaign.touch_in_flight',
  'campaign.quote_accepted',
  'suppression.applied',
  'optout.recorded',
  'optout.touches_cancelled',
  'job.completed',
  'review.requested',
  'review.sent',
  'review.skipped',
  'voice.call_analyzed',
  // failure handling
  'vendor.retry',
  'incident.opened',
  // emitted by the console itself
  'scenario.started',
  'scenario.completed',
]);
export type KnownEventType = z.infer<typeof KnownEventType>;

export const EventType = z.string().regex(/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/);

export const ConsoleEvent = z.object({
  event_id: z.number().int().positive(),
  tenant_id: TenantId,
  client_id: ClientId.nullable(),
  type: EventType,
  /** One human-readable line for the trace, e.g. "SMS sent to +61491570156 (1 segment, GSM-7)". */
  summary: z.string().min(1).max(200),
  workflow_id: z.string().nullable(),
  /** n8n execution id; the console links it to the execution in the editor (local) or the JSON (hosted). */
  execution_id: z.string().nullable(),
  node: z.string().nullable(),
  conversation_id: Uuid.nullable(),
  contact_id: Uuid.nullable(),
  /** Type-specific detail. Never carries secrets; keep message bodies short. */
  payload: z.record(z.string(), z.unknown()),
  created_at: IsoDateTime,
});
export type ConsoleEvent = z.infer<typeof ConsoleEvent>;
