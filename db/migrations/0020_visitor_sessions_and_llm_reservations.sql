-- Hosted demo: visitor sessions as their own rows, and live model calls reserved before they start.
--
-- visitor_sessions: one row per browser session (the signed cookie carries session_id). A session outlives
-- the workspace tenants it creates one after another, so what belongs to the visitor rather than to one
-- run lives here and is changed with single atomic UPDATEs: the free-chat allowance and the scenario-start
-- rate. Admission (the concurrent-session cap and the per-client creation rate) counts and inserts under
-- one advisory lock. kind = 'warmup' marks the console's own n8n warm-up runs, which never count against
-- the visitor cap. ip_hash is a keyed hash of the client address, never the address itself, and is only
-- used to limit how fast one client opens sessions.
CREATE TABLE visitor_sessions (
  session_id       text PRIMARY KEY CHECK (session_id ~ '^[a-z0-9]{16}$'),
  kind             text NOT NULL DEFAULT 'visitor' CHECK (kind IN ('visitor', 'warmup')),
  ip_hash          text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  chat_used        integer NOT NULL DEFAULT 0 CHECK (chat_used >= 0),
  runs_in_window   integer NOT NULL DEFAULT 0 CHECK (runs_in_window >= 0),
  run_window_start timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX visitor_sessions_active_idx ON visitor_sessions (kind, last_seen_at, expires_at);
CREATE INDEX visitor_sessions_ip_idx ON visitor_sessions (ip_hash, created_at);

-- llm_calls: a live call is inserted as 'reserved' at its worst-case cost before the upstream request and
-- settled to 'ok' / 'error' with the real cost, or to 'unknown' (worst case kept) when nobody knows what the
-- provider billed. Both count towards the daily cap like any other non-replay row.
ALTER TABLE llm_calls DROP CONSTRAINT IF EXISTS llm_calls_status_check;
ALTER TABLE llm_calls ADD CONSTRAINT llm_calls_status_check
  CHECK (status IN ('ok', 'error', 'cap_reached', 'not_recorded', 'reserved', 'unknown'));
