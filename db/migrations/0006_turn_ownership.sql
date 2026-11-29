-- One owner per conversation turn.
--
-- A turn claims the conversation and every message still waiting in it, together, under one token and one
-- lease (claim_turn). The token is checked, and the lease renewed, before each side effect the turn has
-- (renew_turn): tool calls, the reply send (begin_dispatch checks it too), the conversation save. A turn that
-- finds its token gone stops there. Only the owner can finish the batch (finish_turn).
--
-- Recovery (ops-inbox-sweep) re-queues messages whose owner's lease ran out or that nobody picked up, and
-- hands their conversation to a recovery turn, which claims them whatever newer messages have since been
-- answered. Every way a message can leave a turn unfinished counts as an attempt: a claim counts one, and a
-- re-queue of a message nobody claimed counts one; after five the message fails and a person is told.
--
-- The lease length is per client (limits.turn_lease_seconds, 120 by default).

ALTER TABLE conversations ADD COLUMN memory_mark bigint;  -- last chat-memory row before the current turn

CREATE FUNCTION turn_lease_seconds(p_tenant text, p_client text) RETURNS integer
LANGUAGE sql STABLE AS $$
  SELECT greatest(5, coalesce((SELECT (limits->>'turn_lease_seconds')::int FROM client_config
                               WHERE tenant_id = p_tenant AND client_id = p_client), 120))
$$;

-- Claim the conversation and its whole pending batch. p_recovery: a recovery turn takes the batch even when a
-- newer message exists; a live turn leaves it to a newer message that is still waiting (its own execution will
-- take the batch after its quiet period). Returns { outcome: claimed | busy | later_message | nothing, token,
-- lease_until, inbox_ids, message_ids, inbound_text, n }.
CREATE FUNCTION claim_turn(p_tenant text, p_conversation uuid, p_source text, p_message uuid DEFAULT NULL,
                           p_recovery boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  c conversations%ROWTYPE;
  v_token uuid := gen_random_uuid();
  v_lease integer;
  v_batch jsonb;
BEGIN
  SELECT * INTO c FROM conversations WHERE tenant_id = p_tenant AND conversation_id = p_conversation FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'nothing', 'n', 0);
  END IF;
  IF NOT p_recovery AND p_message IS NOT NULL AND EXISTS (
       SELECT 1 FROM messages x JOIN messages me ON me.message_id = p_message
       JOIN inbox i ON i.tenant_id = x.tenant_id AND i.source = x.provider AND i.event_key = x.provider_sid
       WHERE x.tenant_id = p_tenant AND x.conversation_id = p_conversation AND x.direction = 'inbound'
         AND (x.created_at, x.message_id) > (me.created_at, me.message_id) AND i.status = 'received') THEN
    RETURN jsonb_build_object('outcome', 'later_message', 'n', 0);
  END IF;
  IF c.locked_until IS NOT NULL AND c.locked_until > clock_timestamp() THEN
    RETURN jsonb_build_object('outcome', 'busy', 'n', 0);
  END IF;
  v_lease := turn_lease_seconds(p_tenant, c.client_id);
  WITH pending AS (
    UPDATE inbox i SET status = 'processing', attempts = i.attempts + 1, lease_token = v_token,
                       lease_until = clock_timestamp() + make_interval(secs => v_lease)
    FROM messages m
    WHERE i.tenant_id = p_tenant AND i.source = p_source
      AND (i.status = 'received' OR (i.status = 'processing' AND i.lease_until < clock_timestamp()))
      AND m.tenant_id = p_tenant AND m.provider = p_source AND m.provider_sid = i.event_key
      AND m.direction = 'inbound' AND m.conversation_id = p_conversation
    RETURNING i.inbox_id, m.body, m.created_at, m.message_id, m.provider_sid
  )
  SELECT jsonb_build_object(
           'inbound_text', coalesce(string_agg(body, E'\n' ORDER BY created_at, message_id), ''),
           'message_ids', coalesce(jsonb_agg(provider_sid ORDER BY created_at, message_id), '[]'::jsonb),
           'inbox_ids', coalesce(jsonb_agg(inbox_id ORDER BY inbox_id), '[]'::jsonb),
           'n', count(*))
  INTO v_batch FROM pending;
  IF (v_batch->>'n')::int = 0 THEN
    RETURN jsonb_build_object('outcome', 'nothing', 'n', 0);
  END IF;
  UPDATE conversations SET lock_token = v_token, locked_until = clock_timestamp() + make_interval(secs => v_lease),
         memory_mark = (SELECT max(id) FROM agent_chat_memory WHERE session_id = p_tenant || ':' || p_conversation)
  WHERE conversation_id = p_conversation;
  RETURN v_batch || jsonb_build_object('outcome', 'claimed', 'token', v_token,
                                       'lease_until', clock_timestamp() + make_interval(secs => v_lease));
END $$;

-- Before a side effect: is this turn still the owner? The conversation must still carry its token and so must
-- every message of its batch (the sweep re-queues a batch whose lease expired). If so the lease is renewed and
-- the answer is true; if not, nothing changes and the turn stops. An empty token (a caller that holds no turn,
-- such as the missed-call text-back) always passes.
CREATE FUNCTION renew_turn(p_tenant text, p_conversation uuid, p_token uuid) RETURNS boolean
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_lease integer;
BEGIN
  IF p_token IS NULL THEN
    RETURN true;
  END IF;
  PERFORM 1 FROM conversations WHERE tenant_id = p_tenant AND conversation_id = p_conversation
    AND lock_token = p_token FOR UPDATE;
  IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM inbox WHERE tenant_id = p_tenant AND lease_token = p_token)
     OR EXISTS (SELECT 1 FROM inbox WHERE tenant_id = p_tenant AND lease_token = p_token AND status <> 'processing') THEN
    RETURN false;
  END IF;
  v_lease := turn_lease_seconds(p_tenant, (SELECT client_id FROM conversations WHERE conversation_id = p_conversation));
  UPDATE conversations SET locked_until = clock_timestamp() + make_interval(secs => v_lease)
  WHERE conversation_id = p_conversation;
  UPDATE inbox SET lease_until = clock_timestamp() + make_interval(secs => v_lease)
  WHERE tenant_id = p_tenant AND lease_token = p_token;
  RETURN true;
END $$;

-- The owner finishes its batch (done, or failed with the error) and frees the conversation. A turn that is no
-- longer the owner changes nothing. Returns the number of messages it finished.
CREATE FUNCTION finish_turn(p_tenant text, p_conversation uuid, p_token uuid, p_status text, p_error text DEFAULT NULL)
RETURNS integer LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_n integer;
BEGIN
  IF p_token IS NULL THEN
    RETURN 0;
  END IF;
  UPDATE inbox SET status = p_status, processed_at = now(), lease_until = NULL, lease_token = NULL,
         error = NULLIF(p_error, '')
  WHERE tenant_id = p_tenant AND lease_token = p_token AND status = 'processing';
  GET DIAGNOSTICS v_n = ROW_COUNT;
  UPDATE conversations SET locked_until = NULL, lock_token = NULL
  WHERE tenant_id = p_tenant AND conversation_id = p_conversation AND lock_token = p_token;
  RETURN v_n;
END $$;
