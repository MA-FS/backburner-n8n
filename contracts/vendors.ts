// Inbound vendor payloads: only the fields the workflows key on (identity, dedupe, routing) are required.
// Schemas are loose (unknown fields pass through) so the mocks can carry the full documented payload.
// `verified` notes the date each shape was checked against the vendor's live documentation.
import { z } from 'zod';

/** GoHighLevel InboundMessage webhook. verified 2026-11-28:
 *  https://marketplace.gohighlevel.com/docs/webhook/InboundMessage
 *  Signed with Ed25519 over the raw body, base64 in X-GHL-Signature (the legacy X-WH-Signature RSA header
 *  was retired on 2026-09-01): https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide */
export const GhlInboundMessage = z.looseObject({
  type: z.literal('InboundMessage'),
  locationId: z.string(),
  contactId: z.string(),
  conversationId: z.string(),
  /** Dedupe key. */
  messageId: z.string(),
  messageType: z.string(), // 'SMS' | 'CALL' | 'Email' | ...
  direction: z.literal('inbound'),
  body: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  /** CALL messages: 'completed' when answered, 'voicemail' when unanswered (the missed-call trigger). */
  status: z.string().optional(),
  callStatus: z.string().optional(),
  callDuration: z.number().optional(),
  dateAdded: z.string(),
});

/** Twilio inbound SMS (application/x-www-form-urlencoded). verified 2026-11-28:
 *  https://www.twilio.com/docs/messaging/guides/webhook-request
 *  Signed with X-Twilio-Signature: base64 HMAC-SHA1(auth token, full URL + POST params sorted by name, each
 *  name+value appended): https://www.twilio.com/docs/usage/security. Respond with TwiML (an empty
 *  <Response/> sends no reply). SmsSid / SmsMessageSid are deprecated copies of MessageSid. */
export const TwilioInboundSms = z.looseObject({
  MessageSid: z.string(), // dedupe key
  AccountSid: z.string(),
  MessagingServiceSid: z.string().optional(),
  From: z.string(),
  To: z.string(),
  Body: z.string(),
  NumMedia: z.string().optional(),
  NumSegments: z.string().optional(),
  SmsSid: z.string().optional(),
  SmsMessageSid: z.string().optional(),
  FromCity: z.string().optional(),
  FromState: z.string().optional(),
  FromCountry: z.string().optional(),
  ToCountry: z.string().optional(),
});

/** Twilio message status callback (form-encoded, signed like inbound SMS). verified 2026-11-28:
 *  https://www.twilio.com/docs/messaging/guides/outbound-message-status-in-status-callbacks
 *  Sent on each change after creation (no callback for the initial queued/accepted). ErrorCode is present
 *  for failed/undelivered; RawDlrDoneDate (YYMMDDhhmm) for delivered/undelivered SMS. */
export const TwilioMessageStatus = z.looseObject({
  MessageSid: z.string(),
  AccountSid: z.string(),
  From: z.string(),
  To: z.string(),
  MessageStatus: z.enum([
    'queued',
    'sending',
    'sent',
    'delivered',
    'undelivered',
    'failed',
    'read',
    'canceled',
    'accepted',
    'scheduled',
  ]),
  ErrorCode: z.string().optional(),
  RawDlrDoneDate: z.string().optional(),
});

/** Twilio voice status callback; CallStatus 'no-answer' | 'busy' triggers the missed-call text-back.
 *  verified 2026-11-28 (status values): https://www.twilio.com/docs/voice/api/call-resource#statuscallback
 *  Callbacks can arrive out of order; SequenceNumber starts at 0. */
export const TwilioVoiceStatus = z.looseObject({
  CallSid: z.string(), // dedupe key (with CallStatus)
  AccountSid: z.string().optional(),
  From: z.string(),
  To: z.string(),
  CallStatus: z.enum([
    'queued',
    'ringing',
    'in-progress',
    'canceled',
    'completed',
    'busy',
    'no-answer',
    'failed',
  ]),
  Direction: z.string().optional(),
  CallDuration: z.string().optional(),
  Timestamp: z.string().optional(),
  CallbackSource: z.string().optional(),
  SequenceNumber: z.string().optional(),
});

/** ServiceM8 object webhook: thin (only the uuid and the names of the changed fields; re-fetch the record
 *  from resource_url). `time` is UTC "YYYY-MM-DD HH:MM:SS"; `entry` holds a single object. ServiceM8 does
 *  not sign deliveries: Backburner registers the callback URL with a secret `token` query parameter.
 *  verified 2026-11-28: https://developer.servicem8.com/docs/webhooks-overview */
export const ServiceM8WebhookEvent = z.looseObject({
  object: z.string(),
  entry: z
    .array(z.looseObject({ uuid: z.string(), changed_fields: z.array(z.string()), time: z.string() }))
    .min(1),
  resource_url: z.string(),
});

/** Retell `call_analyzed` webhook: the full call object including `call_analysis`. Signed with
 *  X-Retell-Signature "v=<epoch ms>,d=<hex HMAC-SHA256(api key, raw body + timestamp)>", 5-minute window.
 *  Retried up to 3 times if no 2xx within 10 s. verified 2026-11-28:
 *  https://docs.retellai.com/features/webhook-overview, https://docs.retellai.com/features/secure-webhook,
 *  https://docs.retellai.com/api-references/get-call */
export const RetellCallAnalyzed = z.looseObject({
  event: z.literal('call_analyzed'),
  call: z.looseObject({
    call_id: z.string(), // dedupe key
    agent_id: z.string(),
    call_type: z.enum(['phone_call', 'web_call']),
    call_status: z.enum(['registered', 'not_connected', 'ongoing', 'ended', 'error']),
    from_number: z.string().optional(),
    to_number: z.string().optional(),
    direction: z.enum(['inbound', 'outbound']).optional(),
    start_timestamp: z.number().int().optional(),
    end_timestamp: z.number().int().optional(),
    duration_ms: z.number().int().optional(),
    disconnection_reason: z.string().optional(),
    transcript: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    retell_llm_dynamic_variables: z.record(z.string(), z.unknown()).optional(),
    call_analysis: z.looseObject({
      call_summary: z.string().optional(),
      in_voicemail: z.boolean().optional(),
      user_sentiment: z.enum(['Negative', 'Positive', 'Neutral', 'Unknown']).optional(),
      call_successful: z.boolean().optional(),
      custom_analysis_data: z.record(z.string(), z.unknown()).optional(),
    }),
  }),
});

/** Web lead form posted by the client's website (our own contract, not a vendor's). */
export const LeadForm = z.object({
  form_id: z.string(),
  submission_id: z.string(), // dedupe key
  client_id: z.string(),
  name: z.string(),
  phone: z.string(),
  email: z.string().optional(),
  suburb: z.string().optional(),
  message: z.string(),
  consent_sms: z.boolean(),
  submitted_at: z.string(),
});
