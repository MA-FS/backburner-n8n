# Architecture

Backburner is a set of n8n workflows plus the things they need to be run and believed: a Postgres app
schema, mocks of the vendor APIs, a replay server for the model, and a demo console. The workflows
are the product. Everything else exists so they can run end to end on a laptop with no accounts and no API
key.

## Components

```mermaid
flowchart LR
  subgraph public["Public"]
    console["Demo console<br/>(htmx + SSE)"]
  end
  subgraph private["Private network"]
    n8n["n8n 2.49<br/>workflows"]
    sandbox["Sandbox<br/>vendor mocks + model gateway"]
    pg[("Postgres 17<br/>app + n8n databases")]
    mail["Mailpit"]
  end
  console -- "scenario steps, free-chat texts" --> sandbox
  sandbox -- "signed vendor webhooks" --> n8n
  n8n -- "GHL, ServiceM8, Twilio, HubSpot, Retell APIs" --> sandbox
  n8n -- "/v1/messages" --> sandbox
  n8n -- "SMTP" --> mail
  n8n --> pg
  console -- "LISTEN events, read-only checks" --> pg
  sandbox --> pg
```

| Component | What it is | Where |
|---|---|---|
| Workflows | n8n workflows with fixed ids, one JSON file each, linted in CI | `workflows/`, listed in `workflows/workflows.md` |
| Code-node library | small pure functions (GSM-7, send windows, signatures, CRM bodies, agent guards), unit tested, synced into Code nodes | `src/code-nodes/`, `n8n/tools/` |
| App schema | tenant data (clients, contacts, consent, conversations, messages, inbox, outbox, bookings, ledger, events), the dispatch, turn and offer bookkeeping, and the hosted demo's sessions and model spend (see *Tenants and the demo clock*) | `db/migrations/` |
| Vendor mocks | GHL v2, ServiceM8, Twilio, HubSpot v3, Retell: documented paths, auth, error bodies and rate limits, signed and thin webhooks, fault injection | `src/sandbox/vendors/`, `docs/INTEGRATIONS.md` |
| Model gateway | the Anthropic credential's base URL: replays recorded answers, and sends free-chat conversations to the API when a key is set, under token and daily spend caps | `src/sandbox/llm/` |
| Console | one page: phone, live trace, CRM/job/ROI/ledger panes, the eight scenario buttons and free chat | `src/console/` |
| Bootstrap | one-shot container: migrations, seeds, credential stubs, workflow import and publish in dependency order; zero clicks | `n8n/bootstrap/` |

## Where the logic lives

In n8n. Routing, debounce, qualification, compliance gates, throttling, CRM mapping and error routing are
nodes on the canvas. Code nodes hold only small pure functions whose source is TypeScript in
`src/code-nodes/` ([how the sync works](../n8n/README.md#the-shared-code-node-library)). The sandbox is not on
the decision path: it plays the vendors and the model, nothing more.

One sub-workflow per shared concern, called by fixed id:

- `sub-send-sms` is the **only** path to a carrier (the lint enforces it). It checks consent, suppression,
  the recipient's send window and the segment cap, normalises to GSM-7, claims the message's business key,
  and then, immediately before every attempt, takes the contact's fence and re-reads all of it (see
  *Delivery guarantees*). It sends through GHL or Twilio, reconciles an attempt whose answer was lost with
  the provider, and writes the message row, the ledger row and the trace event. A reply held for the window
  is queued in the outbox, not dropped.
- `sub-send-email` is the same for SMTP (claim, fence, attempt record; a lost acknowledgement stays unknown).
- `sub-crm-upsert-lead` is the only path to a CRM: one lead model mapped to GHL v2 or HubSpot v3 by config.
  An opportunity's stage only moves forward (new, qualified, booked, won; `stageToWrite` in
  `src/code-nodes/crm.ts`): a call-back, emergency or missed call after a booking leaves the deal at booked
  and adds its task, while the conversation's own stage says a person now has it.
- `sub-load-client-config` turns a client id, GHL location or SMS number into the client's row. A new client
  is a new row plus credentials (`npm run new-client`).
- `sub-verify-signature` verifies every vendor's scheme on the raw body (GHL Ed25519, Twilio HMAC-SHA1 over
  the public URL, HubSpot v3, Retell, an HMAC for the lead form, a secret token for ServiceM8, which does not
  sign) and binds the webhook to the one client that owns the vendor account named in the signed payload.
- `sub-inbound-turn` runs one conversation turn for stored inbound messages under one ownership token;
  `ops-inbox-sweep` re-runs it (as a recovery turn) for work that was acknowledged but never finished.
- `ops-error-handler` is every workflow's error workflow, and also takes reported failures.

## Request paths

**Inbound SMS** (`in-ghl-inbound-message`, `in-twilio-inbound-sms`): verify the signature and bind it to a
client, then in **one statement** record the delivery in `inbox` (unique on the vendor's message id, so a
redelivery is dropped) together with the contact, conversation and message; apply an opt-out, if the text is
one, in a **second** statement; and only then acknowledge. The turn (`sub-inbound-turn`) waits out the
client's quiet period (4 s), leaves the batch to a newer message that is still waiting, and otherwise claims
the conversation and every unanswered message in it under one token (`claim_turn`) and runs one agent turn.
A contact in an active campaign goes to `campaign-reply-classify` instead (emergencies still go to the agent).
If the execution dies after the acknowledgement, `ops-inbox-sweep` (every minute) re-queues the messages and a
recovery turn answers them.

**Agent turn** (`sub-agent-turn`): deterministic guards first (opt-out, emergency, autoresponder, loops,
turn limit), then the n8n AI Agent with Postgres chat memory and three tools (`check_availability`,
`book_slot`, `handoff`), then post-checks on the draft (times only from the calendar, prices only from the
price book in any written form, named days only where an offered slot is, "booked" only when a confirmed
booking row exists and only for its day and time, each day and time checked as a pair in its sentence, no
claim to be human, no safety advice, no request for clinical detail in the dental pack, at most two
segments), one rewrite, and then, if the rewrite fails too or the agent stopped at its six-call cap, a
fallback with deliberately little authority (`planFallback`): a booking the turn made is confirmed from the
booking row (`booking_confirmed`); a qualified booking in progress (the job known, when suits, a served
suburb for plumbing; nothing booked before, no person asked for) whose latest calendar answer this turn has
free slots gets a templated offer of up to three the customer has not been offered or turned down, inside any
clock bound they gave ("only after 3pm", "no later than 11am") (`slot_offer`, traced as `guard.slot_offer`); anything else gets the canned reply and a hand-off, promised
only once the call-back task exists. `handoff` refuses a stub summary, and in the turn that has just booked
the job (a booking since that execution started) a note of the booking: a request for a person, a
complaint, a possible emergency, an out-of-area job, or a summary that says what a person is needed for
still goes through. The turn's ownership is
checked before it routes, after the model call, in the tools and at the dispatch fence. `book_slot` books
only a slot from the last offer set the customer received and that the customer's own words choose; its
length comes from the offer. A message the emergency rules recognise does not reach the model: a fixed,
approved script goes to the customer and the on-call person is paged.

**Reactivation** (`campaign-reactivation-enqueue` then `campaign-outbox-drain`): candidates from ServiceM8
quotes or a CSV go through one set-based SQL statement of eligibility gates (consent basis and age,
suppression, duplicates, commercial and VIP accounts, active jobs, a reachable channel). Survivors become
enrollments and `outbox` touches (SMS day 1, email day 3, SMS day 7). A one-minute Schedule Trigger claims
due touches with a lease (`FOR UPDATE SKIP LOCKED`), re-checks every gate at send time in the recipient's
timezone, applies the capacity and opt-out circuit breakers and the per-minute send quota (shared by
overlapping runs), and sends through `sub-send-sms` or `sub-send-email`. Every outbox write is fenced by the
lease token it was claimed under. Campaigns use express consent unless the client records an inferred basis.

**Closed loop** (`sync-servicem8-job-completed`): the thin ServiceM8 webhook carries only a job id, so the
workflow re-fetches the job, marks the CRM opportunity Won with the invoiced amount once per job, and queues
a check-in with the review link for every customer (no review gating).

**Voice** (`in-retell-call-analyzed`): the analysed call becomes a CRM note and an opportunity, with the
same qualified fields the SMS agent collects.

## Delivery guarantees

| Hazard | What stops it |
|---|---|
| Duplicate webhook delivery | `inbox (tenant, source, event_key)` unique; the second delivery is acknowledged and logged as `inbound.duplicate` |
| Crash after acknowledging a webhook | the delivery and the message are stored in one statement and any opt-out in a second, both before the acknowledgement; `ops-inbox-sweep` re-queues work nobody picked up within 30 s or whose turn lease expired, and a recovery turn claims it whatever newer messages were answered since. Every unfinished exit counts an attempt; after five the message fails and an incident opens |
| Two turns on one conversation | `claim_turn()` takes the conversation and its whole pending batch under one token and lease (`limits.turn_lease_seconds`, 120 s). `renew_turn()` checks and extends it before each side effect (tools, the reply send via `begin_dispatch`, the save); a turn that lost it stops, sends and saves nothing, and removes what its model call added to memory unless a newer turn already holds the conversation |
| Sending the same SMS twice | `messages (tenant, business_key)` unique, claimed with a token before any carrier call. `begin_dispatch()` records each attempt in `send_attempts` (exact body, number, token). A 429 is retried; a timeout, 5xx or 409 is looked up at the provider (GHL conversation messages, Twilio message list) and matched against the recorded attempts, so a retry with reworded text still finds the original. Only a conclusive "not there" allows a resend; a failed lookup, an unknown GHL contact or a full page of newer messages is `unknown`: nothing resends it and an incident opens |
| A worker that dies mid-send, or answers late | a claim whose deadline passed with no attempt in flight is taken over with a new token; an attempt in flight with no answer is reconciled with the provider first; a key with an accepted attempt is never claimed again. Every outcome goes through `settle_dispatch()`: non-accepted outcomes apply only under the attempt's own token and expected state, and nothing moves a key out of `accepted`. A row written with only `status` gets its dispatch state from that status and a deadline from its creation time |
| STOP racing a due send | `begin_dispatch()` (before every attempt) and every opt-out take the same per-contact advisory lock. A dispatch decided after the opt-out sees the suppression and refuses; the opt-out waits for every attempt already in flight until it is answered or its 25 s deadline passes (SMS and email share that deadline; the waits are 30 s, checked by the `dispatch-timings` lint rule). After the opt-out is stored no new attempt is authorised; a request already on the wire may still complete, and its answer is recorded. Every outbox write is fenced by lease token and status, so a stale run cannot overwrite a cancellation |
| Email sent twice | `sub-send-email` claims the business key and records attempts the same way. Only a refusal SMTP gave before taking the message releases the key; a timeout, dropped connection or lost acknowledgement is `unknown` and not resent automatically |
| Overlapping drains and `sends_per_minute` | a per-client, per-minute quota row both runs draw from (`take_send_quota()`); the rest wait a minute |
| A carrier asking for a long wait | a Retry-After over 30 s is not cut short: the touch (or the held reply) is re-queued for that time |
| An after-hours reply | held by the window and queued in the outbox for the window's opening, under the same business key |
| Two customers taking one slot | `bookings` unique on calendar and slot start, reserved before the GHL appointment is made; the second booking gets `slot_taken` |
| Booking on the model's say-so | a reply's offered slots are stored as one ordered set tied to its business key (`offer_sets`), and count only once the carrier accepts that SMS (a held reply's set counts when the drain sends it). `book_slot` resolves the customer's own words against the latest accepted set, in the order the SMS showed it, and books only an affirmative, unambiguous choice |
| A delivery report for another client's message | the Twilio status update is bound to the client its signature was verified for (`client_id` in the update) |
| A forged or misrouted webhook | each webhook is bound to one client by the signed vendor account id and verified only with that client's credential; fixture keys and the tenant header only for sandbox clients |
| Rate limits and outages | carrier calls classify 429/5xx with Retry-After and backoff; exhausted retries become `failed` plus an incident; CRM calls retry three times, then fail the execution so the Error Trigger opens the incident |
| A create whose response was lost | the CRM workflow searches for the contact's open opportunity before creating, and turns a duplicate refusal into an update |

`tests/e2e/races.test.ts`, `outcomes.test.ts` and `turns.test.ts` drive these against a running stack. The
mocks can park a request at a named point until the test releases it (a "hold"), so each test lands inside
the interval it names: after the send policy was read and before the dispatch fence, while a drain's gates
are pending, while an attempt's lookup is still out after its deadline, inside a turn's model call. They assert
on the provider side (the carrier mock's own records and request timestamps, Mailpit's receipts through a
pass-through SMTP relay that can hold or drop an acknowledgement) as well as on the rows.
`tests/e2e/recovery.test.ts` kills n8n between an acknowledgement and the turn, and inside a turn's model call.

### Dispatch states

```
claimed ──► dispatching ──► accepted                      (provider returned an id)
   ▲            │  ├──────► rejected / failed             (refused for good, or retries exhausted with evidence
   │            │  │                                        nothing went out: the key can be claimed again)
   │            │  └──────► retry_wait ──► dispatching    (429, or the provider has no such message)
   │            └─(no answer)──► reconcile at the provider ──► accepted | claim again | unknown
   └── a claim (or retry_wait) whose deadline passed with nothing in flight is taken over
```

### Where the invariants live in SQL

Migrations are applied once each in filename order and never edited, so a routine's current definition is
in the last migration that creates it. Each function a workflow calls takes the tenant as its first argument
and scopes every read and write to it.

| Routine | Current definition | Called from | Serialises on | When |
|---|---|---|---|---|
| `begin_dispatch` | `0005_send_attempts.sql` | `sub-send-sms`, `sub-send-email` ("Begin dispatch") | per-contact advisory lock (`contact_lock_key`, 0004); checks the claim token, outbox lease and, for agent replies, the turn token | immediately before every provider attempt, retries included |
| `settle_dispatch` | `0005_send_attempts.sql` | `sub-send-sms`, `sub-send-email` | the message row; a non-accepted outcome applies only under the attempt's claim token and expected state | after every provider answer or lookup; the only writer of an outcome |
| `await_contact_dispatches` | `0005_send_attempts.sql` | every opt-out writer: `in-ghl-inbound-message`, `in-twilio-inbound-sms`, `campaign-reply-classify`, `sub-agent-turn` | the same per-contact lock | in the statement that stores the suppression |
| `take_send_quota` | `0004_dispatch_fencing.sql` | `campaign-outbox-drain` ("Apply send gates") | the client's `send_quota` row for the current minute | before a claimed batch is sent |
| `claim_turn` | `0006_turn_ownership.sql` | `sub-inbound-turn` | the conversation row | after the quiet period, before the agent turn |
| `renew_turn` | `0006_turn_ownership.sql` | `sub-agent-turn`, `tool-book-slot`, `tool-handoff` | the conversation row; the token must match the conversation and its leased inbox rows | before each side effect of a turn |
| `finish_turn` | `0006_turn_ownership.sql` | `sub-inbound-turn` | the conversation row, owner's token only | when the turn ends or fails |
| `record_offer_set` | `0007_offer_sets.sql` | `sub-agent-turn` ("Save turn") | unique per reply business key | when a turn that offered slots is saved |
| trigger `messages_offer_set_on_acceptance` | `0007_offer_sets.sql` | `messages.dispatch_state` updates | the offer set row | when the reply carrying the offers is accepted |
| trigger `messages_dispatch_default` | `0005_send_attempts.sql` | every insert into `messages` | | fills dispatch state and a deadline for rows written with only `status` |
| `demo_now` | `0003_demo_clock.sql` | `sub-load-client-config`, `begin_dispatch`, `settle_dispatch` | | wherever business time is read |

A schema change is a new migration; prove it on a database upgraded from the previous release and on a
clean boot.

## Tenants and the demo clock

Tenant data carries `tenant_id` and cascades from `tenants`, including the dispatch, turn and offer
bookkeeping and the agent's chat memory (whose `tenant_id` is generated from the memory session id). Every
vendor mock keys its state by the `x-backburner-tenant` header. Locally everything runs as tenant `local`.
Three things are owned differently, on purpose:

- **`llm_calls`** keeps `tenant_id` for attribution only and does not cascade, so the hosted daily spend cap
  survives tenant deletion.
- **`visitor_sessions`** belongs to a browser session, not a tenant. A session creates one workspace tenant
  after another (each scenario run or chat replaces the previous one); each workspace names its session in
  `tenants.meta`, and the sweeper deletes the workspaces of an expired or idle session with it.
- **`schema_migrations`** is the bootstrap's record of applied migrations (`n8n/bootstrap/migrate.mjs`).

On the hosted demo each workspace starts with copies of the demo client rows; deleting the tenant removes
everything it holds in one statement.

Business time comes from one function, `demo_now(tenant)`: the tenant's demo clock when one is set,
otherwise real time. Send windows, the agent's idea of "today", calendar searches and campaign gates all
read it; leases, debounce and retries stay on real time. The console pins each workspace to the moment the
replay recordings were made, so the scenarios behave the same on any day and at any hour, and tests use the
clock to land on window edges and daylight-saving changes.

## The model

The n8n Anthropic credential always points at the gateway (`<sandbox>/llm`), which only answers callers
holding its key. In replay mode (the default) it serves a recorded response keyed by prompt version, a hash
of the first customer message, the turn and the step, and fails loudly on an unknown key.

`LLM_MODE=hybrid` with `ANTHROPIC_API_KEY` set still replays every recorded key. An unrecorded request goes
upstream only when the console registered its conversation as a visitor's free chat (`llm_free_chat`) and the
tenant (when the request names one) is a chat workspace; scenario conversations, and anything without that
provenance, are refused rather than sent. A live call is bounded by a token cap, a timeout and a daily spend
cap that it reserves its worst case against before it starts (so concurrent calls cannot overshoot it). It
settles to the provider's reported usage; a missing, null or empty usage, an unreadable body or any 5xx keeps
the worst case, and only a 4xx error settles at zero. The hosted demo has free chat on, eight texts per
visitor under a US$2 daily cap ([deploy/README.md](../deploy/README.md#free-chat)).

Agent turns use `claude-sonnet-5-5` and reply classification uses `claude-haiku-5-5` with JSON-schema
structured output; both are per-client settings, and [`evals/`](../evals/README.md) compares them. The agent
model runs adaptive thinking at the effort `agentEffort` (`src/code-nodes/agent-turn.ts`) picks for it:
`xhigh` for Sonnet, because at its default Sonnet often skips thinking on the step after a tool result and
calls another tool (a `handoff` with a stub summary, or the same `check_availability` again) instead of
replying; Haiku keeps its default `medium`, since at `xhigh` it can spend its whole 1024-token budget
thinking. The agent and the rewrite each request 1024 output tokens, and the rewrite runs at `low` effort.
That is a measured setting, not a guarantee: at 512 tokens a recorded rewrite spent all of them thinking and
returned nothing; at `low` with 1024 the same rewrite answered in 90. A rewrite that still ends with no
usable reply counts as a failed rewrite (the fallback in the agent turn). The classifier asks for one label
from a fixed schema with 200 tokens and thinking off (`thinking: disabled`), so the budget is all answer; its
recordings use 17 to 20 output tokens. The hosted gateway caps `max_tokens` at 1024, the budget the
workflows request, so hosted calls get the budget the recordings and evals were made with.

## Running it

- **Local:** `docker compose up` (or `./scripts/stack.sh up -d --build --wait` with a `PORT_OFFSET` to run
  several stacks side by side). Console, n8n editor and Mailpit bind to localhost only.
- **Hosted:** the console is the only public service. n8n, the sandbox and Postgres sit on a private
  network; the console talks to the sandbox, never to n8n's editor or API. The sandbox's admin routes still
  need the ops token, and its mocks call back only to n8n's webhook paths. Sessions, the visitor cap and the
  per-visitor limits are rows in Postgres, changed atomically. `deploy/` has the configuration and limits.
- **Scale:** `compose.queue.yaml` runs n8n in queue mode with Redis, workers and a webhook processor. See
  `docs/SCALING.md` for what breaks first.

## Tests

| Layer | Command | Needs a stack |
|---|---|---|
| Types, lint, unit, contracts, vendor mocks, console, image pins, evals in replay | `npm run typecheck && npm run lint && npm test` | no |
| Workflow lint, normalised JSON, Code-node drift, generated schemas, eval reports | `npm run workflows:lint`, `npm run workflows:normalise -- --check`, `npm run code-nodes:sync -- --check`, `npm run contracts:gen` (no diff), `npm run evals -- --check` | no |
| Cold boot, smoke, the eight scenarios through the console, console isolation, shared sub-workflows (headless, against a recording vendor stub), campaigns, races, send outcomes, turns and bookings, hosted limits (against the real mocks), the agent scenarios headless, crash recovery, warm restart | `./scripts/e2e.sh` | builds its own |

The eight scenarios run twice per boot, eight visitors at once each time: straight after n8n starts, where
every outcome must arrive, nothing must happen twice or out of place, and no check may miss its deadline by
more than a 5 s first-run allowance; and then on fresh tenants once every workflow has run, where every step
must be sent and every check must meet its deadline. The first execution of a workflow after n8n starts is
slower (node types load, Code nodes compile), so exact deadlines are judged on the second. The platform smoke
runs before the first batch and already exercises signed GHL intake and the replay agent once.
`scripts/e2e.sh` does this after the cold boot and again after a warm restart, and fails the run if any of
its vitest suites skips a test. CI (`.github/workflows/ci.yml`) runs the first two rows on every push to
`main` and every pull request, then the third.

## Known limitations

What the design enforces, where it stops, and what a demo against mocks does not prove:

- **A request already on the wire can complete after an opt-out.** The fence guarantees that no carrier or
  SMTP attempt is *authorised* after a STOP is stored. An attempt already in flight is waited for up to its
  25 s deadline (HTTP calls time out at 15 s); past that the opt-out commits, and the provider may still accept
  the request afterwards. Its answer, when it comes, is recorded. SMTP gives no upper bound on how long a
  relay takes to answer, so an email can be accepted after the opt-out committed. An opt-out arriving while a
  send to that contact is in flight also delays that webhook's acknowledgement by up to the deadline.
- **Provider lookup lag.** An attempt whose answer was lost is matched against the provider's records. A real
  provider can be slow to show a just-accepted message; a lookup inside that lag sees nothing, and the key
  could be sent a second time (the second acceptance is recorded and flagged as a duplicate). The mocks show
  messages at once. In production, delay the first lookup or use the provider's idempotency where it has one.
- **Contact-less SMS on GHL.** GHL is searched by contact, so a lost answer for a recipient with no stored
  contact (and so no GHL id) cannot be reconciled: it stays `unknown` and a person checks. Agent replies and
  campaign touches always have a contact.
- **Email is not reconciled.** A lost SMTP acknowledgement is `unknown`, never resent, and needs a person to
  check the relay's log. An email provider with a message API would let `sub-send-email` reconcile like SMS.
  The local stack's SMTP relay (used to test this) is not deployed; the hosted demo sends straight to Mailpit.
- **Memory written during a model call.** The AI Agent node writes chat memory when the model call ends, which
  the turn cannot fence. A turn that lost its lease during the call removes what it added, unless a newer turn
  already claimed the conversation (that turn may have read it); then the rows stay and the trace records
  `agent.turn_superseded`. The window needs a single model call longer than the 120 s lease.
- **Side effects inside one step.** Ownership is checked before each tool call, send and save, not during
  them: a booking checks it before reading its offers, then re-checks the calendar and reserves (one GHL call
  in between). CRM writes in the hand-off and emergency branches are checked once, before the branch.
- **Inbound SMS recovery scope.** `ops-inbox-sweep` recovers inbound SMS (both adapters). A
  Twilio voice status callback acknowledged and then lost is not re-run; GHL missed calls are recorded but
  their text-back also runs only from the webhook execution.
- **Slot choice is rule-based.** `slotChoice` reads the reply clause by clause (refusals, questions,
  corrections, explicit am/pm, positions in the SMS's order) and books only an affirmative, unambiguous
  choice, with a table of more than 25 replies in the tests. Anything looser ("whichever is easier") is
  refused and the agent asks again: deliberate, but it can cost a turn, and wording outside the rules can
  still be misread.
- **Reply checks are pattern rules.** `checkReply` checks each day and time as a pair within its sentence,
  resolves "today" and "tomorrow" on the business clock, reads opening-hours sentences against the business
  hours, and catches booking claims without a booking, prices outside the book and clinical requests, with
  tests per class. Offers and confirmations are still written by the model, so this is a check, not proof
  that no misleading reply can pass; the evals re-run the same validator and cannot show that either.
- **Twilio `StatusCallback` comes from config.** It is sent from `settings.twilio_status_callback_url`; a
  client without one sends an empty value, which the mock ignores and which is not verified against Twilio
  (configure the URL on the number or Messaging Service as well).
- **Webhook binding needs the account ids in config.** A client is bound by `ghl_location_id`, `sms_number` +
  `settings.twilio_account_sid`, `settings.retell_agent_id`, `settings.hubspot_portal_id`. A client without
  them receives no webhooks for that vendor. The sandbox flag (`settings.webhook_sandbox`) must stay off for
  real clients: it accepts the committed fixture keys and the tenant header.
- **The console's live trace covers late commits within 30 s and 300 events.** Event ids come from a
  sequence, so an event can commit after one with a higher id has been sent. On every read and on reconnect
  the feed looks again at the workspace's newest 300 events from the last 30 s, and the page drops repeats
  and keeps rows in id order. Both bounds apply together: an event that commits more than 30 s after it was
  written, or once 300 newer events of its workspace exist, is missed until the page is reloaded (the
  busiest scenario writes about 40 events a run). Reads also happen on the feed's 15 s heartbeat, so a
  notification lost while the console reconnects its LISTEN connection delays an event by 15 s at most.
- **Free-chat numbers are held per session.** A session keeps its number until it ends or goes idle, so
  the 18-number pool is also the most visitors that can chat within one idle window. The UNIQUE column on
  the session row makes a shared number impossible. The sessions of one client address hold at most
  `FREE_CHAT_NUMBERS_PER_CLIENT` numbers (2), which stops one network emptying the pool without cookies; it
  does not tell people apart, and neither a cookie nor a client address identifies a person.
- **Free-chat spend is an estimate.** The budget path is tested against a fake upstream and the real Postgres
  ledger (`tests/contracts/llm-budget.test.ts`); the cost of each call is computed from list prices, not
  read from the provider's bill. n8n's Anthropic node sends no tenant header, so live calls are not
  attributed to a visitor in the ledger; the caps that matter (texts per visitor, spend per day) do not
  need that.
- **The model still makes filler tool calls; they no longer cost a booking.** On the step after a tool result,
  `claude-sonnet-5-5` sometimes calls another tool without thinking instead of replying: a `handoff` with a
  stub summary or a note of the booking (refused), or `check_availability` again for the same dates (answered
  with `already_answered`, which the model often ignores: the note sits inside a tool result). At the model's
  default effort this happened on almost every first reply after a calendar lookup, and in one or two bookings
  in ten it ran on to n8n's six-call cap and the canned hand-off. With thinking at `xhigh` it is rarer. A turn
  that still ends without a usable reply confirms a booking it made, offers a qualified booking new slots from
  its own lookup, or hands off; it does not offer times to a request it cannot book. Measured on the live
  model: 20 local booking conversations with varied wording all reached a confirmed slot; five first turns
  repeated a lookup and one reached the cap (a complete first text, which the fallback answers with a slot
  offer). On the hosted demo, eleven bookings in fresh sessions, two visitors at a time, all reached a
  confirmed slot; two first turns repeated a lookup, none reached the cap, and the model's stub hand-offs were
  refused (`tool.handoff_refused`) without ending the conversation. A reply takes about 7 to 20 s (the
  thinking adds a few seconds) and a booking
  costs about US$0.05 in model calls.
- **Hosted capacity is measured at two and eight simultaneous scenario runs.** On the hosted demo's n8n size
  (`shared-cpu-4x`, 2 GB) two visitors running scenarios at once meet every deadline; eight started in the
  same second miss by up to 1.9 s (scenario 3's first campaign touch at 16.9 s against 15 s; once scenario 2's
  first SMS at 10.3 s against 10 s), with every effect still arriving. Nothing in between was measured. The deadlines stay as shown to visitors; the measurements
  and the hosted smoke's default are under "Capacity" in [deploy/README.md](../deploy/README.md).
- **The mocks are not the vendors.** Lookup routes, rate limits and error bodies follow the vendors' docs
  (`docs/INTEGRATIONS.md` lists the known differences), but timing, eventual consistency and undocumented
  behaviour are not modelled.
