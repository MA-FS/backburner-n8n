// n8n workflow contracts: fixed ids, webhook paths, credential ids and the declared inputs/outputs of every
// sub-workflow (Execute Workflow Trigger). workflows/workflows.md is the human-readable copy of this file.
//
// Conventions for every sub-workflow:
//   * inputs are declared on the Execute Workflow Trigger with these exact names;
//   * tenant_id is always an input and is passed to every vendor call as the x-backburner-tenant header;
//   * output is a single item with the shape below (callers read `$json` of the Execute Workflow node).
import { z } from 'zod';
import {
  ClientId,
  ConversationStage,
  E164,
  IsoDate,
  IsoDateTime,
  ReplyClass,
  SmsPurpose,
  TenantId,
  Uuid,
} from './common.js';
import { ClientConfig, QualifiedFields } from './db.js';

export const CREDENTIALS = {
  appPostgres: { id: 'cred-app-postgres', type: 'postgres' },
  anthropic: { id: 'cred-anthropic', type: 'anthropicApi' },
  ghl: { id: 'cred-ghl', type: 'httpBearerAuth' },
  servicem8: { id: 'cred-servicem8', type: 'httpHeaderAuth' },
  twilio: { id: 'cred-twilio', type: 'httpBasicAuth' },
  hubspot: { id: 'cred-hubspot', type: 'httpBearerAuth' },
  smtp: { id: 'cred-smtp', type: 'smtp' },
  opsWebhook: { id: 'cred-ops-webhook', type: 'httpHeaderAuth' },
} as const;

/** Production webhook paths (served at <n8n>/webhook/<path>). Unique across all workflows. */
export const WEBHOOK_PATHS = {
  'in-ghl-inbound-message': ['ghl/inbound-message'],
  'in-twilio-inbound-sms': ['twilio/inbound-sms', 'twilio/message-status'],
  'in-missed-call': ['twilio/voice-status'],
  'in-lead-form': ['forms/lead'],
  'in-retell-call-analyzed': ['retell/call-analyzed'],
  'sync-servicem8-job-completed': ['servicem8/job-updated'],
  'campaign-reactivation-enqueue': ['ops/reactivation-enqueue'],
  'campaign-outbox-drain': ['ops/outbox-drain'],
  'ops-inbox-sweep': ['ops/inbox-sweep'],
  'ops-call-workflow': ['ops/call-workflow'],
} as const;

const Base = z.object({ tenant_id: TenantId, client_id: ClientId });

// ---- shared sub-workflows ---------------------------------------------------------------------------------
export const LoadClientConfigInput = z.object({
  tenant_id: TenantId,
  /** Any one of these identifies the client; the others are empty strings. */
  client_id: z.string(),
  ghl_location_id: z.string(),
  sms_number: z.string(),
});
export const LoadClientConfigOutput = z.object({
  found: z.boolean(),
  config: ClientConfig.nullable(),
  /** The tenant's business time: its demo clock when one is set (`demo_now()`), otherwise real time. */
  now: z.string().optional(),
});

export const SignatureScheme = z.enum([
  'ghl-ed25519',
  'twilio-hmac-sha1',
  'hubspot-v3',
  'retell',
  'servicem8',
  'lead-form',
]);
export const VerifySignatureInput = z.object({
  scheme: SignatureScheme,
  /** Exact request body bytes as UTF-8 (Webhook node "Raw Body" option). */
  raw_body: z.string(),
  headers: z.record(z.string(), z.string()),
  /** Full public URL the vendor called (Twilio and HubSpot sign over it). */
  url: z.string(),
  tenant_id: TenantId,
  /** Empty string when the client is not known yet (secrets are then looked up by vendor identifiers). */
  client_id: z.string(),
});
/**
 * A valid signature is always bound to exactly one client (`client_id`, the client the signed vendor account
 * belongs to; callers load that client). `account` is the vendor account the payload names (GHL location,
 * Twilio AccountSid, HubSpot portal, Retell agent, the lead form's client), when it names one.
 */
export const VerifySignatureOutput = z.discriminatedUnion('valid', [
  z.object({
    scheme: SignatureScheme,
    valid: z.literal(true),
    reason: z.null(),
    client_id: ClientId,
    account: z.string().nullable(),
  }),
  z.object({
    scheme: SignatureScheme,
    valid: z.literal(false),
    reason: z.string(),
    client_id: z.null(),
    account: z.string().nullable(),
  }),
]);

export const SendSmsInput = Base.extend({
  /** Empty string if the contact is not stored yet. */
  contact_id: z.string(),
  to: E164,
  body: z.string().min(1),
  purpose: SmsPurpose,
  conversation_id: z.string(),
  /** Idempotency key; the same key never sends twice. e.g. 'reply:<inbound message id>'. */
  business_key: z.string().min(1),
  source_workflow: z.string(),
  /** Campaign touches: the outbox row and lease the drain claimed it under ('' otherwise). Every carrier
   *  attempt re-checks that the lease is still held. */
  outbox_id: z.string().optional(),
  lease_token: z.string().optional(),
  /** The conversation turn's ownership token ('' when the caller holds no turn). A turn that has lost its
   *  conversation to another turn is refused before it acts. */
  turn_token: z.string().optional(),
});
export const SendSmsOutput = z.object({
  /** sent: accepted by the provider (possibly found by a lookup after an unanswered attempt). duplicate: an
   *  earlier send with this key was accepted. in_progress: another execution holds the key; try later.
   *  unknown: an attempt went out and neither its answer nor a provider lookup settled it; never resent
   *  automatically. */
  status: z.enum(['sent', 'blocked', 'held', 'failed', 'duplicate', 'in_progress', 'unknown']),
  /** e.g. 'suppressed', 'no_consent', 'outside_window', 'too_many_segments', 'carrier_error_21610'. */
  reason: z.string().nullable(),
  message_id: Uuid.nullable(),
  provider: z.enum(['ghl', 'twilio']),
  provider_sid: z.string().nullable(),
  segments: z.number().int(),
  encoding: z.enum(['GSM-7', 'UCS-2']),
  normalised_body: z.string(),
  /** When a held send may next go (the recipient's window opening, or the carrier's Retry-After), on the
   *  tenant's business clock; else null. */
  retry_at: z.string().nullable().optional(),
  /** A held conversational reply is queued in the outbox for retry_at (not dropped): its outbox id. */
  queued_outbox_id: z.number().int().nullable().optional(),
});

export const SendEmailInput = Base.extend({
  contact_id: z.string(),
  to: z.string(),
  from: z.string(),
  subject: z.string(),
  text: z.string(),
  purpose: z.string(),
  business_key: z.string().min(1),
  outbox_id: z.string(),
  lease_token: z.string(),
  source_workflow: z.string(),
});
export const SendEmailOutput = z.object({
  status: z.enum(['sent', 'blocked', 'failed', 'duplicate', 'in_progress', 'unknown']),
  reason: z.string().nullable(),
  message_id: z.string().nullable(),
  provider_sid: z.string().nullable(),
});

export const InboundTurnInput = Base.extend({
  conversation_id: z.string(),
  contact_id: z.string(),
  /** The newest stored inbound message (only the execution holding it takes the turn). */
  message_id: z.string(),
  source: z.enum(['ghl', 'twilio']),
  /** Quiet period before the turn; '' = the client's limits.debounce_seconds. */
  wait_seconds: z.string(),
  /** 'true' from ops-inbox-sweep: take the conversation's unfinished messages whatever was answered since. */
  recovery: z.string().optional(),
});

export const CrmUpsertLeadInput = Base.extend({
  contact: z.object({
    contact_id: z.string(),
    phone_e164: E164.optional(),
    email: z.string().optional(),
    first_name: z.string().optional(),
    last_name: z.string().optional(),
    suburb: z.string().optional(),
    state: z.string().optional(),
  }),
  /** Empty object = contact only. */
  opportunity: z.object({
    local_id: z.string().optional(),
    name: z.string().optional(),
    stage: z.enum(['new', 'qualified', 'booked', 'won', 'lost']).optional(),
    value_cents: z.number().int().optional(),
    owner: z.string().optional(),
  }),
  /** Empty object = no task. */
  task: z.object({
    title: z.string().optional(),
    due_at: IsoDateTime.optional(),
    assignee: z.string().optional(),
  }),
  note: z.string(),
  source: z.string(),
});
export const CrmUpsertLeadOutput = z.object({
  crm: z.enum(['ghl', 'hubspot']),
  contact_external_id: z.string(),
  opportunity_external_id: z.string().nullable(),
  task_external_id: z.string().nullable(),
  created: z.boolean(),
});

// ---- agent ------------------------------------------------------------------------------------------------
export const AgentTurnInput = Base.extend({
  conversation_id: Uuid,
  contact_id: Uuid,
  /** Debounced inbound text: every message that arrived inside the debounce window, joined by newlines. */
  inbound_text: z.string(),
  inbound_message_ids: z.array(z.string()),
  trigger: z.enum(['inbound', 'missed_call', 'lead_form', 'reactivation_interested']),
  /** Normally client_config.model_agent; passed explicitly so evals can compare models. */
  model: z.string(),
  /** e.g. 'plumbing@1'. The system prompt's first line is `prompt_version: <this>` (replay key). */
  prompt_version: z.string(),
  /** The conversation turn's ownership token ('' when the caller holds no turn). A turn that has lost its
   *  conversation to another turn is refused before it acts. */
  turn_token: z.string().optional(),
});
export const AgentTurnOutput = z.object({
  /** lost: another turn owns the conversation now; this one sent, booked and saved nothing. */
  action: z.enum(['replied', 'handoff', 'emergency', 'opted_out', 'ignored', 'lost']),
  reply_text: z.string().nullable(),
  fields: QualifiedFields,
  stage: ConversationStage,
  send_result: SendSmsOutput.nullable(),
});

export const CheckAvailabilityInput = Base.extend({
  date_from: IsoDate,
  date_to: IsoDate,
  /** The calling agent turn (its sub-agent-turn execution id, passed by the workflow, not by the model): a
   *  later call in the same turn for the same dates that gets the same calendar answer is told so. */
  turn_execution: z.string().optional(),
});
export const CheckAvailabilityOutput = z.object({
  timezone: z.string(),
  slots: z.array(z.object({ start: IsoDateTime, end: IsoDateTime })),
  /** Why there are no slots (no calendar connected, the calendar unavailable, none free). */
  note: z.string().optional(),
  /** Set only when an earlier call this turn for these dates got the same calendar answer: tells the model
   *  to reply instead of asking again. */
  already_answered: z.string().optional(),
});

export const BookSlotInput = Base.extend({
  conversation_id: Uuid,
  slot_start: IsoDateTime,
  /** Ignored: the length comes from the stored offer. */
  slot_end: IsoDateTime,
  /** What the customer wrote this turn (passed by the agent workflow, not by the model): it must pick the slot. */
  customer_text: z.string().optional(),
  /** The conversation turn's ownership token ('' when the caller holds no turn). A turn that has lost its
   *  conversation to another turn is refused before it acts. */
  turn_token: z.string().optional(),
});
export const BookSlotOutput = z.object({
  booked: z.boolean(),
  booking_id: Uuid.nullable(),
  slot_start: IsoDateTime,
  /** e.g. 'slot_taken', 'not_offered' (not in the last offer set the customer received, or not chosen
   *  affirmatively by the customer), 'turn_lost', 'duplicate' (already booked: booked=true, same booking_id). */
  reason: z.string().nullable(),
});

export const HandoffInput = Base.extend({
  conversation_id: Uuid,
  reason: z.string(),
  summary: z.string(),
  /** The conversation turn's ownership token ('' when the caller holds no turn). A turn that has lost its
   *  conversation to another turn is refused before it acts. */
  turn_token: z.string().optional(),
  /** The calling agent turn (its sub-agent-turn execution id, passed by the workflow, not by the model). The
   *  hand-off, or its refusal, is traced with it, so the turn can read back what it asked for. */
  turn_execution: z.string().optional(),
});
export const HandoffOutput = z.object({ handed_off: z.boolean(), task_external_id: z.string().nullable() });

// ---- campaigns --------------------------------------------------------------------------------------------
export const ReplyClassifyInput = Base.extend({
  contact_id: Uuid,
  enrollment_id: z.string(),
  message_text: z.string(),
  /** The conversation turn's ownership token ('' when the caller holds no turn). A turn that has lost its
   *  conversation to another turn is refused before it acts. */
  turn_token: z.string().optional(),
});
export const ReplyClassifyOutput = z.object({
  /** 'emergency' is not a reply class: the deterministic emergency rule caught it and the agent handled it. */
  class: z.union([ReplyClass, z.literal('emergency')]),
  confidence: z.number().min(0).max(1),
  /** rule = deterministic pre-check (e.g. STOP), llm = model, fallback = model failed validation twice. */
  source: z.enum(['rule', 'llm', 'fallback']),
});

// ---- ops ---------------------------------------------------------------------------------------------------
export const CallWorkflowRequest = z.object({
  workflow_id: z.string(),
  inputs: z.record(z.string(), z.unknown()),
});

export const SUB_WORKFLOWS = {
  'sub-load-client-config': { input: LoadClientConfigInput, output: LoadClientConfigOutput },
  'sub-verify-signature': { input: VerifySignatureInput, output: VerifySignatureOutput },
  'sub-send-sms': { input: SendSmsInput, output: SendSmsOutput },
  'sub-send-email': { input: SendEmailInput, output: SendEmailOutput },
  'sub-inbound-turn': { input: InboundTurnInput, output: z.object({}).passthrough() },
  'sub-crm-upsert-lead': { input: CrmUpsertLeadInput, output: CrmUpsertLeadOutput },
  'sub-agent-turn': { input: AgentTurnInput, output: AgentTurnOutput },
  'tool-check-availability': { input: CheckAvailabilityInput, output: CheckAvailabilityOutput },
  'tool-book-slot': { input: BookSlotInput, output: BookSlotOutput },
  'tool-handoff': { input: HandoffInput, output: HandoffOutput },
  'campaign-reply-classify': { input: ReplyClassifyInput, output: ReplyClassifyOutput },
} as const;

/** Every workflow id in the project. File name = `workflows/<id>.json`. */
export const WORKFLOW_IDS = [
  'ops-error-handler',
  'ops-call-workflow',
  'sub-load-client-config',
  'sub-verify-signature',
  'sub-send-sms',
  'sub-send-email',
  'sub-crm-upsert-lead',
  'tool-check-availability',
  'tool-book-slot',
  'tool-handoff',
  'sub-agent-turn',
  'campaign-reply-classify',
  'sub-inbound-turn',
  'in-ghl-inbound-message',
  'in-twilio-inbound-sms',
  'in-missed-call',
  'in-lead-form',
  'in-retell-call-analyzed',
  'campaign-reactivation-enqueue',
  'campaign-outbox-drain',
  'ops-inbox-sweep',
  'sync-servicem8-job-completed',
] as const;
