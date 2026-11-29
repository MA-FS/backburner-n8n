-- Backburner application schema (app database). n8n keeps its own state in the separate `n8n` database.
--
-- Conventions
--   * Every table carries tenant_id. Locally there is one tenant ('local'); on the hosted demo each visitor
--     session is its own tenant, and deleting the tenants row cascades to everything it owns.
--   * Times are timestamptz. Money is integer cents (AUD) unless the column says otherwise.
--   * Status columns are text with CHECK constraints so the allowed values are visible in one place.
--   * Natural idempotency keys are UNIQUE so workflows can use INSERT ... ON CONFLICT DO NOTHING.


-- ---------------------------------------------------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE tenants (
  tenant_id   text PRIMARY KEY CHECK (tenant_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  kind        text NOT NULL DEFAULT 'visitor' CHECK (kind IN ('local', 'visitor')),
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,                       -- NULL = never (the local tenant)
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  meta        jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX tenants_expires_idx ON tenants (expires_at) WHERE expires_at IS NOT NULL;

INSERT INTO tenants (tenant_id, kind) VALUES ('local', 'local');

-- One row per client business per tenant. A new client is a new row plus credentials.
CREATE TABLE client_config (
  tenant_id        text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id        text NOT NULL CHECK (client_id ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  display_name     text NOT NULL,
  vertical         text NOT NULL CHECK (vertical IN ('plumbing', 'dental')),
  agent_name       text NOT NULL,                -- e.g. 'Sam'
  sender_name      text NOT NULL,                -- sender identification used in every commercial message
  timezone         text NOT NULL,                -- business IANA timezone, e.g. 'Australia/Melbourne'
  sms_provider     text NOT NULL DEFAULT 'ghl' CHECK (sms_provider IN ('ghl', 'twilio')),
  crm              text NOT NULL DEFAULT 'ghl' CHECK (crm IN ('ghl', 'hubspot')),
  sms_number       text NOT NULL CHECK (sms_number ~ '^\+61[0-9]{9}$'), -- dedicated two-way mobile number
  ghl_location_id  text,
  ghl_calendar_id  text,
  ghl_pipeline_id  text,
  servicem8_enabled boolean NOT NULL DEFAULT false,
  model_agent      text NOT NULL DEFAULT 'claude-sonnet-5-5',
  model_classify   text NOT NULL DEFAULT 'claude-haiku-5-5',
  prompt_pack      text NOT NULL,                -- e.g. 'plumbing@1', resolved from prompts/
  -- Policy and catalogue blocks. Shapes are defined in contracts/db.ts (ClientSettings).
  hours            jsonb NOT NULL DEFAULT '{}'::jsonb,   -- conversational + reactivation windows
  service_area     jsonb NOT NULL DEFAULT '{}'::jsonb,   -- suburbs / postcodes served
  price_book       jsonb NOT NULL DEFAULT '[]'::jsonb,   -- the only prices the agent may quote
  on_call          jsonb NOT NULL DEFAULT '{}'::jsonb,   -- emergency escalation contacts
  limits           jsonb NOT NULL DEFAULT '{}'::jsonb,   -- caps, thresholds, circuit breakers
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb,   -- everything else (webhook secrets for mocks, etc.)
  active           boolean NOT NULL DEFAULT true,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, client_id)
);
CREATE UNIQUE INDEX client_config_ghl_location_uq ON client_config (tenant_id, ghl_location_id) WHERE ghl_location_id IS NOT NULL;
CREATE UNIQUE INDEX client_config_sms_number_uq ON client_config (tenant_id, sms_number);

-- ---------------------------------------------------------------------------------------------------------
-- People, consent, suppression
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE contacts (
  contact_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  phone_e164   text CHECK (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  email        text,
  first_name   text,
  last_name    text,
  suburb       text,
  postcode     text,
  state        text CHECK (state IN ('NSW', 'VIC', 'QLD', 'SA', 'WA', 'TAS', 'ACT', 'NT')),
  timezone     text,                              -- IANA; NULL = unknown, which holds marketing sends
  is_commercial boolean NOT NULL DEFAULT false,
  tags         text[] NOT NULL DEFAULT '{}',
  synthetic    boolean NOT NULL DEFAULT true,     -- every demo record is labelled synthetic
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, client_id) REFERENCES client_config (tenant_id, client_id) ON DELETE CASCADE,
  CHECK (phone_e164 IS NOT NULL OR email IS NOT NULL)
);
CREATE UNIQUE INDEX contacts_phone_uq ON contacts (tenant_id, client_id, phone_e164) WHERE phone_e164 IS NOT NULL;
CREATE UNIQUE INDEX contacts_email_uq ON contacts (tenant_id, client_id, lower(email)) WHERE email IS NOT NULL AND phone_e164 IS NULL;

-- Append-only consent history. The latest row per (contact, channel) is the current basis.
CREATE TABLE consent_events (
  consent_event_id bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  contact_id   uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  channel      text NOT NULL CHECK (channel IN ('sms', 'email', 'voice')),
  basis        text NOT NULL CHECK (basis IN ('express', 'inferred', 'withdrawn')),
  source       text NOT NULL,                     -- e.g. 'web_form', 'quote_request', 'inbound_sms', 'stop_reply'
  occurred_at  timestamptz NOT NULL,
  evidence     jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consent_events_contact_idx ON consent_events (tenant_id, contact_id, channel, occurred_at DESC);

CREATE TABLE suppressions (
  suppression_id bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  contact_id   uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  channel      text NOT NULL CHECK (channel IN ('all', 'sms', 'email', 'voice')),
  reason       text NOT NULL CHECK (reason IN ('opt_out', 'complaint', 'wrong_number', 'carrier_block', 'manual')),
  source_message_id uuid,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, contact_id, channel)
);

-- ---------------------------------------------------------------------------------------------------------
-- Conversations and messages
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE conversations (
  conversation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  contact_id   uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  channel      text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'voice', 'web')),
  origin       text NOT NULL CHECK (origin IN ('inbound_sms', 'missed_call', 'lead_form', 'voice_call', 'reactivation')),
  stage        text NOT NULL DEFAULT 'new'
               CHECK (stage IN ('new', 'qualifying', 'offering_slots', 'booked', 'handoff', 'emergency', 'opted_out', 'closed')),
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  fields       jsonb NOT NULL DEFAULT '{}'::jsonb, -- qualified fields: job_type, suburb, urgency, owner_or_tenant, preferred_time
  owner        text,                              -- staff member the opportunity is assigned to
  turn_count   integer NOT NULL DEFAULT 0,
  revision     integer NOT NULL DEFAULT 0,         -- optimistic concurrency for field updates
  locked_until timestamptz,                       -- per-conversation turn lease (with pg_advisory_xact_lock)
  lock_token   uuid,
  last_inbound_at  timestamptz,
  last_outbound_at timestamptz,
  ghl_conversation_id text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX conversations_open_uq ON conversations (tenant_id, contact_id, channel) WHERE status = 'open';

CREATE TABLE messages (
  message_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  conversation_id uuid REFERENCES conversations ON DELETE CASCADE,
  contact_id   uuid REFERENCES contacts ON DELETE CASCADE,
  direction    text NOT NULL CHECK (direction IN ('inbound', 'outbound')),
  channel      text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms', 'email')),
  purpose      text CHECK (purpose IN ('conversational', 'marketing', 'transactional', 'emergency')),
  body         text NOT NULL,
  provider     text CHECK (provider IN ('ghl', 'twilio', 'smtp')),
  provider_sid text,                              -- GHL messageId / Twilio MessageSid
  segments     integer,
  encoding     text CHECK (encoding IN ('GSM-7', 'UCS-2')),
  status       text NOT NULL DEFAULT 'received'
               CHECK (status IN ('received', 'queued', 'sent', 'delivered', 'failed', 'blocked')),
  error_code   text,
  author       text CHECK (author IN ('customer', 'agent', 'template', 'staff')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX messages_provider_sid_uq ON messages (tenant_id, provider, provider_sid) WHERE provider_sid IS NOT NULL;
CREATE INDEX messages_conversation_idx ON messages (tenant_id, conversation_id, created_at);

-- ---------------------------------------------------------------------------------------------------------
-- Delivery semantics: inbox (inbound dedupe) and outbox (durable scheduled sends)
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE inbox (
  inbox_id     bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text,
  source       text NOT NULL CHECK (source IN ('ghl', 'twilio', 'servicem8', 'hubspot', 'retell', 'web_form')),
  event_type   text NOT NULL,                     -- e.g. 'InboundMessage', 'sms', 'voice_status', 'call_analyzed'
  event_key    text NOT NULL,                     -- vendor id that makes the delivery unique (messageId, MessageSid, ...)
  raw_digest   text NOT NULL,                     -- sha256 hex of the raw body as received
  payload      jsonb NOT NULL,
  status       text NOT NULL DEFAULT 'received'
               CHECK (status IN ('received', 'processing', 'done', 'ignored', 'failed')),
  attempts     integer NOT NULL DEFAULT 0,
  lease_until  timestamptz,
  error        text,
  received_at  timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz,
  UNIQUE (tenant_id, source, event_key)
);
CREATE INDEX inbox_pending_idx ON inbox (tenant_id, status, received_at) WHERE status IN ('received', 'processing');

CREATE TABLE enrollments (
  enrollment_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  contact_id   uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  campaign     text NOT NULL,                     -- e.g. 'stale-quote', 'annual-service', 'hygiene-recall'
  source_ref   text NOT NULL,                     -- e.g. ServiceM8 quote job uuid
  quoted_value_cents bigint,
  step         integer NOT NULL DEFAULT 0,
  status       text NOT NULL DEFAULT 'active'
               CHECK (status IN ('active', 'replied', 'booked', 'completed', 'exited', 'suppressed')),
  exit_reason  text,
  reply_class  text CHECK (reply_class IN ('interested', 'not_now', 'opt_out', 'wrong_number', 'complaint')),
  enrolled_at  timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, client_id, campaign, contact_id, source_ref)
);

CREATE TABLE outbox (
  outbox_id    bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  contact_id   uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  enrollment_id uuid REFERENCES enrollments ON DELETE CASCADE,
  business_key text NOT NULL,                     -- e.g. 'stale-quote:<quote uuid>:step-1'
  channel      text NOT NULL CHECK (channel IN ('sms', 'email')),
  purpose      text NOT NULL DEFAULT 'marketing' CHECK (purpose IN ('marketing', 'transactional', 'conversational')),
  template     text NOT NULL,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  due_at       timestamptz NOT NULL,
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'leased', 'sent', 'held', 'cancelled', 'failed')),
  attempt      integer NOT NULL DEFAULT 0,
  lease_until  timestamptz,
  lease_token  uuid,
  provider_id  text,
  outcome      jsonb,
  hold_reason  text,                              -- window, capacity, circuit_breaker, unknown_timezone, ...
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, business_key)
);
-- Drain query: WHERE status IN ('pending','held') AND due_at <= now() ... FOR UPDATE SKIP LOCKED
CREATE INDEX outbox_due_idx ON outbox (due_at) WHERE status IN ('pending', 'held');
CREATE INDEX outbox_contact_idx ON outbox (tenant_id, contact_id, status);

-- ---------------------------------------------------------------------------------------------------------
-- Bookings and CRM mappings
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE bookings (
  booking_id   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  contact_id   uuid NOT NULL REFERENCES contacts ON DELETE CASCADE,
  conversation_id uuid REFERENCES conversations ON DELETE SET NULL,
  calendar_id  text NOT NULL,
  slot_start   timestamptz NOT NULL,
  slot_end     timestamptz NOT NULL,
  idempotency_key text NOT NULL,                  -- e.g. '<conversation_id>:<slot_start>'
  provider_appointment_id text,
  status       text NOT NULL DEFAULT 'confirmed' CHECK (status IN ('pending', 'confirmed', 'cancelled')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, idempotency_key)
);
CREATE UNIQUE INDEX bookings_slot_uq ON bookings (tenant_id, calendar_id, slot_start) WHERE status <> 'cancelled';

CREATE TABLE crm_mappings (
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  system       text NOT NULL CHECK (system IN ('ghl', 'hubspot', 'servicem8')),
  object       text NOT NULL CHECK (object IN ('contact', 'opportunity', 'deal', 'task', 'note', 'job', 'company', 'appointment')),
  local_id     text NOT NULL,                     -- contact_id / conversation_id / booking_id / enrollment_id
  external_id  text NOT NULL,
  meta         jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, client_id, system, object, local_id),
  UNIQUE (tenant_id, client_id, system, object, external_id)
);

-- ---------------------------------------------------------------------------------------------------------
-- Compliance + cost ledger (append-only), incidents, console trace events
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE ledger (
  ledger_id    bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  contact_id   uuid,
  kind         text NOT NULL CHECK (kind IN (
                 'consent_recorded', 'opt_out', 'suppression_applied', 'send', 'send_blocked', 'send_held',
                 'touch_cancelled', 'llm_call', 'emergency_escalation', 'handoff', 'review_request')),
  channel      text CHECK (channel IN ('sms', 'email', 'voice')),
  reason       text,
  segments     integer,
  cost_cents   numeric(12, 4),                    -- carrier or model cost, AUD cents
  ref          text,                              -- message_id / outbox_id / provider id
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ledger_tenant_idx ON ledger (tenant_id, occurred_at DESC);

CREATE FUNCTION ledger_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ledger is append-only';
END $$;
-- Updates are always refused. Deletes only happen through tenant expiry (ON DELETE CASCADE).
CREATE TRIGGER ledger_no_update BEFORE UPDATE ON ledger FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

CREATE TABLE incidents (
  incident_id  bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text,
  workflow_id  text NOT NULL,
  workflow_name text,
  execution_id text,
  node         text,
  class        text NOT NULL DEFAULT 'unknown'
               CHECK (class IN ('vendor_rate_limited', 'vendor_unavailable', 'auth', 'validation', 'timeout', 'unknown')),
  message      text NOT NULL,
  detail       jsonb NOT NULL DEFAULT '{}'::jsonb,
  status       text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX incidents_tenant_idx ON incidents (tenant_id, created_at DESC);

-- Console trace feed. Shape of each row is ConsoleEvent in contracts/events.ts.
CREATE TABLE events (
  event_id     bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text,
  type         text NOT NULL CHECK (type ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$'),
  summary      text NOT NULL,
  workflow_id  text,
  execution_id text,
  node         text,
  conversation_id uuid,
  contact_id   uuid,
  payload      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_tenant_idx ON events (tenant_id, event_id);

-- NOTIFY the console on every new event so SSE can push without polling.
CREATE FUNCTION events_notify() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('events', json_build_object('tenant_id', NEW.tenant_id, 'event_id', NEW.event_id)::text);
  RETURN NEW;
END $$;
CREATE TRIGGER events_notify AFTER INSERT ON events FOR EACH ROW EXECUTE FUNCTION events_notify();

-- ---------------------------------------------------------------------------------------------------------
-- LLM usage. Deliberately NOT cascaded from tenants: the hosted demo's global daily spend cap must survive
-- tenant expiry. tenant_id is kept for attribution only.
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE llm_calls (
  llm_call_id  bigserial PRIMARY KEY,
  tenant_id    text NOT NULL,
  client_id    text,
  mode         text NOT NULL CHECK (mode IN ('replay', 'live', 'record')),
  model        text NOT NULL,
  prompt_version text,
  replay_key   text,
  input_tokens integer NOT NULL DEFAULT 0,
  output_tokens integer NOT NULL DEFAULT 0,
  cost_usd     numeric(12, 6) NOT NULL DEFAULT 0,
  latency_ms   integer,
  status       text NOT NULL CHECK (status IN ('ok', 'error', 'cap_reached', 'not_recorded')),
  error        text,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX llm_calls_day_idx ON llm_calls (created_at) WHERE mode <> 'replay';

-- ---------------------------------------------------------------------------------------------------------
-- Agent chat memory, used by n8n's Postgres Chat Memory node (table name 'agent_chat_memory').
-- The node writes (session_id, message); session_id is '<tenant_id>:<conversation_id>', and the generated
-- tenant_id column lets tenant expiry cascade here too.
-- ---------------------------------------------------------------------------------------------------------
CREATE TABLE agent_chat_memory (
  id           serial PRIMARY KEY,
  session_id   varchar(255) NOT NULL,
  message      jsonb NOT NULL,
  tenant_id    text GENERATED ALWAYS AS (split_part(session_id, ':', 1)) STORED
               REFERENCES tenants ON DELETE CASCADE
);
CREATE INDEX agent_chat_memory_session_idx ON agent_chat_memory (session_id, id);
