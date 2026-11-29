# Contributing

Conventions for working on Backburner. The short version: the n8n canvases are the product, so keep them
readable; everything else exists to make them runnable and testable.

## Run it

```sh
npm ci
./scripts/stack.sh up -d --build --wait     # Postgres, n8n, sandbox + console, Mailpit
./scripts/smoke.sh                          # platform checks, about a minute
npm run typecheck && npm run lint && npm test
```

`npm run typecheck` is one TypeScript project over the app, tests, contracts, scripts, the n8n tooling and
headless checks, the evals and the type-checked bootstrap modules. `npm run lint` is Biome (formatting plus
its recommended rules, and no non-null assertions); it should finish with no diagnostics at all.

Console on <http://localhost:3000>, n8n editor on <http://localhost:5678> (`owner@backburner.test`, with a
password generated for your install: `./scripts/stack.sh logs bootstrap | grep login`), Mailpit on
<http://localhost:8025>. To run a second copy side by side:
`COMPOSE_PROJECT_NAME=bb-two PORT_OFFSET=100 ./scripts/stack.sh up -d` (ports move by the offset).

Replay mode is the default and needs no API key. `LLM_MODE=hybrid` plus `ANTHROPIC_API_KEY` turns on the
console's free chat, which may call the live API; scenarios still replay. `LLM_MODE=record` sends every
request upstream and writes new recordings ([The model](docs/ARCHITECTURE.md#the-model)).

## Layout

| Path | What lives there |
|---|---|
| `workflows/` | One JSON file per n8n workflow, plus `workflows.md` (ids, webhook paths, sub-workflow inputs and outputs) |
| `contracts/` | zod schemas shared by everything: vendor payloads, database rows, console events, scenarios. JSON Schema copies in `contracts/schema/` (`npm run contracts:gen`) |
| `db/` | Migrations and idempotent seeds for the app database |
| `n8n/bootstrap/` | Zero-click bootstrap: owner, migrations and seeds, credential stubs, import and publish order |
| `n8n/tools/` | Syncing the Code-node library into workflows, normalising exported workflow JSON |
| `n8n/checks/` | Headless checks of the shared sub-workflows against a recording vendor stub |
| `src/code-nodes/` | Small pure functions used inside Code nodes, unit-tested here |
| `src/sandbox/` | Vendor mocks and the LLM gateway (replay, live, record) |
| `src/console/` | The demo console: sessions, scenario runner, SSE trace, free chat |
| `src/lib/` | What both roles share: Postgres pool and transactions, runtime config, private-route auth, the conversation hash, the HTTP listener, today's model spend |
| `prompts/` | The agent's prompt packs, synced into the workflows like the Code-node library |
| `fixtures/` | Scenarios, vendor payloads, LLM recordings, seed data |
| `evals/` | Labelled conversations replayed against both models, and the committed results |
| `tests/` | Unit and contract tests (`npm test`) and the stack suites `scripts/e2e.sh` runs |
| `scripts/`, `deploy/` | Stack, smoke and e2e scripts; the hosted demo's Fly config |
| `docs/` | Architecture, integrations, compliance, scaling, handover; `docs/client/` for client-facing templates |

## Workflow conventions

Marked **(lint)** where `npm run workflows:lint` checks the rule exactly (each rule's `description` in
[`tests/workflows/lint/rules.ts`](tests/workflows/lint/rules.ts) says what it checks) and **(test)** where
[`tests/platform/contracts.test.ts`](tests/platform/contracts.test.ts) does; the rest are review
conventions.

- **Fixed ids equal the file name** (`sub-send-sms.json` has id and name `sub-send-sms`) **(test)**. Execute
  Workflow nodes reference sub-workflows by id **(lint)**. A new workflow goes in `WORKFLOW_IDS`
  (`contracts/workflows.ts`) and in the publish order (`n8n/bootstrap/manifest.json`), callees first
  **(test, lint)**, and gets a section in `workflows/workflows.md`.
- **Name nodes with a verb** ("Record in inbox", "Send via GHL Conversations"). The lint only rejects
  default names ("HTTP Request3").
- **Lay out left to right**, with backward edges only for retry loops **(lint)**, and **one sticky note per
  stage** explaining why, not what. The lint requires sticky notes on any workflow of more than three
  nodes, and that notes do not overlap and each node sits wholly inside or outside a note.
- **Every workflow sets the error workflow** to `ops-error-handler` **(lint)**.
- **Inbound deliveries verify, persist, then acknowledge.** The workflows that take vendor and form
  deliveries (`in-*`, `sync-servicem8-job-completed`) run `sub-verify-signature` on the raw body, insert into
  `inbox` (unique on the vendor's event id, so a redelivery does nothing) and only then respond. Delivery
  receipts (`twilio/message-status`) update the message they report on, and `ops/*` webhooks are internal
  and token-checked.
- **Only `sub-send-sms` talks to a carrier** **(lint)**. Anything that texts a customer calls it.
- **No secrets in workflow JSON** **(lint)**, no `$env` in expressions, no paid-only features (`$vars`).
  Per-client values come from `sub-load-client-config`; credentials are referenced by fixed id.
- **Edit, export, normalise** **(lint: files normalised)**. Change a workflow in the editor or the JSON,
  re-run the bootstrap, export, and keep the diff small and reviewable ([n8n/README.md](n8n/README.md#editing-a-workflow)).
- **Log what matters to the trace**: one `events` row per meaningful step, type `domain.action`
  (`contracts/events.ts`), a one-line summary a business owner could read, and the n8n execution id.

## Contracts and data

- Change a contract in `contracts/`, regenerate the JSON Schema, and update every caller in the same change.
  `tests/platform/contracts.test.ts` fails when the workflows, the contracts and the manifest disagree.
- Tenant data carries `tenant_id`, cascades from `tenants`, and every query on it filters on the tenant. The
  demo console gives each visitor a tenant, so a missing filter shows up as one visitor seeing another's
  data. The exceptions (model spend, visitor sessions, migration bookkeeping) are listed under
  [Tenants](docs/ARCHITECTURE.md#tenants-and-the-demo-clock).
- Money is integer cents (AUD), times are `timestamptz`, phone numbers are E.164.
- Demo data is synthetic and labelled so. Mobile numbers come only from ACMA's reserved fictitious range
  (the list is in `contracts/common.ts`); landlines use `(0X) 5550 xxxx` or `(0X) 7010 xxxx`.

## Adding a client

```sh
npm run new-client -- --id example-plumbing --name "Example Plumbing Co" \
  --sms-number +614xxxxxxxx --on-call-mobile +614xxxxxxxx --timezone Australia/Sydney
```

This writes `clients/<id>/` (ignored by git): the `client_config` row validated against the contract, an
idempotent SQL file and a checklist. The row starts inactive with no prices, suburbs or safety scripts, so
the agent cannot quote or advise until the client has approved them. No workflow changes are needed.

## Adding a demo scenario

Add it to `fixtures/scenarios.json` (steps with `{{tenant_id}}` / `{{now}}` placeholders, and the
observations that must hold), plus any LLM recordings under `fixtures/llm/`. Step times (`at_ms`) and
observation deadlines (`within_ms`) count from when the first step is due, after the run's setup. A customer
text that answers the agent sets `after_replies` (how many texts the customer must have had first), so each
text starts its own turn as it did when the conversation was recorded, however slow the previous turn was.
If fewer of those texts were stored by the time every check has its verdict (or by the step's own offset, if
later), the step and the rest of the script are not sent, and the run fails saying which reply never came.
Every step is given the full time its kind may take to be answered (`ANSWER_MS` in
`src/console/scenarios/schedule.ts`, which both runners use).
The console picks it up, and `tests/console/scenarios.test.ts` checks that every step targets a registered
webhook path.

## Tests

| Command | What it covers |
|---|---|
| `npm test` | contracts, vendor mocks and the LLM gateway, code-node functions, console logic, workflow lint, image pins, evals in replay |
| `npm run workflows:lint` | the workflow lint on its own |
| `npm run evals -- --check` | the committed eval reports match what the recordings produce |
| `./scripts/smoke.sh` | the platform on a running stack: bootstrap, signed webhooks, agent replay, schedule trigger |
| `npm run checks:sub-workflows` | the shared sub-workflows on a running stack, against a recording vendor stub |
| `./scripts/e2e.sh` | everything on a fresh stack, as CI runs it: cold boot, smoke, the eight scenarios, every stack suite, crash recovery, a warm restart |

Stack suites skip unless their environment says a stack is there: `STACK_TESTS=1` for the campaign, race,
outcome, turn and hosted-limit suites, plus `CRASH_TESTS=1` for crash recovery (it kills n8n), `E2E=1` for the
headless agent scenarios, and `CONSOLE_URL` for the suites that drive the console. `scripts/e2e.sh` sets them
all and fails if any test was skipped. To run one against your stack:
`STACK_TESTS=1 PORT_OFFSET=<n> npx vitest run tests/e2e/races.test.ts`.

## Images

Every image is pinned by tag and digest, and every reference to one repository (compose files, Dockerfiles,
Fly config) must carry the same pin: `tests/platform/image-pins.test.ts` fails otherwise. Change them together
in one commit.

## Commits

Small and focused, imperative subject line ("Debounce double texts into one agent turn"), body explaining
why when it isn't obvious. Keep generated files (`contracts/schema/`) in the same commit as their source.
