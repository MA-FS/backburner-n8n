# Scaling

The default stack is one n8n process in regular mode, Postgres, and the sandbox. That is the right shape for one
client and for the demo. This page covers what changes as volume grows, and what breaks first at roughly
**100,000 SMS a week** (about 70 clients doing 1,500 a week each, or a few large reactivation pushes).

## Why the workflows already scale

The parts that usually fall over at volume are designed around the database, not around n8n's memory:

- **Outbox, not Wait nodes.** A campaign never sleeps inside an execution. Every future touch is an `outbox` row
  with a `due_at`, and a one-minute drain sends what is due. An n8n restart, a deploy or a crashed worker loses
  nothing.
- **Leases with `FOR UPDATE SKIP LOCKED`.** The drain claims due rows with a five-minute lease. Two drains
  running at once (an overlapping tick, or several queue-mode workers) claim disjoint rows, and the business
  key stops a second send of the same touch. A crashed run's rows are claimed again once the lease expires.
- **Idempotency keys everywhere.** The `outbox.business_key` (`stale-quote:<job>:step-2`), `inbox` event keys,
  `enrollments` (one per contact, campaign and source record) and `bookings` are all unique, so any step can be
  retried or replayed safely.
- **Set-based gates.** Eligibility for a whole campaign, and the send-time gates for a whole batch, are each one
  SQL statement (`campaign-reactivation-enqueue` "Apply eligibility gates", `campaign-outbox-drain` "Apply send
  gates"). The cost grows with the batch, not with the number of n8n nodes per contact.
- **Per-client isolation.** A scheduled enqueue runs each client as its own execution, so one client's ServiceM8
  outage or bad export does not stop another client's.

## Queue mode

`compose.queue.yaml` runs the same workflows with n8n split into a main instance (editor, schedules), workers
and a webhook processor, with Redis as the execution queue:

```sh
COMPOSE_PROJECT_NAME=bb-queue ./scripts/stack.sh -f compose.yaml -f compose.queue.yaml up -d --wait
./scripts/stack.sh -f compose.yaml -f compose.queue.yaml up -d --scale n8n-worker=3
```

Nothing in the workflows changes. The platform smoke test and the campaign test suite pass unchanged in queue
mode. In production, route `/webhook/*` to the webhook processors behind a load balancer and keep the main
instance out of that pool. n8n's guidance is that the main process should not take webhook traffic, or the
editor slows down ([n8n docs: queue
mode](https://docs.n8n.io/deploy/host-n8n/configure-n8n/scaling/enable-queue-mode)). Every process shares the
encryption key, the Postgres database and Redis.

## What breaks first at 100k SMS a week

In the order you will meet them:

1. **Carrier throughput, not n8n.** 100k a week is about 600 an hour across a working week, but reactivation
   is bunched into Tue-Thu 09:00-17:00. That is 24 hours a week, so about **4,200 an hour at peak**. A single
   GHL location or Twilio long code will not take that. Use per-client sending numbers (each client already
   has its own) and `limits.sends_per_minute`, a per-client quota per minute that every drain run (and every
   queue-mode worker) draws from. For Twilio, a Messaging Service with a number pool. Spread campaigns across
   the three window days rather than starting them all on Tuesday morning.
2. **Execution data.** Every send is a sub-workflow execution, and execution data holds message text (PII). At
   this volume keep `EXECUTIONS_DATA_PRUNE=true` with a short `EXECUTIONS_DATA_MAX_AGE` (72 h here). Consider
   `EXECUTIONS_DATA_SAVE_ON_SUCCESS=none` for `sub-send-sms`, relying on `messages`, `ledger` and `events` for
   the audit trail. Otherwise the n8n database outgrows the app database within weeks.
3. **One drain execution doing too much.** The drain claims up to 200 touches per tick and runs `sub-send-sms`
   once per touch. In queue mode that is still one execution per tick doing everything in sequence. The fix is
   to shard: run the drain with a `tenant_id` or client filter per worker (the claim query already takes one),
   or lower the batch size and let overlapping ticks share the work. `SKIP LOCKED` keeps that safe.
4. **Vendor rate limits.** ServiceM8 allows 180 requests a minute and 20,000 a day per add-on per account
   ([ServiceM8 API](https://developer.servicem8.com/reference/listjobs)). The enqueue reads quotes, contacts and
   clients in bulk with cursor paging and a 350 ms gap between pages, which costs a handful of requests per run
   rather than one per contact. GHL and HubSpot have their own per-location and per-app limits. The HTTP nodes
   retry with backoff, and a touch that keeps failing ends as `failed` with an incident after three attempts.
5. **Postgres hot rows.** `outbox_due_idx` is a partial index on rows that are still pending or held, so the
   claim stays cheap however many sent rows pile up. Keep it that way: archive sent outbox rows older than 90
   days to a cold table, and partition `events` and `ledger` by month (the ledger is append-only, so old
   partitions can be detached and archived). Give the console's `LISTEN/NOTIFY` a direct connection, not a
   transaction pooler.
6. **Task runner mode.** The stack uses n8n's internal task runner for Code nodes, which n8n has deprecated in
   favour of external runners. At volume, run external task runners next to each worker so a heavy Code node
   cannot stall the worker's event loop.
7. **Model calls.** Only replies reach a model, at a fraction of a cent each for classification. Even at 10%
   reply rates, model cost stays far below carrier cost. The gateway's daily cap and per-call timeout keep a
   runaway loop from becoming a bill.

## What does not change

The compliance rules do not relax with volume. The opt-out path is a single transaction regardless of load, and
the drain re-checks suppression immediately before every carrier call. The circuit breaker is per campaign: a
campaign that starts annoying people at scale pauses itself before it does real damage to the client's
sending reputation.
