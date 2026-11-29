-- Which conversations may reach the live model. In hybrid mode the LLM gateway sends a request upstream only
-- when its conversation (the replay key's hash of the first customer message) was registered here by the
-- console, for a free-chat workspace, when the visitor sent that first message. Anything else (scenario
-- traffic, a conversation without that provenance, a request with no tenant) is replay only.
CREATE TABLE llm_free_chat (
  conversation_hash text PRIMARY KEY,
  tenant_id         text NOT NULL REFERENCES tenants ON DELETE CASCADE,
  created_at        timestamptz NOT NULL DEFAULT now(),
  expires_at        timestamptz NOT NULL
);
CREATE INDEX llm_free_chat_tenant_idx ON llm_free_chat (tenant_id);
