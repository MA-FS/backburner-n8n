// Row shapes for the app schema (db/migrations). Columns that other components read or write are typed
// here; the SQL is the source of truth for constraints.
import { z } from 'zod';
import {
  AuMobile,
  AuState,
  Cents,
  ClientId,
  ConversationStage,
  E164,
  IanaTimezone,
  IsoDateTime,
  ReplyClass,
  SmsPurpose,
  TenantId,
  Uuid,
} from './common.js';

// ---- client_config policy blocks ---------------------------------------------------------------------
const HhMm = z.string().regex(/^([01][0-9]|2[0-3]):[0-5][0-9]$/);
const Weekday = z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']);
export const SendWindow = z.object({ days: z.array(Weekday).min(1), start: HhMm, end: HhMm });

export const ClientHours = z.object({
  /** Replies to a customer who messaged us (client policy, not law). Default 08:00-20:00 every day. */
  conversational: SendWindow,
  /** Reactivation touches. Default 09:00-17:00 Tue-Thu, in the recipient's state timezone. */
  reactivation: SendWindow,
  /** Business hours, for "we'll call you back" copy and handoff routing. */
  business: SendWindow,
});

export const ServiceArea = z.object({
  postcodes: z.array(z.string().regex(/^[0-9]{4}$/)),
  suburbs: z.array(z.string()),
});

export const PriceBookItem = z.object({
  code: z.string(),
  label: z.string(),
  /** Fixed price, or a "from" price when `from` is true. GST inclusive, AUD cents. */
  price_cents: Cents,
  from: z.boolean().default(false),
});

export const OnCall = z.object({
  name: z.string(),
  mobile: AuMobile,
  /** Fixed, approved safety scripts keyed by emergency type. The agent never writes safety advice. */
  safety_scripts: z.partialRecord(
    z.enum(['burst_pipe', 'gas_smell', 'no_hot_water', 'sewage', 'other']),
    z.string(),
  ),
});

export const ClientLimits = z.object({
  max_agent_turns: z.number().int().positive().default(8),
  max_segments: z.number().int().min(1).max(2).default(2),
  marketing_touches_per_week: z.number().int().nonnegative().default(2),
  sends_per_minute: z.number().int().positive().default(30),
  optout_circuit_breaker_rate: z.number().min(0).max(1).default(0.025),
  capacity_pause_utilisation: z.number().min(0).max(1).default(0.85),
  inferred_consent_max_age_days: z.object({ quote: z.number().int(), service: z.number().int() }).default({
    quote: 180,
    service: 548,
  }),
  debounce_seconds: z.number().int().nonnegative().default(4),
  /** How long a conversation turn owns its conversation between renewals (claim_turn); 120 when unset. */
  turn_lease_seconds: z.number().int().min(5).optional(),
  /** The opt-out circuit breaker only trips once this many contacts in the campaign have been touched. */
  optout_circuit_breaker_min_sample: z.number().int().positive().optional(),
});

/** client_config.settings. Vendor base URLs live here (not in env) because n8n expressions cannot read
 *  $env; production rows point at the real hosts, demo rows at the sandbox mocks. */
export const ClientSettings = z.looseObject({
  vendor_base_urls: z.object({
    ghl: z.string(), // https://services.leadconnectorhq.com
    servicem8: z.string(), // https://api.servicem8.com
    twilio: z.string(), // https://api.twilio.com
    hubspot: z.string(), // https://api.hubapi.com
  }),
  /** Shared secrets for webhook signature schemes that use them (demo values for the mocks). */
  webhook_secrets: z.object({
    twilio_auth_token: z.string().optional(),
    hubspot_client_secret: z.string().optional(),
    retell_api_key: z.string().optional(),
    servicem8_webhook_secret: z.string().optional(),
    /** HMAC secret the client's website signs lead form posts with (x-backburner-signature). */
    lead_form_secret: z.string().optional(),
  }),
  /** Demo / sandbox clients only: accept the committed fixture webhook keys and the per-visitor tenant header. */
  webhook_sandbox: z.boolean().optional(),
  /** Vendor account ids a webhook must name to be accepted for this client. */
  retell_agent_id: z.string().optional(),
  hubspot_portal_id: z.string().optional(),
  /** Staff names used in config (on_call.name, lead_owner) -> CRM user ids. */
  crm_owner_ids: z
    .record(z.string(), z.object({ ghl: z.string().optional(), hubspot: z.string().optional() }))
    .optional(),
  /** Web forms by form_id and what each may assert about SMS consent: 'express_checkbox' (an unticked opt-in
   *  box the form records) or 'none'. An unknown form_id is refused. */
  lead_forms: z.record(z.string(), z.object({ consent: z.enum(['express_checkbox', 'none']) })).optional(),
  ghl_api_version: z.string(), // GHL `Version` header, e.g. '2021-07-28'
  twilio_account_sid: z.string().optional(),
  /** Sent as StatusCallback on every Twilio message (this client's n8n twilio/message-status webhook). */
  twilio_status_callback_url: z.string().optional(),
  hubspot_pipeline_id: z.string().optional(),
  review_url: z.string().optional(),
  // Optional keys the shared workflows read, each with a default when absent.
  /** Messages API base for classification calls (the HTTP Request node cannot read the credential's URL). */
  llm_base_url: z.string().optional(),
  /** GHL documents `Version: 2021-04-15` for calendars and conversations, `2021-07-28` for the rest. */
  ghl_calendar_api_version: z.string().optional(),
  /** Pipeline stage ids per lead stage; ids are opaque per account. Default: the stage name itself. */
  ghl_stage_ids: z.record(z.string(), z.string()).optional(),
  hubspot_stage_ids: z.record(z.string(), z.string()).optional(),
  /** Carrier rate used for the ledger's cost_cents (segments x rate). */
  sms_cost_cents_per_segment: z.number().nonnegative().optional(),
  alert_email: z.string().optional(),
  /** SPKI DER base64: the key GHL publishes for webhook signatures (the fixture key is used only in sandbox mode). */
  ghl_webhook_public_key: z.string().optional(),
  booking_slot_minutes: z.number().int().positive().optional(),
  lead_owner: z.string().optional(),
  legal_name: z.string().optional(),
  abn: z.string().optional(),
  email_from: z.string().optional(),
  review_request_delay_minutes: z.number().nonnegative().optional(),
  synthetic_data: z.boolean().optional(),
  /** Per-message-template copy overrides, and per-campaign rules (auto_enqueue, consent, age window). */
  templates: z.record(z.string(), z.unknown()).optional(),
  campaigns: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

export const ClientConfig = z.object({
  tenant_id: TenantId,
  client_id: ClientId,
  display_name: z.string(),
  vertical: z.enum(['plumbing', 'dental']),
  agent_name: z.string(),
  sender_name: z.string(),
  timezone: IanaTimezone,
  sms_provider: z.enum(['ghl', 'twilio']),
  crm: z.enum(['ghl', 'hubspot']),
  sms_number: AuMobile,
  ghl_location_id: z.string().nullable(),
  ghl_calendar_id: z.string().nullable(),
  ghl_pipeline_id: z.string().nullable(),
  servicem8_enabled: z.boolean(),
  model_agent: z.string(),
  model_classify: z.string(),
  prompt_pack: z.string().regex(/^[a-z0-9-]+@[0-9]+$/),
  hours: ClientHours,
  service_area: ServiceArea,
  price_book: z.array(PriceBookItem),
  on_call: OnCall,
  limits: ClientLimits,
  settings: ClientSettings,
  active: z.boolean(),
});
export type ClientConfig = z.infer<typeof ClientConfig>;

// ---- core rows -------------------------------------------------------------------------------------------
export const Tenant = z.object({
  tenant_id: TenantId,
  kind: z.enum(['local', 'visitor']),
  created_at: IsoDateTime,
  expires_at: IsoDateTime.nullable(),
  last_seen_at: IsoDateTime,
  meta: z.record(z.string(), z.unknown()),
});

export const Contact = z.object({
  contact_id: Uuid,
  tenant_id: TenantId,
  client_id: ClientId,
  phone_e164: E164.nullable(),
  email: z.email().nullable(),
  first_name: z.string().nullable(),
  last_name: z.string().nullable(),
  suburb: z.string().nullable(),
  postcode: z.string().nullable(),
  state: AuState.nullable(),
  timezone: IanaTimezone.nullable(),
  is_commercial: z.boolean(),
  tags: z.array(z.string()),
  synthetic: z.boolean(),
});

export const ConsentEvent = z.object({
  tenant_id: TenantId,
  contact_id: Uuid,
  channel: z.enum(['sms', 'email', 'voice']),
  basis: z.enum(['express', 'inferred', 'withdrawn']),
  source: z.string(),
  occurred_at: IsoDateTime,
  evidence: z.record(z.string(), z.unknown()),
});

export const Suppression = z.object({
  tenant_id: TenantId,
  client_id: ClientId,
  contact_id: Uuid,
  channel: z.enum(['all', 'sms', 'email', 'voice']),
  reason: z.enum(['opt_out', 'complaint', 'wrong_number', 'carrier_block', 'manual']),
  source_message_id: Uuid.nullable(),
});

export const QualifiedFields = z.object({
  job_type: z.string().optional(),
  suburb: z.string().optional(),
  in_service_area: z.boolean().optional(),
  urgency: z.enum(['emergency', 'today', 'this_week', 'flexible']).optional(),
  owner_or_tenant: z.enum(['owner', 'tenant', 'landlord', 'property_manager']).optional(),
  preferred_time: z.string().optional(),
});

export const Conversation = z.object({
  conversation_id: Uuid,
  tenant_id: TenantId,
  client_id: ClientId,
  contact_id: Uuid,
  channel: z.enum(['sms', 'voice', 'web']),
  origin: z.enum(['inbound_sms', 'missed_call', 'lead_form', 'voice_call', 'reactivation']),
  stage: ConversationStage,
  status: z.enum(['open', 'closed']),
  fields: QualifiedFields,
  owner: z.string().nullable(),
  turn_count: z.number().int(),
  revision: z.number().int(),
});

export const Message = z.object({
  message_id: Uuid,
  tenant_id: TenantId,
  client_id: ClientId,
  conversation_id: Uuid.nullable(),
  contact_id: Uuid.nullable(),
  direction: z.enum(['inbound', 'outbound']),
  channel: z.enum(['sms', 'email']),
  purpose: SmsPurpose.nullable(),
  body: z.string(),
  provider: z.enum(['ghl', 'twilio', 'smtp']).nullable(),
  provider_sid: z.string().nullable(),
  /** Idempotency key claimed by sub-send-sms before the carrier call (unique per tenant). */
  business_key: z.string().nullable().optional(),
  segments: z.number().int().nullable(),
  encoding: z.enum(['GSM-7', 'UCS-2']).nullable(),
  status: z.enum(['received', 'queued', 'sent', 'delivered', 'failed', 'blocked']),
  author: z.enum(['customer', 'agent', 'template', 'staff']).nullable(),
  /** Outbound only: claimed -> dispatching -> accepted | rejected | failed | retry_wait, or unknown when an
   *  attempt's outcome could not be established (db/migrations/0004_dispatch_fencing.sql). */
  dispatch_state: z
    .enum(['claimed', 'dispatching', 'retry_wait', 'accepted', 'rejected', 'failed', 'unknown'])
    .nullable()
    .optional(),
});

export const InboxRow = z.object({
  inbox_id: z.number().int(),
  tenant_id: TenantId,
  client_id: ClientId.nullable(),
  source: z.enum(['ghl', 'twilio', 'servicem8', 'hubspot', 'retell', 'web_form']),
  event_type: z.string(),
  event_key: z.string(),
  raw_digest: z.string().regex(/^[0-9a-f]{64}$/),
  payload: z.unknown(),
  status: z.enum(['received', 'processing', 'done', 'ignored', 'failed']),
});

export const OutboxRow = z.object({
  outbox_id: z.number().int(),
  tenant_id: TenantId,
  client_id: ClientId,
  contact_id: Uuid,
  enrollment_id: Uuid.nullable(),
  business_key: z.string(),
  channel: z.enum(['sms', 'email']),
  purpose: z.enum(['marketing', 'transactional', 'conversational']),
  template: z.string(),
  payload: z.record(z.string(), z.unknown()),
  due_at: IsoDateTime,
  status: z.enum(['pending', 'leased', 'sent', 'held', 'cancelled', 'failed']),
  attempt: z.number().int(),
  hold_reason: z.string().nullable(),
});

export const Enrollment = z.object({
  enrollment_id: Uuid,
  tenant_id: TenantId,
  client_id: ClientId,
  contact_id: Uuid,
  campaign: z.string(),
  source_ref: z.string(),
  quoted_value_cents: Cents.nullable(),
  step: z.number().int(),
  status: z.enum(['active', 'replied', 'booked', 'completed', 'exited', 'suppressed']),
  exit_reason: z.string().nullable(),
  reply_class: ReplyClass.nullable(),
});

export const Booking = z.object({
  booking_id: Uuid,
  tenant_id: TenantId,
  client_id: ClientId,
  contact_id: Uuid,
  conversation_id: Uuid.nullable(),
  calendar_id: z.string(),
  slot_start: IsoDateTime,
  slot_end: IsoDateTime,
  idempotency_key: z.string(),
  provider_appointment_id: z.string().nullable(),
  status: z.enum(['pending', 'confirmed', 'cancelled']),
});

export const LedgerKind = z.enum([
  'consent_recorded',
  'opt_out',
  'suppression_applied',
  'send',
  'send_blocked',
  'send_held',
  'touch_cancelled',
  'llm_call',
  'emergency_escalation',
  'handoff',
  'review_request',
]);

export const LedgerRow = z.object({
  tenant_id: TenantId,
  client_id: ClientId,
  contact_id: Uuid.nullable(),
  kind: LedgerKind,
  channel: z.enum(['sms', 'email', 'voice']).nullable(),
  reason: z.string().nullable(),
  segments: z.number().int().nullable(),
  cost_cents: z.number().nullable(),
  ref: z.string().nullable(),
  detail: z.record(z.string(), z.unknown()),
});

export const IncidentClass = z.enum([
  'vendor_rate_limited',
  'vendor_unavailable',
  'auth',
  'validation',
  'timeout',
  'unknown',
]);

export const Incident = z.object({
  incident_id: z.number().int(),
  tenant_id: TenantId,
  client_id: ClientId.nullable(),
  workflow_id: z.string(),
  workflow_name: z.string().nullable(),
  execution_id: z.string().nullable(),
  node: z.string().nullable(),
  class: IncidentClass,
  message: z.string(),
  status: z.enum(['open', 'acknowledged', 'resolved']),
});
