# n8n: bootstrap, tooling and the shared building blocks

Everything here exists so the workflows in [`../workflows/`](../workflows/) boot on a blank machine with no
clicks, stay diffable in git, and share one tested implementation of the fiddly parts (SMS encoding, quiet
hours, signatures, retries).

```
n8n/
  bootstrap/   one-shot container: migrations, credential stubs, workflow import, publish in dependency order
  postgres/    creates the separate n8n and app databases and roles
  tools/       library sync, normaliser, export from the editor
  checks/      headless checks for the shared sub-workflows, with a recording vendor stub
```

## Boot

`docker compose up` runs `bootstrap` before n8n starts: app migrations (`db/migrations`, once each) and seeds,
the credential stubs in `bootstrap/credentials.json` (fixed ids, secrets from the environment), every file in
`workflows/` imported with its fixed id, then `publish.mjs` publishes them in the order in
`bootstrap/manifest.json`. Before publishing anything, `publish.mjs` refuses a manifest that would make a
workflow live before a sub-workflow it calls or its error workflow; the same rule runs in lint.

The n8n owner account comes from n8n's own `N8N_INSTANCE_OWNER_*` variables. Its password is generated per
install on the first bootstrap (`bootstrap/owner-credential.mjs`): a random password and its bcrypt hash, kept
in the `n8nowner` volume and read by n8n through `N8N_INSTANCE_OWNER_PASSWORD_HASH_FILE`. Bootstrap prints the
login in its log; set `N8N_OWNER_PASSWORD` before the first boot to choose it. Nothing about it is committed.
Re-running bootstrap against a running stack (`./scripts/stack.sh run --rm bootstrap`) is safe and is the
quickest way to load edited JSON.

## Editing a workflow

1. Edit in the editor (`http://localhost:5678`; the login is in `./scripts/stack.sh logs bootstrap`, or
   `./scripts/stack.sh exec n8n cat /run/backburner/owner-password.txt`), or edit the JSON.
2. Export back into git: `npm run workflows:export -- sub-send-sms` (or no argument for all).
   The export is normalised: no version ids, instance id, pinned data, static data or timestamps; keys sorted.
3. `npm run workflows:lint` before committing. The rules are in
   [`tests/workflows/lint/rules.ts`](../tests/workflows/lint/rules.ts), each with a one-line description of
   exactly what it checks; [CONTRIBUTING.md](../CONTRIBUTING.md#workflow-conventions) marks which
   conventions they enforce and which are left to review.

## The shared Code-node library

Small pure functions live in [`../src/code-nodes/`](../src/code-nodes/) as TypeScript with unit tests in
`tests/code-nodes/`. n8n's Code node cannot import files or run TypeScript, so a Code node that needs them
declares a block:

```js
// <library gsm7 send-window send-policy>
// </library>
// ...the node's own code, calling decideSend(...)
```

`npm run code-nodes:sync` fills every block with the type-stripped code the node actually uses: the top-level
functions and constants its own code calls, plus what those call in turn (dependencies first, comments and
literals kept exactly, `node:crypto` imports turned into `require('crypto')`). It parses each module, so it
reads real statement boundaries. The block opens with one line naming those functions,
the source files and their tests. Prompt packs pasted into the agent's nodes are refreshed by the same
command. Edit the TypeScript, never the block: lint fails when a block drifts, and
`tests/workflows/code-node-sync.test.ts` fails if a block ships a function nothing uses. The sync refuses,
naming the file and line, anything it cannot carry into a Code node: what the Code-node sandbox does not have
(`URL`, `URLSearchParams`, `fetch`, `process`), imports other than named ones, any top-level statement other
than a `function`, `const` or `let` declaration of one name on its own line, a name declared twice, and
import cycles.

| Module | What it does |
|---|---|
| `gsm7` | GSM-7 normalisation (smart quotes, dashes, ellipses, emoji) and exact segment counting (160/153, 70/67, escapes never split) |
| `send-window` | send windows in the recipient's timezone, state to IANA zone, next opening across daylight-saving changes |
| `send-policy` | the send-time compliance gate used by `sub-send-sms`, and what an earlier message with the same business key means |
| `signatures` | GHL Ed25519, Twilio HMAC-SHA1, HubSpot v3, Retell, ServiceM8 callback token, lead-form HMAC, and binding a webhook to the one client that owns its vendor account |
| `carrier` | carrier/vendor response classification (sent, retry, defer, unknown, rejected, failed), backoff (Retry-After, GHL's 10-second window, jittered exponential) and reconciling an unanswered send against a provider lookup |
| `calendar` | free-slot queries and shaping, the slots a reply offered, which offered slot a customer's message picks |
| `incidents` | incident classes, alert lines, error-context parsing |
| `agent-text` | the text normalisation and negation-aware matching the agent's rules share |
| `agent-inbound` | the agent's rules before any model call: opt-out ("STOP", "pls stop texting me mate"), wrong number, emergencies, autoresponders, prompt injection, and the turn's route; `campaign-reply-classify` and the inbound workflows reuse the opt-out rules |
| `agent-reply` | the checks on a drafted reply (times, prices and bookings only from tool results and the price book, no claim to be human, no safety advice, the segment cap) and the draft's GSM-7 policy |
| `agent-turn` | the agent's reply envelope, collected fields, service area, conversation stage and the hand-off check |
| `agent-prompt` | prompt-pack parsing and rendering, and the prompt variables built from the client's config |
| `phone` | Australian numbers to E.164 |
| `crm` | one lead model to GHL v2 / HubSpot v3 request bodies |
| `candidates` | reactivation candidates from ServiceM8 records or a CSV export, cleaned the same way for both |
| `reply-classifier` | reading the reply classifier's answer, and when it counts as invalid |
| `webhook-body` | the raw-body digest and body parsing for signed webhooks |

Reactivation eligibility is not a library function: the gates are one set-based SQL statement in
`campaign-reactivation-enqueue` ("Apply eligibility gates"), re-checked at send time by the outbox drain,
because Postgres does the date and timezone arithmetic for every candidate at once.

## Shared sub-workflows

Inputs and outputs are frozen in [`../workflows/workflows.md`](../workflows/workflows.md) and typed in
`contracts/workflows.ts`. What callers should know beyond the shapes:

### `sub-send-sms`
- **One message per call.** Set the calling Execute Workflow node to *Run once for each item*; a batch is
  rejected rather than half-sent.
- **`business_key` is the idempotency key.** The outbound `messages` row is claimed under it before the
  carrier is called, so retries, replays and races send once (`duplicate` with the original `message_id`).
  Only a failed send can be claimed again. Held and blocked sends do not claim the key.
- Rules, in order: duplicate, empty body, suppression, consent (marketing needs consent on record), segment
  cap (never truncated: rewrite and retry), send window in the recipient's timezone (reactivation hours for
  marketing, conversational hours otherwise; marketing to an unknown timezone is held), weekly marketing cap.
  `emergency` skips suppression and quiet hours: it is reserved for approved safety scripts.
- Output adds `retry_at` for holds: when the recipient's window next opens.
- Reason codes: held `outside_window`, `unknown_timezone`, `weekly_cap_reached`; blocked `suppressed`,
  `consent_withdrawn`, `no_consent`, `too_many_segments`, `empty_body`, `invalid_number`, `unknown_client`,
  `carrier_error_21610` (the handset replied STOP at the carrier; also suppressed locally); failed
  `carrier_conflict`, `carrier_error_<code>`, `carrier_http_<status>`, `*_retries_exhausted`.
- Carrier calls never throw. 429, 408 and 5xx are retried up to 3 attempts with Retry-After honoured; when
  they run out the result is `failed` and an incident is reported to `ops-error-handler`.
- GHL sends by contact id: an unknown recipient is upserted into GHL first and the id kept in `crm_mappings`.
  Twilio delivery receipts are configured on the number or Messaging Service (`twilio/message-status`).

### `sub-crm-upsert-lead`
- `client_config.crm` picks GHL or HubSpot. Pass `opportunity.local_id` (usually the conversation id): a
  second call updates the same opportunity or deal instead of creating another.
- Stage ids come from `client_config.settings.ghl_stage_ids` / `hubspot_stage_ids`
  (`{ new, qualified, booked, won, lost }`). Without them GHL receives the stage key and HubSpot the default
  sales pipeline's stages.
- HubSpot contacts are upserted on a unique custom property `phone_e164` (create it in the portal), or on
  email when there is no phone.
- Vendor calls retry 3 times; then the execution fails with the node, status and tenant in the message, and
  the Error Trigger opens an incident. Callers that must not fail can set *On Error: continue* on their
  Execute Workflow node.

### `sub-verify-signature`
Runs over the raw body. Secrets are read from `client_config.settings.webhook_secrets`; when the caller does
not know the client yet, every active client of the tenant is tried. ServiceM8 does not sign webhooks: the
callback is registered with a secret `token` query parameter, and the receiver always re-fetches the record.

### `ops-error-handler`
Two entry points, one path: the Error Trigger (every workflow's `settings.errorWorkflow`) and *When a failure
is reported* for failures a workflow handled itself. Each incident is classified, recorded in `incidents`
with an `incident.opened` trace event, and emailed (`settings.alert_email`, else the ops inbox in Mailpit)
at most once per workflow and class per 10 minutes. The Error Trigger only sees the error, so a workflow that
stops on purpose puts its context at the end of the message:
`'Upsert GHL contact' failed: ... [tenant=<id> client=<id> workflow=<id>]`. That fixes the tenant, and lets the
handler record a sub-workflow failure once even though its caller fails too.

## Headless checks

```sh
COMPOSE_PROJECT_NAME=bb-dev PORT_OFFSET=100 npm run checks:sub-workflows      # all
COMPOSE_PROJECT_NAME=bb-dev PORT_OFFSET=100 npm run checks:sub-workflows send # by name
```

Runs every shared sub-workflow through `ops/call-workflow` in a throwaway tenant whose vendor base URLs point
at `checks/vendor-stub.mjs` (started inside the sandbox container, so nothing new is published on the host).
The stub records requests and injects faults (429 with Retry-After, 5xx, Twilio 21610), which is how retries,
exhausted attempts, races on one business key and the Error Trigger path are exercised.
