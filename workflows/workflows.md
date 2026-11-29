# Workflow reference

Every n8n workflow in this folder, with its fixed id, trigger, webhook path, inputs and outputs. The typed
copy is [`contracts/workflows.ts`](../contracts/workflows.ts) (zod; JSON Schema in `contracts/schema/`), and
`tests/platform/contracts.test.ts` fails if the JSON files, this contract and the publish manifest
disagree.

## Conventions

- **Ids are fixed and equal the file name** (`workflows/sub-send-sms.json` has `"id": "sub-send-sms"` and
  the same `name`). Execute Workflow nodes reference sub-workflows by id (`mode: "id"`), never by list
  lookup, so imports on a blank instance resolve.
- **Publish order** lives in [`n8n/bootstrap/manifest.json`](../n8n/bootstrap/manifest.json): shared
  sub-workflows, then agent tools, then composites, then trigger workflows. A new workflow must be added to
  the manifest and to `WORKFLOW_IDS` in `contracts/workflows.ts`.
- **Errors:** every workflow except `ops-error-handler` sets `settings.errorWorkflow: "ops-error-handler"`.
- **Tenancy:** `tenant_id` is an input of every sub-workflow. Inbound webhooks read it from the
  `x-backburner-tenant` header (default `local`) and every HTTP call to a vendor sends it back in the same
  header, so the mocks keep per-tenant state. Production deployments with one tenant simply omit it.
- **Webhooks** verify first (`sub-verify-signature`, on the raw body: Webhook node option *Raw Body*) and
  load the client the signature was bound to, persist everything needed to finish the work (`inbox` with
  `ON CONFLICT DO NOTHING` on the vendor's event id, and for an SMS the message itself) and apply any
  opt-out, then acknowledge (*Respond to Webhook* node). Production URLs are `<n8n>/webhook/<path>`.
- **Messaging:** only `sub-send-sms` calls a carrier endpoint (GHL Conversations or Twilio). Campaign email
  goes through `sub-send-email` (the Send Email node, `cred-smtp`); the error handler's own alert email is the
  one other Send Email node.
- **LLM calls** use the `cred-anthropic` credential, whose base URL is the sandbox gateway
  (`<sandbox>/llm`). The first line of every system prompt is `prompt_version: <id>` (the replay key).
- **Trace events:** write one `events` row per meaningful step so the console can show it:

  ```sql
  INSERT INTO events (tenant_id, client_id, type, summary, workflow_id, execution_id, node,
                      conversation_id, contact_id, payload)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
  -- $5 = {{ $workflow.id }}, $6 = {{ $execution.id }}; type is `domain.action` (contracts/events.ts)
  ```

- **Headless runs:** `POST <n8n>/webhook/ops/call-workflow` with header `x-backburner-ops-token` and body
  `{"workflow_id": "...", "inputs": {...}}` runs any sub-workflow and returns its output items. Tests use
  it; it is never reachable from the public console.

## Credentials (fixed ids, stubs in `n8n/bootstrap/credentials.json`)

| Id | Type | Used for |
|---|---|---|
| `cred-app-postgres` | postgres | app database (all tables in `db/migrations`), chat memory |
| `cred-anthropic` | anthropicApi | Anthropic Chat Model node and HTTP Request → `/v1/messages` (base URL = sandbox gateway) |
| `cred-ghl` | httpBearerAuth | GoHighLevel v2 private integration token |
| `cred-servicem8` | httpHeaderAuth | ServiceM8 API key header |
| `cred-twilio` | httpBasicAuth | Twilio Account SID + auth token |
| `cred-hubspot` | httpBearerAuth | HubSpot private app token |
| `cred-smtp` | smtp | email (Mailpit locally) |
| `cred-ops-webhook` | httpHeaderAuth | protects the internal `ops/*` webhooks (`x-backburner-ops-token`) |

## Workflows

| Id | Trigger | Webhook path(s) | Purpose |
|---|---|---|---|
| `ops-error-handler` | Error Trigger | | classify → alert → `incidents` row |
| `ops-call-workflow` | Webhook (ops token) | `ops/call-workflow` | run any sub-workflow headlessly |
| `sub-load-client-config` | Execute Workflow | | resolve the client from id / GHL location / SMS number |
| `sub-verify-signature` | Execute Workflow | | vendor webhook signature check on the raw body |
| `sub-send-sms` | Execute Workflow | | **only path to a carrier**: consent, suppression, window, GSM-7, segments, claim, per-attempt fence, adapter, reconciliation, ledger |
| `sub-send-email` | Execute Workflow | | the only path to SMTP for campaign email: claim, fence, attempt record; a lost acknowledgement stays unknown |
| `sub-crm-upsert-lead` | Execute Workflow | | CRM-agnostic contact / opportunity / task / note (GHL or HubSpot) |
| `tool-check-availability` | Execute Workflow (agent tool) | | GHL free slots |
| `tool-book-slot` | Execute Workflow (agent tool) | | book an offered slot, idempotent |
| `tool-handoff` | Execute Workflow (agent tool) | | hand the conversation to a person (CRM task) |
| `sub-agent-turn` | Execute Workflow | | pre-guards → AI Agent (tools) → post-guards → send |
| `campaign-reply-classify` | Execute Workflow | | reply → class (opt-out and emergency rules first, then Messages API structured output) |
| `sub-inbound-turn` | Execute Workflow | | one turn for stored inbound messages: debounce, conversation lease, agent or classifier, completion fenced by lease token |
| `in-ghl-inbound-message` | Webhook | `ghl/inbound-message` | GHL InboundMessage: SMS → agent; unanswered CALL → `in-missed-call` |
| `in-twilio-inbound-sms` | Webhook | `twilio/inbound-sms`, `twilio/message-status` | Twilio adapter: inbound SMS (empty TwiML ack) and delivery status |
| `in-missed-call` | Webhook + Execute Workflow | `twilio/voice-status` | missed-call text-back (Twilio `no-answer`/`busy`, or GHL CALL routed in) |
| `in-lead-form` | Webhook | `forms/lead` | signed website lead form → opener + CRM upsert |
| `in-retell-call-analyzed` | Webhook | `retell/call-analyzed` | transcript → summary → CRM note + opportunity |
| `campaign-reactivation-enqueue` | Webhook (ops token) + Schedule | `ops/reactivation-enqueue` | ServiceM8 quotes + overdue services → gates → enrollments + outbox |
| `campaign-outbox-drain` | Schedule (1 min) + Webhook (ops token) | `ops/outbox-drain` | claim due touches (`SKIP LOCKED`) → caps, window, consent, quota → send |
| `ops-inbox-sweep` | Schedule (1 min) + Webhook (ops token) | `ops/inbox-sweep` | re-run inbound work that was acknowledged but never finished |
| `sync-servicem8-job-completed` | Webhook | `servicem8/job-updated` | thin webhook → re-fetch job → CRM Won + invoiced AUD → check-in |

## Sub-workflow inputs and outputs

Inputs are declared on each Execute Workflow Trigger with exactly these names. Optional values are passed
as empty strings or empty objects, never omitted. Each sub-workflow returns one item.

### `sub-load-client-config`
- in: `tenant_id`, `client_id`, `ghl_location_id`, `sms_number` (any one identifies the client)
- out: `{ found: boolean, config: ClientConfig | null, now }` (`ClientConfig` = a `client_config` row; `now` =
  the tenant's business time, its demo clock when one is set, from `demo_now()`)

### `sub-verify-signature`
- in: `scheme` (`ghl-ed25519` | `twilio-hmac-sha1` | `hubspot-v3` | `retell` | `servicem8` | `lead-form`),
  `raw_body`, `headers` (object), `url` (the public URL the vendor called), `tenant_id`, `client_id`
- out: `{ scheme, valid: boolean, reason: string | null, client_id: string | null, account: string | null }`
  (`client_id`: the one client the signed vendor account belongs to; callers load that client)

### `sub-send-sms`
- in: `tenant_id`, `client_id`, `contact_id`, `to` (E.164), `body`, `purpose` (`conversational` |
  `marketing` | `transactional` | `emergency`), `conversation_id`, `business_key` (idempotency key, e.g.
  `reply:<inbound message id>`), `source_workflow`, `outbox_id` and `lease_token` (campaign touches; '' otherwise),
  `turn_token` (agent replies: the conversation turn's ownership token; '' otherwise)
- out: `{ status: sent | duplicate | held | blocked | failed | in_progress | unknown, reason, message_id,
  provider, provider_sid, segments, encoding: GSM-7 | UCS-2, normalised_body, retry_at, queued_outbox_id }`
  - `sent`: accepted by the provider (possibly found by a lookup after an unanswered attempt);
    `duplicate`: an earlier send with this key was accepted; `in_progress`: another execution holds the key;
    `unknown`: an attempt went out and neither its answer nor a lookup settled it (never resent automatically);
    `failed`: retries exhausted with evidence nothing went out (the key is released). A result an expired
    attempt reports after a newer claim took the key is not recorded (`in_progress` or `duplicate`,
    reason `outcome_superseded`).
  - `retry_at`: when a `held` send may next go (the window opening, or the carrier's Retry-After), on the
    business clock. A held conversational reply is queued in the outbox for then (`queued_outbox_id`).
- One message per call: callers sending a batch run their Execute Workflow node once for each item.
- Claims `business_key` (a `messages` row with a dispatch token) before any carrier call. Immediately before
  every attempt `begin_dispatch()` takes the contact's lock, re-reads the claim, the outbox lease, the turn's
  ownership, suppression and consent, and records the attempt (`send_attempts`: exact body, number, token).
  Every outcome is written by `settle_dispatch()`. Writes the ledger `send` row and an `sms.sent` / `sms.held` / `sms.blocked` /
  `sms.failed` / `sms.unknown` / `sms.queued` event with `to`, `purpose`, `segments` (and `body` when sent).

### `sub-send-email`
- in: `tenant_id`, `client_id`, `contact_id`, `to`, `from`, `subject`, `text`, `purpose`, `business_key`,
  `outbox_id`, `lease_token`, `source_workflow`
- out: `{ status: sent | duplicate | blocked | failed | in_progress | unknown, reason, message_id, provider_sid }`

### `sub-inbound-turn`
- in: `tenant_id`, `client_id`, `conversation_id`, `contact_id`, `message_id` (the newest stored inbound
  message), `source` (`ghl` | `twilio`), `wait_seconds` ('' = the client's debounce; the sweep passes 0),
  `recovery` (`'true'` from `ops-inbox-sweep`)
- Runs one turn: `claim_turn()` takes the conversation and all its waiting `inbox` rows under one token and
  lease (a live turn leaves them to a newer message that is still waiting; a recovery turn takes them
  regardless), the token goes to the agent or classifier, and `finish_turn()` marks them done with it.

### `sub-crm-upsert-lead`
- in: `tenant_id`, `client_id`, `contact` `{ contact_id, phone_e164?, email?, first_name?, last_name?,
  suburb?, state? }` (what is left out is read from the stored contact), `opportunity` `{ local_id?, name?, stage?: new | qualified | booked | won | lost,
  value_cents?, owner? }`, `task` `{ title?, due_at?, assignee? }`, `note`, `source`
- out: `{ crm: ghl | hubspot, contact_external_id, opportunity_external_id, task_external_id, created }`
- An opportunity's stage never moves back: a request for an earlier stage than the one last written (kept in
  `crm_mappings.meta`, or read from the open GHL opportunity) keeps the later one (`stageToWrite`).

### `sub-agent-turn`
- in: `tenant_id`, `client_id`, `conversation_id`, `contact_id`, `inbound_text` (debounced, joined by
  newlines), `inbound_message_ids` (array), `trigger` (`inbound` | `missed_call` | `lead_form` |
  `reactivation_interested`), `model`, `prompt_version`, `turn_token` ('' when the caller holds no turn)
- out: `{ action: replied | handoff | emergency | opted_out | ignored | lost, reply_text, fields, stage,
  send_result }` (`send_result` = the `sub-send-sms` output, or null; `lost`: another turn owns the
  conversation now, and this one sent, booked and saved nothing)
- Chat memory: Postgres Chat Memory, table `agent_chat_memory`, session key `<tenant_id>:<conversation_id>`.
  A turn that stopped at the tool-call cap saved nothing there; when it sends the slot offer instead, "Save
  turn" stores the customer's text and the offer as the turn's two messages.
- Fallback: when the draft and its rewrite both fail the checks, or the agent errors (its six-call cap
  included), "Find what this turn did" reads this execution's tool traces (`payload.turn`): its latest
  calendar answer (an empty one included), the hand-off reasons it asked for, made or refused, the booking it
  confirmed, an earlier booking, and the offer sets the customer has received. "Choose the fallback reply"
  (`planFallback`) then sends, through the normal reply path: the pack's `booking_confirmed` for a booking
  this turn made (`guard.booking_confirmed`, stage stays `booked`); or, only for a qualified booking in
  progress (`qualifiedToBook`: the job, when suits, a served suburb for plumbing) with no earlier booking, no
  person asked for and no reply to an offer it does not decline, the pack's `slot_offer` over up to three new
  slots (`slotsToOffer`; `guard.slot_offer`, the offer set is the rendered list, stage `offering_slots`).
  Everything else goes to the hand-off branch, which promises a call-back and sets `handoff` only after
  `tool-handoff` created the task (`guard.handoff_failed` and nothing sent otherwise).

### `tool-check-availability`
- in: `tenant_id`, `client_id`, `date_from`, `date_to` (ISO dates, the last two chosen by the model),
  `turn_execution` (optional: the calling `sub-agent-turn` execution, passed by the workflow, not the model)
- out: `{ timezone, slots: [{ start, end }], note?, already_answered? }` (`note`: `no_free_slots`,
  `calendar_unavailable`, `no_calendar_connected` or `unknown_client`; `already_answered`: only when an
  earlier call in the same turn for the same dates got the same answer from the calendar, telling the model
  to reply now)
- The slots a reply then names are stored by `sub-agent-turn` ("Save turn") as one offer set
  (`offer_sets` + `slot_offers`, in the reply's order), tied to the reply's business key; it counts once
  the carrier accepts that SMS.

### `tool-book-slot`
- in: `tenant_id`, `client_id`, `conversation_id`, `slot_start` (chosen by the model), `slot_end` (ignored:
  the length comes from the stored offer), `customer_text` (what the customer wrote this turn, passed by the
  workflow, not the model), `turn_token` (passed by the workflow)
- out: `{ booked, booking_id, slot_start, reason }` (`reason`: `slot_taken`, `not_offered` (not in the last
  offer set the customer received, or not chosen there affirmatively and unambiguously), `turn_lost`,
  `duplicate`)

### `tool-handoff`
- in: `tenant_id`, `client_id`, `conversation_id`, `reason`, `summary`, `turn_token` (passed by the workflow)
- out: `{ handed_off, task_external_id }`, or `{ handed_off: false, reason, detail }` (`reason`:
  `summary_too_short`, `summary_is_placeholder`, `reason_missing`, `already_booked` (a confirmed booking was
  made since the customer's latest text and the reason is not `asked_for_person`, `complaint` or
  `possible_emergency`), `turn_lost`, `unknown_conversation`; `detail` tells the model what to do instead)

### `in-missed-call` (second entry point: a GHL `CALL` handed over by `in-ghl-inbound-message`)
- in: `tenant_id`, `client_id`, `phone`, `provider`, `event_key`, `external_contact_id`,
  `external_conversation_id`, `inbox_id` (all strings)

### `campaign-reply-classify`
- in: `tenant_id`, `client_id`, `contact_id`, `enrollment_id`, `message_text`, `turn_token`
- Called by the inbound workflows for a contact with an active enrolment. It owns every class's side
  effects, including the interested hand-off: it closes the enrollment, cancels pending touches, primes the
  conversation with the quoted job and suburb and runs `sub-agent-turn` (`trigger: reactivation_interested`).
- An emergency in a campaign reply ("kitchen is flooding") is caught by the same rule as the agent's, before
  classification, and handed to `sub-agent-turn`, which sends the approved script and pages on-call.
- out: `{ class: interested | not_now | opt_out | wrong_number | complaint | emergency, confidence, source:
  rule | llm | fallback }`
