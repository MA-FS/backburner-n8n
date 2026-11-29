-- Dispatch fencing, outcome tracking and recovery.
--
-- 1. Dispatch state per outbound message, separate from what the provider later reports. A business key is
--    claimed (row inserted, token issued), then each carrier attempt is marked `dispatching` immediately
--    before the request goes out. The provider's answer moves it to `accepted`, `rejected` or `failed`; an
--    answer that never arrived (timeout, 5xx, a worker that died mid-call) leaves `dispatching` behind, and
--    the next sender reconciles it against the provider before deciding anything. `unknown` means even the
--    provider lookup could not settle it: the key stays taken and a person decides.
--
--      claimed -> dispatching -> accepted | rejected | failed | retry_wait -> dispatching ...
--                             \-> (no answer) -> reconcile -> accepted | (not at provider) dispatching | unknown
--
-- 2. One fence per contact. begin_dispatch() and await_contact_dispatches() take the same transaction-scoped
--    advisory lock, so an opt-out and a dispatch decision for the same contact are serialised: a dispatch
--    decided after the opt-out committed sees the suppression and refuses, and the opt-out does not commit
--    until every carrier call it raced has come back (or its deadline has passed).
--
-- 3. A send quota per client per minute that every drain run draws from, so overlapping runs cannot each take
--    a full allotment.
--
-- 4. Inbox leases (recovery of acknowledged webhooks) and the slots offered to each conversation (bookings
--    may only consume a slot that was offered).

ALTER TABLE messages
  ADD COLUMN dispatch_state text
    CHECK (dispatch_state IN ('claimed', 'dispatching', 'retry_wait', 'accepted', 'rejected', 'failed', 'unknown')),
  ADD COLUMN dispatch_token uuid,
  ADD COLUMN dispatch_until timestamptz,          -- claim or in-flight deadline (real time)
  ADD COLUMN dispatch_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN dispatched_at timestamptz,           -- real time the latest carrier attempt started
  ADD COLUMN dispatched_business_at timestamptz,  -- the same instant on the tenant's business clock
  ADD COLUMN accepted_at timestamptz,             -- real time the provider accepted the message
  ADD COLUMN accepted_business_at timestamptz;    -- the same instant on the business clock (window audits)

UPDATE messages SET dispatch_state = CASE status
    WHEN 'queued' THEN 'claimed' WHEN 'sent' THEN 'accepted' WHEN 'delivered' THEN 'accepted'
    WHEN 'failed' THEN 'failed' WHEN 'blocked' THEN 'rejected' END,
  accepted_at = CASE WHEN status IN ('sent', 'delivered') THEN created_at END
WHERE direction = 'outbound';

CREATE INDEX messages_in_flight_idx ON messages (tenant_id, contact_id) WHERE dispatch_state = 'dispatching';

CREATE FUNCTION contact_lock_key(p_tenant text, p_contact uuid) RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$ SELECT hashtextextended('contact:' || p_tenant || ':' || p_contact::text, 0) $$;

-- Called immediately before every carrier (or SMTP) attempt, in its own statement. Takes the contact fence,
-- then re-reads, as of now: the claim token, the outbox lease (when the send comes from the outbox),
-- suppression and consent. Marks the attempt `dispatching` only if all of them still allow it.
-- Returns { ok, reason, business_now, suppressed_channels, consent_basis }.
CREATE FUNCTION begin_dispatch(p_tenant text, p_message uuid, p_token uuid, p_purpose text,
                               p_outbox bigint DEFAULT NULL, p_lease uuid DEFAULT NULL,
                               p_deadline_s integer DEFAULT 25)
RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  m messages%ROWTYPE;
  v_supp jsonb;
  v_consent text;
  v_now timestamptz;
  v_refuse text;
BEGIN
  SELECT * INTO m FROM messages WHERE tenant_id = p_tenant AND message_id = p_message;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_lost');
  END IF;
  IF m.contact_id IS NOT NULL THEN
    PERFORM pg_advisory_xact_lock(contact_lock_key(p_tenant, m.contact_id));
  END IF;
  -- From here every statement sees what was committed before the lock was granted.
  SELECT * INTO m FROM messages WHERE message_id = p_message FOR UPDATE;
  v_now := demo_now(p_tenant);
  IF m.dispatch_token IS DISTINCT FROM p_token OR m.dispatch_state NOT IN ('claimed', 'retry_wait') THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'claim_lost', 'business_now', v_now);
  END IF;
  IF p_outbox IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM outbox o WHERE o.outbox_id = p_outbox AND o.tenant_id = p_tenant
         AND o.lease_token = p_lease AND o.status = 'leased' AND o.lease_until > clock_timestamp()) THEN
    v_refuse := 'outbox_lease_lost';
  END IF;
  v_supp := coalesce((SELECT jsonb_agg(s.channel) FROM suppressions s
                      WHERE s.tenant_id = p_tenant AND s.contact_id = m.contact_id), '[]'::jsonb);
  v_consent := (SELECT ce.basis FROM consent_events ce
                WHERE ce.tenant_id = p_tenant AND ce.contact_id = m.contact_id AND ce.channel = m.channel
                ORDER BY ce.occurred_at DESC, ce.consent_event_id DESC LIMIT 1);
  IF v_refuse IS NULL AND p_purpose <> 'emergency' THEN
    IF v_supp ?| ARRAY['all', m.channel] THEN v_refuse := 'suppressed';
    ELSIF v_consent = 'withdrawn' THEN v_refuse := 'consent_withdrawn';
    ELSIF p_purpose = 'marketing' AND v_consent IS NULL THEN v_refuse := 'no_consent';
    END IF;
  END IF;
  IF v_refuse IS NOT NULL THEN
    -- The claim is released (a later attempt may claim the key again once the cause is gone).
    UPDATE messages SET dispatch_state = 'rejected', status = 'blocked', error_code = v_refuse, dispatch_until = NULL
    WHERE message_id = p_message;
    RETURN jsonb_build_object('ok', false, 'reason', v_refuse, 'business_now', v_now,
                              'suppressed_channels', v_supp, 'consent_basis', v_consent);
  END IF;
  UPDATE messages SET dispatch_state = 'dispatching', dispatch_attempts = dispatch_attempts + 1,
         dispatched_at = clock_timestamp(), dispatched_business_at = v_now,
         dispatch_until = clock_timestamp() + make_interval(secs => p_deadline_s)
  WHERE message_id = p_message;
  RETURN jsonb_build_object('ok', true, 'reason', NULL, 'business_now', v_now, 'attempt', m.dispatch_attempts + 1,
                            'suppressed_channels', v_supp, 'consent_basis', v_consent);
END $$;

-- Called by every opt-out writer, in the same statement as the suppression insert. Takes the contact fence
-- (so no new dispatch decision can be made), then waits until no carrier call for the contact is in flight,
-- for at most p_max_ms. Returns the number of calls still in flight when it gave up (their deadline is past
-- the wait, which means the worker is gone; the next sender reconciles them and sees the suppression).
CREATE FUNCTION await_contact_dispatches(p_tenant text, p_contact uuid, p_max_ms integer DEFAULT 30000)
RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_until timestamptz := clock_timestamp() + make_interval(secs => p_max_ms / 1000.0);
  v_left integer;
BEGIN
  IF p_contact IS NULL THEN
    RETURN 0;
  END IF;
  PERFORM pg_advisory_xact_lock(contact_lock_key(p_tenant, p_contact));
  LOOP
    SELECT count(*) INTO v_left FROM messages
    WHERE tenant_id = p_tenant AND contact_id = p_contact AND dispatch_state = 'dispatching'
      AND dispatch_until > clock_timestamp();
    EXIT WHEN v_left = 0 OR clock_timestamp() >= v_until;
    PERFORM pg_sleep(0.1);
  END LOOP;
  RETURN v_left;
END $$;

-- Per-client send quota for the current real-time minute, shared by every drain run. Returns how many of
-- p_wanted sends may go now (0 when the minute's allotment is used up).
CREATE TABLE send_quota (
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  minute       timestamptz NOT NULL,
  used         integer NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, client_id, minute)
);

CREATE FUNCTION take_send_quota(p_tenant text, p_client text, p_wanted integer, p_limit integer)
RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_minute timestamptz := date_trunc('minute', clock_timestamp());
  v_used integer;
  v_grant integer;
BEGIN
  IF p_wanted <= 0 THEN
    RETURN 0;
  END IF;
  INSERT INTO send_quota (tenant_id, client_id, minute) VALUES (p_tenant, p_client, v_minute)
  ON CONFLICT DO NOTHING;
  -- The row lock serialises concurrent drains; each sees the other's grant.
  SELECT used INTO v_used FROM send_quota
  WHERE tenant_id = p_tenant AND client_id = p_client AND minute = v_minute FOR UPDATE;
  v_grant := greatest(0, least(p_wanted, p_limit - v_used));
  UPDATE send_quota SET used = used + v_grant
  WHERE tenant_id = p_tenant AND client_id = p_client AND minute = v_minute;
  DELETE FROM send_quota WHERE minute < v_minute - interval '1 hour';
  RETURN v_grant;
END $$;

-- Inbox work is leased like outbox work: a turn that claims messages gets a token, and only that token can
-- mark them done. The recovery sweep re-queues rows whose lease expired or that nobody picked up.
ALTER TABLE inbox ADD COLUMN lease_token uuid;
CREATE INDEX inbox_recovery_idx ON inbox (status, received_at) WHERE status IN ('received', 'processing');

-- Slots the calendar tool offered to a conversation. book_slot only books a slot offered here, before it
-- expires, that the customer's own message picked.
CREATE TABLE slot_offers (
  offer_id     bigserial PRIMARY KEY,
  tenant_id    text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id    text NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE,
  calendar_id  text NOT NULL,
  slot_start   timestamptz NOT NULL,
  slot_end     timestamptz NOT NULL,
  offered_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  UNIQUE (tenant_id, conversation_id, slot_start)
);

-- Writers that insert an outbound row with only `status` (an already-sent import, a hand-written fix) get
-- the matching dispatch state.
CREATE FUNCTION messages_dispatch_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.direction = 'outbound' AND NEW.dispatch_state IS NULL THEN
    NEW.dispatch_state := CASE NEW.status WHEN 'queued' THEN 'claimed' WHEN 'sent' THEN 'accepted'
      WHEN 'delivered' THEN 'accepted' WHEN 'failed' THEN 'failed' WHEN 'blocked' THEN 'rejected' END;
    IF NEW.dispatch_state = 'accepted' THEN
      NEW.accepted_at := coalesce(NEW.accepted_at, NEW.created_at);
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_dispatch_default BEFORE INSERT ON messages
  FOR EACH ROW EXECUTE FUNCTION messages_dispatch_default();
