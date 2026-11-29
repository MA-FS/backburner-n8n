-- Send attempts, fenced outcomes and one dispatch deadline.
--
-- 1. Every carrier (or SMTP) attempt gets a row in `send_attempts`, written by begin_dispatch() in the same
--    statement that marks the attempt in flight: the exact body and recipient handed to the provider, the claim
--    token it ran under and when it started. The row is never rewritten except to record what became of it.
--    Reconciliation (did an unanswered attempt reach the provider?) matches the provider's records against
--    these rows, not against whatever text a later caller happens to pass for the same business key.
--
-- 2. settle_dispatch() is the only writer of an outcome. A non-accepted outcome (rejected, failed, unknown,
--    retry wait, released) applies only under the claim token that made the attempt and only from the state
--    the caller expects; nothing ever moves a message out of `accepted`. An acceptance is a fact reported by
--    the provider, so it is recorded whichever claim now holds the key: the key becomes `accepted` (a newer
--    claim that has not dispatched yet then finds its claim lost), and a second acceptance for a key that is
--    already accepted is flagged as a duplicate instead of overwriting the first.
--
-- 3. Rows created before 0004 (status 'queued', no deadline) get a deadline from their creation time, and every
--    reader treats a missing deadline the same way, so such a key can be taken over instead of staying stuck.
--
-- 4. One dispatch deadline for every channel (25 s; HTTP and SMTP clients give up before it), and an opt-out
--    waits for every attempt in flight for the contact up to that attempt's own deadline. What this guarantees:
--    once an opt-out is stored, no new attempt is authorised for that contact. A request that was already on
--    the wire may still complete at the provider after the wait; its answer, when it comes, is recorded.

ALTER TABLE messages ADD COLUMN duplicate_acceptance boolean NOT NULL DEFAULT false;

CREATE TABLE send_attempts (
  attempt_id      bigserial PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  message_id      uuid NOT NULL REFERENCES messages ON DELETE CASCADE,
  dispatch_token  uuid NOT NULL,
  attempt         integer NOT NULL,
  channel         text NOT NULL,
  provider        text,
  recipient       text,                              -- E.164 number or email address handed to the provider
  body            text NOT NULL,                     -- exactly what the provider was given
  body_sha256     text NOT NULL,
  started_at      timestamptz NOT NULL,              -- real time
  started_business_at timestamptz,                   -- the same instant on the tenant's business clock
  deadline        timestamptz NOT NULL,
  outcome         text NOT NULL DEFAULT 'in_flight'
                  CHECK (outcome IN ('in_flight', 'accepted', 'rejected', 'failed', 'retry', 'released',
                                     'unknown', 'not_at_provider')),
  provider_sid    text,
  error_code      text,
  settled_at      timestamptz,
  UNIQUE (message_id, dispatch_token, attempt)
);
CREATE INDEX send_attempts_message_idx ON send_attempts (message_id, attempt_id);

-- 3. Legacy rows: a claim or attempt with no deadline expires two minutes after it was created.
UPDATE messages SET dispatch_until = created_at + interval '2 minutes'
WHERE direction = 'outbound' AND dispatch_until IS NULL AND dispatch_state IN ('claimed', 'retry_wait', 'dispatching');

CREATE OR REPLACE FUNCTION messages_dispatch_default() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.direction = 'outbound' AND NEW.dispatch_state IS NULL THEN
    NEW.dispatch_state := CASE NEW.status WHEN 'queued' THEN 'claimed' WHEN 'sent' THEN 'accepted'
      WHEN 'delivered' THEN 'accepted' WHEN 'failed' THEN 'failed' WHEN 'blocked' THEN 'rejected' END;
    IF NEW.dispatch_state = 'accepted' THEN
      NEW.accepted_at := coalesce(NEW.accepted_at, NEW.created_at);
    END IF;
  END IF;
  IF NEW.direction = 'outbound' AND NEW.dispatch_until IS NULL
     AND NEW.dispatch_state IN ('claimed', 'retry_wait', 'dispatching') THEN
    NEW.dispatch_until := coalesce(NEW.created_at, now()) + interval '2 minutes';
  END IF;
  RETURN NEW;
END $$;

-- 1. begin_dispatch, now recording the attempt and (for agent replies) checking the conversation turn's
-- ownership as well. Returns { ok, reason, business_now, attempt, attempt_id, body, suppressed_channels,
-- consent_basis }; `body` is what the caller must hand to the provider.
DROP FUNCTION begin_dispatch(text, uuid, uuid, text, bigint, uuid, integer);
CREATE FUNCTION begin_dispatch(p_tenant text, p_message uuid, p_token uuid, p_purpose text,
                               p_outbox bigint DEFAULT NULL, p_lease uuid DEFAULT NULL,
                               p_deadline_s integer DEFAULT 25, p_recipient text DEFAULT NULL,
                               p_turn_token uuid DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  m messages%ROWTYPE;
  v_supp jsonb;
  v_consent text;
  v_now timestamptz;
  v_refuse text;
  v_attempt_id bigint;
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
  -- An agent reply is only sent by the turn that still owns its conversation.
  IF v_refuse IS NULL AND p_turn_token IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM conversations c WHERE c.tenant_id = p_tenant AND c.conversation_id = m.conversation_id
         AND c.lock_token = p_turn_token AND c.locked_until > clock_timestamp()) THEN
    v_refuse := 'turn_lost';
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
  IF v_refuse IN ('outbox_lease_lost', 'turn_lost') THEN
    -- Someone else owns the work now: release the claim without blocking the key.
    UPDATE messages SET dispatch_state = 'failed', status = 'failed', error_code = v_refuse, dispatch_until = NULL
    WHERE message_id = p_message;
    RETURN jsonb_build_object('ok', false, 'reason', v_refuse, 'business_now', v_now);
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
  INSERT INTO send_attempts (tenant_id, message_id, dispatch_token, attempt, channel, provider, recipient, body,
                             body_sha256, started_at, started_business_at, deadline)
  VALUES (p_tenant, p_message, p_token, m.dispatch_attempts + 1, m.channel, m.provider, p_recipient, m.body,
          encode(sha256(convert_to(m.body, 'UTF8')), 'hex'), clock_timestamp(), v_now,
          clock_timestamp() + make_interval(secs => p_deadline_s))
  RETURNING attempt_id INTO v_attempt_id;
  RETURN jsonb_build_object('ok', true, 'reason', NULL, 'business_now', v_now, 'attempt', m.dispatch_attempts + 1,
                            'attempt_id', v_attempt_id, 'body', m.body,
                            'suppressed_channels', v_supp, 'consent_basis', v_consent);
END $$;

-- 2. The only writer of a send outcome. p_outcome is one of:
--      accepted          the provider has the message (p_sid); p_attempt is the attempt it belongs to
--      rejected, failed  definite: nothing went out (or the provider refused it for good)
--      unknown           an attempt may have gone out and nothing could settle it; the key stays taken
--      retry_wait        a retry is due after p_retry_ms; the key stays with this claim
--      released          the claim is given up before anything went out (window closed, deferred)
-- p_attempt_outcome overrides what is recorded on the attempt row (see below).
-- Non-accepted outcomes need p_token to still hold the key and the key to be in one of the states the outcome
-- may follow; an accepted key is never changed. Returns what happened, with the message's identifiers for the
-- caller's ledger and trace rows.
CREATE FUNCTION settle_dispatch(p_tenant text, p_message uuid, p_token uuid, p_attempt bigint, p_outcome text,
                                p_sid text DEFAULT NULL, p_error text DEFAULT NULL, p_retry_ms integer DEFAULT 0,
                                p_attempt_outcome text DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  m messages%ROWTYPE;
  a send_attempts%ROWTYPE;
  v_applied boolean := false;
  v_newly_accepted boolean := false;
  v_duplicate boolean := false;
  v_attempt_outcome text;
BEGIN
  SELECT * INTO m FROM messages WHERE tenant_id = p_tenant AND message_id = p_message FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('applied', false, 'reason', 'no_such_message');
  END IF;
  IF p_attempt IS NOT NULL THEN
    SELECT * INTO a FROM send_attempts WHERE attempt_id = p_attempt AND message_id = p_message FOR UPDATE;
  END IF;
  -- What became of the attempt itself: a retry after a 429 was never sent ('retry'); a retry after a lookup
  -- found nothing is 'not_at_provider', which later lookups still check (a provider record can lag).
  v_attempt_outcome := coalesce(p_attempt_outcome, CASE p_outcome WHEN 'retry_wait' THEN 'retry' ELSE p_outcome END);

  IF p_outcome = 'accepted' THEN
    -- The attempt was accepted, whatever was believed about it before (a lagging provider record included).
    IF a.attempt_id IS NOT NULL AND a.outcome <> 'accepted' THEN
      UPDATE send_attempts SET outcome = 'accepted', provider_sid = p_sid, settled_at = clock_timestamp()
      WHERE attempt_id = a.attempt_id;
    END IF;
    IF m.dispatch_state = 'accepted' THEN
      v_duplicate := m.provider_sid IS DISTINCT FROM p_sid AND p_sid IS NOT NULL
                     AND (a.attempt_id IS NULL OR a.outcome <> 'accepted');
      IF v_duplicate THEN
        UPDATE messages SET duplicate_acceptance = true WHERE message_id = p_message;
      END IF;
    ELSE
      UPDATE messages SET status = 'sent', provider_sid = p_sid, dispatch_state = 'accepted', dispatch_until = NULL,
             accepted_at = clock_timestamp(), accepted_business_at = demo_now(p_tenant), error_code = NULL
      WHERE message_id = p_message;
      v_applied := true;
      v_newly_accepted := true;
    END IF;
  ELSE
    -- Fenced: this claim's token, an expected prior state, and never an accepted key.
    IF m.dispatch_state <> 'accepted' AND m.dispatch_token = p_token AND (
         (p_outcome IN ('rejected', 'failed', 'unknown') AND m.dispatch_state IN ('dispatching', 'unknown', 'retry_wait'))
      OR (p_outcome = 'retry_wait' AND m.dispatch_state IN ('dispatching', 'unknown'))
      OR (p_outcome = 'released' AND m.dispatch_state = 'dispatching')) THEN
      UPDATE messages SET
        dispatch_state = CASE p_outcome WHEN 'rejected' THEN 'rejected' WHEN 'unknown' THEN 'unknown'
                              WHEN 'retry_wait' THEN 'retry_wait' ELSE 'failed' END,
        status = CASE WHEN p_outcome IN ('unknown', 'retry_wait') THEN status ELSE 'failed' END,
        error_code = coalesce(p_error, error_code),
        dispatch_until = CASE WHEN p_outcome = 'retry_wait'
                              THEN clock_timestamp() + make_interval(secs => p_retry_ms / 1000.0 + 60) END
      WHERE message_id = p_message;
      v_applied := true;
      -- The attempt itself: settled once, and an accepted attempt is never rewritten.
      UPDATE send_attempts SET outcome = v_attempt_outcome, error_code = p_error, settled_at = clock_timestamp()
      WHERE message_id = p_message AND dispatch_token = p_token
        AND outcome IN ('in_flight', 'unknown', 'not_at_provider')
        AND (p_attempt IS NULL OR attempt_id = p_attempt OR p_outcome = 'unknown');
    END IF;
  END IF;

  SELECT * INTO m FROM messages WHERE message_id = p_message;
  RETURN jsonb_build_object(
    'applied', v_applied, 'newly_accepted', v_newly_accepted, 'duplicate', v_duplicate,
    'state', m.dispatch_state, 'provider_sid', m.provider_sid,
    'superseded', m.dispatch_token IS DISTINCT FROM p_token,
    'message_id', m.message_id, 'tenant_id', m.tenant_id, 'client_id', m.client_id,
    'contact_id', m.contact_id, 'conversation_id', m.conversation_id, 'segments', m.segments,
    'provider', m.provider, 'purpose', m.purpose,
    'body', coalesce(a.body, m.body), 'attempt', a.attempt);
END $$;

-- 4. An opt-out waits for every attempt in flight for the contact until it is answered or its own deadline has
-- passed (deadlines are 25 s; p_max_ms only bounds a deadline set further out by hand). Returns the number of
-- attempts still unanswered when it stopped waiting: their deadline passed, their outcome is unknown, and the
-- next sender reconciles them and sees the suppression.
CREATE OR REPLACE FUNCTION await_contact_dispatches(p_tenant text, p_contact uuid, p_max_ms integer DEFAULT 30000)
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
  RETURN (SELECT count(*) FROM messages
          WHERE tenant_id = p_tenant AND contact_id = p_contact AND dispatch_state = 'dispatching')::int;
END $$;
