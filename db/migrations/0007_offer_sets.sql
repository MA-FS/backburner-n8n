-- Offers belong to the SMS that carried them.
--
-- A reply that offers slots stores them as one ordered set (offer_sets + slot_offers.position, in the order the
-- reply names them), keyed by the reply's business key. The set counts only once that message is accepted by
-- the carrier: at once when the reply is sent, later when a held reply is sent by the outbox drain, never when
-- it is blocked or its outcome is unknown. book_slot resolves the customer's choice against the most recent
-- accepted set only, so "the first one" means the first time in the last SMS the customer actually received.

CREATE TABLE offer_sets (
  offer_set_id    bigserial PRIMARY KEY,
  tenant_id       text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  client_id       text NOT NULL,
  conversation_id uuid NOT NULL REFERENCES conversations ON DELETE CASCADE,
  business_key    text NOT NULL,                     -- the outbound reply's key (messages.business_key)
  message_id      uuid,                              -- that message, once the carrier accepted it
  calendar_id     text NOT NULL,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  accepted_at     timestamptz,
  expires_at      timestamptz,
  UNIQUE (tenant_id, business_key)
);
CREATE INDEX offer_sets_conversation_idx ON offer_sets (tenant_id, conversation_id, accepted_at DESC);

-- Offers recorded before sets existed have no carrying message, so they are never counted again.
DELETE FROM slot_offers;
ALTER TABLE slot_offers DROP CONSTRAINT slot_offers_tenant_id_conversation_id_slot_start_key;
ALTER TABLE slot_offers
  ADD COLUMN offer_set_id bigint NOT NULL REFERENCES offer_sets ON DELETE CASCADE,
  ADD COLUMN position integer NOT NULL;
CREATE UNIQUE INDEX slot_offers_position_uq ON slot_offers (offer_set_id, position);

-- Stores a reply's offers. If the reply is already accepted the set counts at once; otherwise it waits for
-- the trigger below. Returns the set id (an existing set for the same reply is left as it is).
CREATE FUNCTION record_offer_set(p_tenant text, p_client text, p_conversation uuid, p_business_key text,
                                 p_calendar text, p_slots jsonb)
RETURNS bigint LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  v_set bigint;
  m messages%ROWTYPE;
BEGIN
  IF p_calendar = '' OR jsonb_array_length(coalesce(p_slots, '[]'::jsonb)) = 0 THEN
    RETURN NULL;
  END IF;
  SELECT * INTO m FROM messages WHERE tenant_id = p_tenant AND business_key = p_business_key;
  INSERT INTO offer_sets (tenant_id, client_id, conversation_id, business_key, calendar_id, status, message_id,
                          accepted_at, expires_at)
  VALUES (p_tenant, p_client, p_conversation, p_business_key, p_calendar,
          CASE WHEN m.dispatch_state = 'accepted' THEN 'accepted' ELSE 'pending' END,
          CASE WHEN m.dispatch_state = 'accepted' THEN m.message_id END,
          CASE WHEN m.dispatch_state = 'accepted' THEN coalesce(m.accepted_at, now()) END,
          CASE WHEN m.dispatch_state = 'accepted' THEN coalesce(m.accepted_at, now()) + interval '72 hours' END)
  ON CONFLICT (tenant_id, business_key) DO NOTHING
  RETURNING offer_set_id INTO v_set;
  IF v_set IS NULL THEN
    RETURN (SELECT offer_set_id FROM offer_sets WHERE tenant_id = p_tenant AND business_key = p_business_key);
  END IF;
  INSERT INTO slot_offers (tenant_id, client_id, conversation_id, calendar_id, slot_start, slot_end, expires_at,
                           offer_set_id, position)
  SELECT p_tenant, p_client, p_conversation, p_calendar, (x.v->>'start')::timestamptz, (x.v->>'end')::timestamptz,
         now() + interval '72 hours', v_set, x.n::int
  FROM jsonb_array_elements(p_slots) WITH ORDINALITY AS x(v, n);
  RETURN v_set;
END $$;

-- When the carrier accepts a message (now, or later from the outbox), the offers it carried start to count.
CREATE FUNCTION offer_set_on_acceptance() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.dispatch_state = 'accepted' AND OLD.dispatch_state IS DISTINCT FROM 'accepted' AND NEW.business_key IS NOT NULL THEN
    UPDATE offer_sets SET status = 'accepted', message_id = NEW.message_id,
           accepted_at = coalesce(NEW.accepted_at, now()), expires_at = coalesce(NEW.accepted_at, now()) + interval '72 hours'
    WHERE tenant_id = NEW.tenant_id AND business_key = NEW.business_key AND status = 'pending';
    UPDATE slot_offers o SET expires_at = coalesce(NEW.accepted_at, now()) + interval '72 hours'
    FROM offer_sets s
    WHERE s.tenant_id = NEW.tenant_id AND s.business_key = NEW.business_key AND o.offer_set_id = s.offer_set_id;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER messages_offer_set_on_acceptance AFTER UPDATE OF dispatch_state ON messages
  FOR EACH ROW EXECUTE FUNCTION offer_set_on_acceptance();
