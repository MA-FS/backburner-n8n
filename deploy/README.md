# Deploying the hosted demo (Fly.io, `syd`)

Live at <https://backburner.fly.dev>. Five Fly apps in one organisation; only the console has a public
address.

```
                         internet
                            │  HTTPS (the only public address)
                  ┌─────────▼─────────┐
                  │ backburner        │  console (ROLE=console): sessions → tenants, scenario runner,
                  │                   │  SSE feed, read-only canvases. Calls fixed paths only.
                  └──┬─────────────┬──┘
   ─ ─ ─ ─ ─ ─ ─ ─ ─ │ ─ ─ ─ ─ ─ ─ │ ─ ─ ─ ─ ─ ─ ─ ─  Fly private network (6PN), *.internal names
        fixed webhook│             │ admin: seed, clock, fault, deliver (ops token)
                  ┌──▼──────────┐ ┌▼───────────────────┐
                  │ backburner- │ │ backburner-sandbox │  vendor mocks + LLM gateway (ROLE=sandbox)
                  │ n8n         ├─► :3000              │  mock state in memory: one machine
                  │ :5678       │ └─────────┬──────────┘
                  └──┬───────┬──┘           │
              SMTP   │       │   ┌──────────▼─────────┐
          ┌──────────▼──┐    └───► backburner-db      │  Postgres 17 on a volume
          │ backburner- │        │ :5432, dbs n8n+app │
          │ mail :1025  │        └────────────────────┘
          └─────────────┘
```

| App | Config | VM | Reached at | Public? |
|---|---|---|---|---|
| `backburner` | `console.fly.toml` | shared-cpu-1x, 256 MB, always on | `https://backburner.fly.dev` | yes (the only one) |
| `backburner-n8n` | `n8n.fly.toml` | shared-cpu-4x, 2 GB, always on | `backburner-n8n.internal:5678` | no |
| `backburner-sandbox` | `sandbox.fly.toml` | shared-cpu-1x, 256 MB, always on, exactly 1 machine | `backburner-sandbox.internal:3000` | no |
| `backburner-db` | `postgres.fly.toml` | shared-cpu-1x, 512 MB, 1 GB volume | `backburner-db.internal:5432` | no |
| `backburner-mail` | `mail.fly.toml` | shared-cpu-1x, 256 MB | `backburner-mail.internal:1025` | no |

- **Private by construction.** The four internal apps have no `[services]` section and no IP allocations,
  so Fly's proxy has no route to them and `<app>.fly.dev` does not resolve. They talk over the organisation's
  WireGuard network using `.internal` names, which is why Postgres runs without TLS. Check after any change:
  `fly ips list -a <app>` and `fly services list -a <app>` must both be empty.
- **The console never forwards a visitor's request.** It serves its own routes only; n8n, mock, gateway
  and admin paths return 404 on the public hostname.
- **The private network is not the only boundary.** Every sandbox admin route (seed, clock, fault, state,
  deliver, tenant reset) needs `OPS_WEBHOOK_TOKEN`, compared in constant time; the LLM gateway accepts only
  callers that send `LLM_GATEWAY_KEY` (n8n's Anthropic credential), and its management routes need the ops
  token. In hosted mode the gateway keeps no request-body debug log, and the mocks' callbacks (ServiceM8
  webhook subscriptions, Twilio status callbacks) and webhook deliveries only ever go to n8n's
  `/webhook/<path>` URLs, so a registered callback cannot reach anything else on the network.
- **Fail-closed hosted mode.** The console and the sandbox run with `PUBLIC_DEMO=true` and refuse to start
  if a secret is missing, a public local default or shorter than 32 characters, if the session cookie is not
  `Secure`, or if any cap is unset (see the table below).
- **One machine each for the console and the sandbox.** The sandbox keeps vendor mock state in memory and
  the console keeps in-flight scenario checklists and open live feeds in memory. Deploy with `--ha=false`
  and check `fly machines list` shows one machine. Sessions, caps and allowances are in Postgres, so a
  console restart loses only the in-flight checklists.
- **Always on, no cold starts.** Every app runs `auto_stop_machines = "off"`: a visitor never waits for a
  machine to boot. n8n also needs to be running for its every-minute Schedule Trigger.
- **n8n on four shared vCPUs.** Shared vCPUs run at a baseline and burst on an accrued balance. With two,
  a visitor or two running scenarios back to back spend the balance and every check slows past its
  deadline; four keep the baseline above a busy visitor's average.
- **Release command.** `backburner-n8n` runs `bootstrap` (migrations, seeds, credential stubs, workflow
  import, publish in dependency order) on a temporary `performance-1x` machine before each release: the
  `n8n publish:workflow` call per workflow spends a shared vCPU's burst balance, which stretches a release
  to about 15 min.
- **Scenarios replay; free chat is on.** The sandbox runs `LLM_MODE=hybrid`: scenario traffic only ever
  replays recordings, and only a visitor's free chat can reach the live model, and only because the sandbox
  has `ANTHROPIC_API_KEY`. The console offers free chat because `FREE_CHAT = "on"`; with it off the phone
  shows "Replay mode" instead of a text box. See [Free chat](#free-chat).

## One-time setup

```sh
fly apps create backburner --org <org>
for a in backburner-n8n backburner-sandbox backburner-db backburner-mail; do fly apps create $a --org <org>; done
fly volumes create pgdata -a backburner-db -r syd -s 1

# Secrets: generate fresh values and pipe them in; they never live in files.
fly secrets import -a backburner-db --stage        # POSTGRES_PASSWORD, N8N_DB_PASSWORD, APP_DB_PASSWORD
fly secrets import -a backburner-n8n --stage       # DB_POSTGRESDB_HOST=backburner-db.internal, DB_POSTGRESDB_PORT,
                                                   # DB_POSTGRESDB_USER=n8n, DB_POSTGRESDB_PASSWORD, N8N_ENCRYPTION_KEY,
                                                   # N8N_INSTANCE_OWNER_EMAIL, N8N_INSTANCE_OWNER_PASSWORD_HASH (bcrypt),
                                                   # APP_DATABASE_URL, APP_DB_HOST, APP_DB_PASSWORD, OPS_WEBHOOK_TOKEN,
                                                   # LLM_GATEWAY_KEY
fly secrets import -a backburner-sandbox --stage   # DATABASE_URL, OPS_WEBHOOK_TOKEN, LLM_GATEWAY_KEY,
                                                   # ANTHROPIC_API_KEY (free chat only)
fly secrets import -a backburner --stage           # DATABASE_URL, OPS_WEBHOOK_TOKEN, SESSION_SECRET (32+ chars)
```

`N8N_INSTANCE_OWNER_PASSWORD_HASH` is supplied here, so the bootstrap does not generate an editor password
(the local stack generates one per install). The editor is unreachable from the internet anyway; to log in
through `fly proxy`, set a new hash for a password you choose.

`OPS_WEBHOOK_TOKEN` must be the same value on n8n, the sandbox and the console; `LLM_GATEWAY_KEY` the same
on n8n and the sandbox (the bootstrap writes it into n8n's Anthropic credential, so changing it means a
redeploy of n8n as well). Generate each with `openssl rand -hex 32`. `DATABASE_URL` and
`APP_DATABASE_URL` are `postgres://app:<APP_DB_PASSWORD>@backburner-db.internal:5432/app` (a direct session
connection: the console's live feed uses `LISTEN/NOTIFY`).

## Deploy (from the project root, in this order)

```sh
fly deploy . -c deploy/postgres.fly.toml --ha=false
fly deploy    -c deploy/mail.fly.toml     --ha=false
fly deploy . -c deploy/sandbox.fly.toml  --ha=false
fly deploy . -c deploy/n8n.fly.toml      --ha=false    # runs the bootstrap first (about 3 min)
fly deploy . -c deploy/console.fly.toml  --ha=false

# then smoke-test the live console once the warm-up has finished: all eight scenarios, one visitor each,
# two visitors at once (the measured passing case on this n8n size; see Capacity). It opens eight sessions, the per-client
# limit for ten minutes: run it before browsing the demo yourself.
CONSOLE_URL=https://backburner.fly.dev npx tsx tests/e2e/run-scenarios.ts
# Load test, not a pass/fail smoke: all eight started in the same second.
CONSOLE_URL=https://backburner.fly.dev npx tsx tests/e2e/run-scenarios.ts --all-at-once
```

**Capacity.** Two load levels were measured on the documented sizes (n8n `shared-cpu-4x`, 2 GB). Two visitors
running scenarios at once is the passing case, and the smoke above runs that way by default (`--concurrency N`
changes it). Observed at two at a time: four browser passes of all eight scenarios passed all 47 checks the
scenarios had then (2026-11-29); since scenario 1 also requires its replies to pass the post-checks there
are 48, and the HTTP smoke passed 48 of 48 on 2026-11-29 and the browser pass (a laptop and a 390 px phone)
48 of 48 on 2026-11-30. Eight scenarios started in the same second is the stressed case: two such runs passed 7 and 6 of
8, with scenario 3's first campaign touch stored 16.5 and 16.9 s after the start against its 15 s deadline
(1.5 to 1.9 s over) and, once, scenario 2's first SMS at 10.3 s against 10 s; every other check passed and
every effect arrived. The deadlines are what a visitor is shown, so they are not loosened for this. Nothing
between two and eight was measured: measure before relying on more than two at once, and add n8n CPU (or queue
mode, `docs/SCALING.md`) if they miss. The console's hidden warm-up also starts all eight at once, which is
why it sometimes reports a miss that no visitor sees.

**Warm-up.** The first execution of each workflow after n8n starts is several times slower than the rest
(the outbox drain took 12 s cold and 1.2 s warm), enough for a scenario's checks to miss their deadlines.
The console watches n8n's health and, whenever n8n comes up, runs every scenario once in hidden warm-up
sessions (they never take a visitor slot). Until that finishes, about a minute and a half after an n8n
restart, visitors see "Getting the workflows ready" with the scenario buttons disabled and a countdown, and
the server refuses scenario starts. Restarting the sandbox clears in-memory mock state, so do it when
nobody is mid-scenario.

**Migrations run before the new workflows.** The release command applies new migrations, then publishes
the workflows; until the new n8n machine replaces the old one, the old workflows run against the new
schema. Deploy when nobody is mid-scenario, and expect the warm-up afterwards.

**Email and Twilio callbacks.** The hosted n8n sends email straight to `backburner-mail` (`SMTP_HOST`); the
pass-through SMTP relay in the sandbox, which tests use to drop or hold an acknowledgement, runs only on the
local stack (`SMTP_RELAY_UPSTREAM`). The seed sets the dental client's `twilio_status_callback_url` from
n8n's `N8N_WEBHOOK_URL`, which the mocks' callbacks may reach.

**A stopped machine stays stopped.** `fly deploy` updates a machine that is stopped (for example after it
hit its restart limit) without starting it, and still reports a good state. After a deploy, `fly status -a
<app>` must show the machine `started` with its check passing; if not, `fly machine start <id> -a <app>`.

**Check after any deploy** (from inside the private network): the admin, delivery and debug routes refuse a
caller without the ops token, and the gateway one without its key.

```sh
fly ssh console -a backburner -C "node -e \"for (const [m,p] of [['GET','/vendors/_admin/state'],['POST','/vendors/_admin/deliver'],['GET','/llm/_debug/requests'],['POST','/llm/v1/messages']]) fetch('http://backburner-sandbox.internal:3000'+p,{method:m}).then(r=>console.log(m,p,r.status))\""
# every line must say 401
```

## Hosted limits (console)

| Setting | Value | What it bounds |
|---|---|---|
| `MAX_CONCURRENT_SESSIONS` | 25 | visitor sessions active in the last 30 min; the next visitor sees a "full" page |
| `SESSIONS_PER_CLIENT` per `SESSIONS_PER_CLIENT_WINDOW_MINUTES` | 8 per 10 min | new sessions one client address may open (`Fly-Client-IP`, stored only as a keyed hash; IPv6 by /64) |
| `SCENARIO_STARTS_PER_WINDOW` per `SCENARIO_STARTS_WINDOW_MINUTES` | 12 per 10 min | scenario runs one session may start |
| `SSE_STREAMS_PER_SESSION` / `SSE_STREAMS_TOTAL` / `SSE_MAX_SECONDS` | 3 / 150 / 600 | open live feeds; the oldest of a session closes first, every feed closes after 10 min and the browser resumes from its last event |
| `CONSOLE_MAX_BODY_BYTES` | 8192 | request bodies, refused (413) before anything parses them; the sandbox caps its own at 4 MB |
| `SESSION_TTL_MINUTES` / `SESSION_IDLE_MINUTES` | 120 / 30 | session lifetime; the sweeper deletes expired sessions, their tenants, their sandbox state and what the console holds in memory for them |

Admission (the cap and the per-client rate) is one transaction under an advisory lock, so concurrent new
visitors cannot overshoot it. The free-chat allowance and the scenario-start count live on the session's
row and change with single atomic updates. Responses carry CSP (`frame-ancestors 'none'`), HSTS,
`X-Frame-Options: DENY`, `nosniff`, a same-origin referrer policy and COOP.

## Free chat

Free chat lets a visitor text Sam and get live model replies. It is on in the hosted demo: the sandbox holds
a spend-capped Anthropic key and `console.fly.toml` sets `FREE_CHAT = "on"`. The limits:

| Setting | Value | What it bounds |
|---|---|---|
| `FREE_CHAT_MESSAGES_PER_SESSION` (console) | 8 | texts one visitor session may send |
| `LLM_DAILY_USD_CAP` (console and sandbox) | US$2 | live spend per day, across all visitors; past it the phone says the day's budget is spent |
| `LLM_MAX_TOKENS_CAP` (sandbox) | 1024 | upper bound on `max_tokens` for any live call: the agent and rewrite request exactly this, the classifier 200 |
| phone numbers (`seed_pool_*` in `fixtures/scenarios.json`) | 18 | visitors chatting at once; each live session keeps its own number, and past the pool the phone says every number is in use |
| `FREE_CHAT_NUMBERS_PER_CLIENT` (console) | 2 | numbers the sessions of one client address may hold at once (a cookieless client opens a session per request); past it the phone says that network has the most chats open |

Before each live call the gateway reserves its worst case (every request byte counted as an input token,
plus the full `max_tokens`) under a lock, and settles to the reported usage afterwards; a call that times out
or returns no usage keeps its worst case. Concurrent calls therefore cannot overshoot the cap. Scenario
traffic (a recorded or scripted conversation, or a scenario workspace) is replayed only and never goes live,
even with a key set.

What a visitor sees: the phone header shows the number they text from, the composer counts the texts left,
and Sam's reply arrives in about 7 to 20 s (4 s of that is the deliberate wait for more texts). A turn that
sends nothing on purpose (an opt-out, or a text from a number that has opted out) says so at once instead of
waiting. At the allowance the composer locks and the phone says the free messages are used up; the scenario
buttons keep working. While n8n warms up after a restart, a new chat is refused with "warming up" and no
allowance is taken.

Measured on the hosted demo on 2026-11-30 (`claude-sonnet-5-5` with adaptive thinking at `xhigh`): twelve
free-chat sessions, two visitors at a time (laptop and 390 px phone), eleven of them booking with varied
wording (one after turning the first times down) plus an out-of-area request, an off-topic question, a change
after booking, an emergency, an opt-out and a prompt injection, made 66 live calls for US$0.59, about US$0.009
a call; the largest output was 563 tokens. A turn makes one call, or two to five when it checks the calendar,
so a booking (two texts) costs about US$0.05. Deterministic routes (opt-out, the emergency script, opted-out
numbers) make no model call.

To turn it on (staging the key lets the next sandbox deploy pick it up in its one restart), then off:

```sh
fly secrets set --stage -a backburner-sandbox ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY"
fly deploy . -c deploy/sandbox.fly.toml --ha=false              # restarts the sandbox (clears mock state)
# deploy/console.fly.toml: FREE_CHAT = "on"
fly deploy . -c deploy/console.fly.toml --ha=false

# off: FREE_CHAT = "off", redeploy the console, then
fly secrets unset -a backburner-sandbox ANTHROPIC_API_KEY
```

## Cost

Always-on machines in `syd`, before Fly's free allowances: n8n (shared-cpu-4x, 2 GB) about US$15 a month,
the other four small machines about US$2–4 each, the 1 GB volume about US$0.15. Roughly **US$25–30 a
month** in total, plus a few cents per n8n release for the temporary bootstrap machine. Model spend is zero
with free chat off and at most `LLM_DAILY_USD_CAP` a day with it on.

## Local equivalent

`docker compose up -d --build --wait` runs the same containers on one machine (console, mocks and gateway
in one process with `ROLE=all`). Locally the stack idles at about 550 MB in total.
