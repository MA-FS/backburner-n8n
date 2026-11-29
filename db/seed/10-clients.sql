-- Demo clients for the local tenant (fictional businesses, synthetic data). Idempotent: re-applied on
-- every bootstrap. Visitor tenants on the hosted demo get copies of these rows.
-- :sandbox_url is supplied by the bootstrap (current_setting('backburner.sandbox_url')).
-- settings.llm_base_url is where classification calls go (the sandbox gateway here; https://api.anthropic.com
-- or a gateway in production). sms_cost_cents_per_segment is an illustrative carrier rate for the ROI report.

INSERT INTO client_config (
  tenant_id, client_id, display_name, vertical, agent_name, sender_name, timezone, sms_provider, crm,
  sms_number, ghl_location_id, ghl_calendar_id, ghl_pipeline_id, servicem8_enabled, model_agent,
  model_classify, prompt_pack, hours, service_area, price_book, on_call, limits, settings
) VALUES (
  'local', 'stringybark-plumbing', 'Stringybark Plumbing & Gas', 'plumbing', 'Sam', 'Stringybark Plumbing',
  'Australia/Melbourne', 'ghl', 'ghl', '+61491570006', 'loc-stringybark-demo', 'cal-stringybark-service',
  'pipe-stringybark-jobs', true, 'claude-sonnet-5-5', 'claude-haiku-5-5', 'plumbing@1',
  '{"conversational": {"days": ["mon","tue","wed","thu","fri","sat","sun"], "start": "08:00", "end": "20:00"},
    "reactivation":   {"days": ["tue","wed","thu"], "start": "09:00", "end": "17:00"},
    "business":       {"days": ["mon","tue","wed","thu","fri"], "start": "07:00", "end": "17:00"}}',
  '{"postcodes": ["3055","3056","3057","3058","3068","3070","3071","3072"],
    "suburbs": ["Brunswick West","Brunswick","Brunswick East","Coburg","Fitzroy North","Northcote","Thornbury","Preston"]}',
  '[{"code": "callout", "label": "Call-out and first 30 minutes", "price_cents": 12900, "from": false},
    {"code": "hws-service", "label": "Hot water system service", "price_cents": 22000, "from": true},
    {"code": "blocked-drain", "label": "Blocked drain (electric eel)", "price_cents": 26000, "from": true},
    {"code": "tap-washer", "label": "Tap washer or cartridge replacement", "price_cents": 15900, "from": true}]',
  '{"name": "Dan (on call)", "mobile": "+61491570313",
    "safety_scripts": {
      "burst_pipe": "If you can, turn off the water at the main stopcock (usually near the front boundary) and keep clear of any power points near the water. Our on-call plumber has your number and will call you within 10 minutes.",
      "gas_smell": "Please leave the property now and do not use switches, phones or flames inside. Once you are outside, call 000 if anyone is unwell or in danger. Our on-call plumber has your number and will call you within 10 minutes.",
      "no_hot_water": "Our on-call plumber has your details and will call you shortly to talk it through.",
      "sewage": "Please keep everyone away from the affected area. Our on-call plumber has your number and will call you within 10 minutes.",
      "other": "Our on-call plumber has your details and will call you shortly."}}',
  '{"max_agent_turns": 8, "max_segments": 2, "marketing_touches_per_week": 2, "sends_per_minute": 30,
    "optout_circuit_breaker_rate": 0.025, "capacity_pause_utilisation": 0.85,
    "inferred_consent_max_age_days": {"quote": 180, "service": 548}, "debounce_seconds": 4}',
  jsonb_build_object(
    'vendor_base_urls', jsonb_build_object(
      'ghl', current_setting('backburner.sandbox_url') || '/vendors/ghl',
      'servicem8', current_setting('backburner.sandbox_url') || '/vendors/servicem8',
      'twilio', current_setting('backburner.sandbox_url') || '/vendors/twilio',
      'hubspot', current_setting('backburner.sandbox_url') || '/vendors/hubspot'),
    'webhook_secrets', '{"twilio_auth_token": "twilio-local-auth-token", "retell_api_key": "retell-local-api-key", "servicem8_webhook_secret": "servicem8-local-webhook-secret", "lead_form_secret": "lead-form-local-secret"}'::jsonb,
    -- Demo client: the committed fixture keys are accepted, and so is the per-visitor tenant header.
    'webhook_sandbox', true,
    'retell_agent_id', 'agent_stringybark_after_hours',
    -- What each web form may assert about consent: this one has an unticked SMS-marketing checkbox.
    'lead_forms', '{"website-quote": {"consent": "express_checkbox"}}'::jsonb,
    'ghl_api_version', '2021-07-28',
    'ghl_calendar_api_version', '2021-04-15',
    'ghl_stage_ids', '{"new": "stg-stringybark-new", "qualified": "stg-stringybark-qualified", "booked": "stg-stringybark-booked", "won": "stg-stringybark-completed", "lost": "stg-stringybark-quoted"}'::jsonb,
    'llm_base_url', current_setting('backburner.sandbox_url') || '/llm',
    'booking_slot_minutes', 120,
    'sms_cost_cents_per_segment', 6,
    -- DEMO SETTING. Campaigns use express consent unless a client relies on inferred consent on purpose and writes
    -- down why. The demo does, so the consent-age gate can be seen working on synthetic quotes and jobs. A real
    -- client decides this at discovery; we recommend express consent (docs/COMPLIANCE.md).
    'campaigns', '{"stale-quote": {"allow_inferred_consent": true, "inferred_consent_basis": "Demo setting: quote requested in the last 180 days (synthetic data)."}, "annual-service": {"allow_inferred_consent": true, "inferred_consent_basis": "Demo setting: job completed in the last 18 months (synthetic data)."}}'::jsonb,
    -- GHL assignedTo takes a user id: the staff named in this config, mapped to the location's users.
    'crm_owner_ids', '{"Dan (on call)": {"ghl": "usr-stringybark-dan"}, "Office": {"ghl": "usr-stringybark-office"}}'::jsonb,
    'review_url', 'https://example.com/review/stringybark')
), (
  'local', 'quandong-street-dental', 'Quandong Street Dental', 'dental', 'Sam', 'Quandong Street Dental',
  'Australia/Brisbane', 'twilio', 'hubspot', '+61491570110', NULL, NULL, NULL, false, 'claude-sonnet-5-5',
  'claude-haiku-5-5', 'dental@1',
  '{"conversational": {"days": ["mon","tue","wed","thu","fri","sat"], "start": "08:00", "end": "19:00"},
    "reactivation":   {"days": ["tue","wed","thu"], "start": "09:00", "end": "17:00"},
    "business":       {"days": ["mon","tue","wed","thu","fri","sat"], "start": "08:00", "end": "17:30"}}',
  '{"postcodes": ["4000","4005","4006","4064","4101"],
    "suburbs": ["Brisbane City","New Farm","Fortitude Valley","Paddington","South Brisbane"]}',
  '[{"code": "new-patient-consult", "label": "New patient consult", "price_cents": 9900, "from": false},
    {"code": "hygiene", "label": "Check-up and clean", "price_cents": 23500, "from": true}]',
  '{"name": "Front desk", "mobile": "+61491570737",
    "safety_scripts": {
      "other": "Thanks for letting us know. For severe pain, swelling or bleeding that will not stop, please call 000 or go to your nearest emergency department. Our front desk will call you as soon as we open."}}',
  '{"max_agent_turns": 6, "max_segments": 2, "marketing_touches_per_week": 1, "sends_per_minute": 30,
    "optout_circuit_breaker_rate": 0.025, "capacity_pause_utilisation": 0.85,
    "inferred_consent_max_age_days": {"quote": 180, "service": 548}, "debounce_seconds": 4}',
  jsonb_build_object(
    'vendor_base_urls', jsonb_build_object(
      'ghl', current_setting('backburner.sandbox_url') || '/vendors/ghl',
      'servicem8', current_setting('backburner.sandbox_url') || '/vendors/servicem8',
      'twilio', current_setting('backburner.sandbox_url') || '/vendors/twilio',
      'hubspot', current_setting('backburner.sandbox_url') || '/vendors/hubspot'),
    'webhook_secrets', '{"twilio_auth_token": "twilio-local-auth-token", "hubspot_client_secret": "hubspot-local-client-secret", "lead_form_secret": "lead-form-local-secret"}'::jsonb,
    'webhook_sandbox', true,
    'hubspot_portal_id', '50000001',
    'lead_forms', '{"new-patient": {"consent": "none"}}'::jsonb,
    'ghl_api_version', '2021-07-28',
    'llm_base_url', current_setting('backburner.sandbox_url') || '/llm',
    'booking_slot_minutes', 60,
    'sms_cost_cents_per_segment', 6,
    'twilio_account_sid', 'AC00000000000000000000000000000000',
    -- Sent as StatusCallback on every message, so Twilio reports sent/delivered/undelivered back to n8n.
    'twilio_status_callback_url',
      rtrim(current_setting('backburner.n8n_webhook_url'), '/') || '/webhook/twilio/message-status',
    'hubspot_pipeline_id', 'default',
    -- DEMO SETTING (see above).
    'campaigns', '{"hygiene-recall": {"allow_inferred_consent": true, "inferred_consent_basis": "Demo setting: patient treated in the last 18 months (synthetic data)."}}'::jsonb,
    -- hubspot_owner_id takes an owner id (GET /crm/v3/owners).
    'crm_owner_ids', '{"Front desk": {"hubspot": "71000001"}, "Office": {"hubspot": "71000001"}, "Practice manager": {"hubspot": "71000002"}}'::jsonb,
    'review_url', 'https://example.com/review/quandong')
)
ON CONFLICT (tenant_id, client_id) DO UPDATE SET
  display_name = EXCLUDED.display_name, vertical = EXCLUDED.vertical, agent_name = EXCLUDED.agent_name,
  sender_name = EXCLUDED.sender_name, timezone = EXCLUDED.timezone, sms_provider = EXCLUDED.sms_provider,
  crm = EXCLUDED.crm, sms_number = EXCLUDED.sms_number, ghl_location_id = EXCLUDED.ghl_location_id,
  ghl_calendar_id = EXCLUDED.ghl_calendar_id, ghl_pipeline_id = EXCLUDED.ghl_pipeline_id,
  servicem8_enabled = EXCLUDED.servicem8_enabled, model_agent = EXCLUDED.model_agent,
  model_classify = EXCLUDED.model_classify, prompt_pack = EXCLUDED.prompt_pack, hours = EXCLUDED.hours,
  service_area = EXCLUDED.service_area, price_book = EXCLUDED.price_book, on_call = EXCLUDED.on_call,
  limits = EXCLUDED.limits, settings = EXCLUDED.settings, updated_at = now();
