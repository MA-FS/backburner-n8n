-- Idempotent sends. Every outbound SMS carries the caller's business key (e.g. 'reply:<inbound message id>',
-- 'stale-quote:<quote uuid>:step-1'). sub-send-sms claims the key by inserting the message row before it calls
-- the carrier, so a retried webhook, a replayed scenario or two racing workers can never text twice.
-- A failed send releases the key (status 'failed') so a later retry can claim it again.
ALTER TABLE messages ADD COLUMN business_key text;
CREATE UNIQUE INDEX messages_business_key_uq ON messages (tenant_id, business_key) WHERE business_key IS NOT NULL;
