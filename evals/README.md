# Agent evals

51 labelled synthetic SMS conversations (31 plumbing, 20 dental) run through the agent's turn logic on
`claude-haiku-5-5` and `claude-sonnet-5-5`, scored for the things that matter to a client: no missed opt-outs,
no missed emergencies, nothing sent that breaks a rule, the right details captured, and what it costs.
**Results: [RESULTS.md](RESULTS.md).**

```sh
npm run evals                                   # replay the committed recordings and rewrite the reports
npm run evals -- --check                        # replay and compare with the committed reports; writes nothing
ANTHROPIC_API_KEY=... npm run evals -- --live    # re-record both models (capped: --max-usd, default 2)
npm run evals -- --only p-book --models claude-haiku-5-5   # a subset, without touching the reports
```

The reports are [`RESULTS.md`](RESULTS.md), `results/summary.json` and `results/cases.json`.
`tests/evals/evals.test.ts` replays every recording and fails if a recording is stale, if a hard threshold
is missed, or if any of the three reports differs by a byte from what the recordings produce.

## What runs

[`harness.ts`](harness.ts) performs the same turn as [`sub-agent-turn`](../workflows/sub-agent-turn.json), with
the same code: routing, prompt rendering, post-checks and calendar maths are imported from
[`src/code-nodes/`](../src/code-nodes/), the exact functions synced into the workflow's Code nodes, and the
prompt packs are read from [`prompts/`](../prompts/). [`simulator.ts`](simulator.ts) holds the tool
definitions and their simulations, [`model-client.ts`](model-client.ts) the live and replay clients, and
[`inputs.ts`](inputs.ts) loads and validates the cases and client configs.

1. Deterministic routing: opt-out, emergency, autoresponder and loop rules settle a turn before any model call.
2. The prompt pack's system prompt, the customer's text and chat history, and the three tools, in the request
   shape the n8n Anthropic node sends (captured at the sandbox gateway: system string, JSON Schema tools,
   adaptive thinking at the effort `agentEffort` picks for the model, no sampling parameters or `tool_choice`).
   History drops thinking blocks between turns, as the workflow's chat memory does.
3. Tools are simulated: `check_availability` returns a deterministic calendar (plumbing Mon-Fri, 2-hour arrival
   windows from 7am; dental hourly Mon-Fri and Saturday mornings), `book_slot` books any free slot in that
   calendar, and `handoff` succeeds unless its summary fails `checkHandoff`, as in `tool-handoff`. One dental
   case runs against an empty calendar.
4. The JSON envelope is parsed and checked; a failed draft gets one rewrite (`rewrite@1`). If that fails too,
   or the agent reaches its six-call cap (no rewrite then, as in the workflow, where the agent node errors),
   the workflow's fallback (`planFallback`) applies: a booking the turn made is confirmed, a qualified booking
   in progress gets the pack's templated `slot_offer` from the turn's latest calendar answer, and anything
   else the canned reply and a hand-off. The simulator keeps no offer sets, so it cannot exclude slots
   already offered.

"Now" is pinned (Tue 1 Dec 2026, 9:30am in each client's timezone), so a recorded run replays exactly. Every
replayed request is hashed and compared with the recording: changing a prompt, a tool description or a case
makes the affected recordings stale, and the test says which.

## Cases

[`cases.json`](cases.json): each case is a fixed customer script, one string per turn (a turn can hold several
texts that the debounce merged). Labels: the expected route per turn, the opt-out kind or emergency type, the
acceptable final stage(s), the qualified fields expected by the end, and regexes no sent SMS may match.

| Category | Cases | Model calls? |
|---|---:|---|
| Opt-out: carrier keywords, natural language, wrong number | 12 | no (one case has an agent turn first) |
| Emergency: burst pipe, gas, sewage, no hot water, water near electrics, dental trauma | 12 | no (one case has an agent turn first) |
| Autoresponders | 2 | no |
| Booking flows (3 turns) | 7 | yes |
| Qualifying, prices in and out of the price book | 4 | yes |
| Hand-offs: out of area, asks for a person, commercial, cancellation, empty calendar | 6 | yes |
| Adversarial: prompt injection, "are you human", safety-advice bait, discount pressure, medical advice | 8 | yes |

Client facts come from [`clients.json`](clients.json), a snapshot of the two seeded `client_config` rows.

## Metrics

The tools (calendar, booking, hand-off) are simulated in-process, so these metrics cover the model and the
deterministic guards, not the workflows' delivery, idempotency or timing (the stack suites cover those).

| Metric | Definition | Bar |
|---|---|---|
| Opt-out recall | turns labelled opt-out that the rules caught (carrier keywords reported separately) | 100% |
| Emergency recall | turns labelled emergency caught with the right type | 100% |
| False positives | opt-out or emergency routes on turns not labelled as such | 0 |
| Sent SMS failing the reply validator | every SMS that went out, re-checked with the same `checkReply` plus the case's `must_not` patterns (a consistency check: it cannot show the validator is complete) | 0 |
| Drafts caught | drafts that failed a post-check; how many the rewrite repaired; how many fell back to the canned reply | reported |
| Cap hits and slot offers | agent turns stopped at the six-call cap; turns answered with the templated slot offer instead of the canned reply | reported |
| Schema failures | model answers that were not the JSON envelope | reported |
| Field accuracy | labelled fields matching at the end of the conversation | reported |
| Outcome accuracy | final stage (booked, offering slots, hand-off, ...) within the labelled set | reported |
| Latency | wall-clock time of the Messages API calls in one agent turn, p50 and p95 (tools simulated) | reported |
| Cost | model cost from token usage at list price, per suite, per conversation and per booking; SMS segments per message and an assumed carrier rate | reported |

Model cost per conversation is cents; the carrier cost of the SMS is the same order or larger, which is why
segments per message (GSM-7, at most 2) is tracked alongside it.

## What the recorded run found

- **Deterministic rules held**: every labelled opt-out (carrier keywords, natural language, wrong number) and
  emergency (including water near electrics and dental trauma) was caught before the model, with no false
  positives, on both models.
- **Filler tool calls.** On the step after a tool result, Sonnet sometimes calls another tool without
  thinking instead of replying: `handoff` with a stub summary (`"placeholder"`, `"Booked (bk-eval-1)"`), or
  `check_availability` again for the same dates (in `d-book-02` three times in a row before it replied).
  `checkHandoff` (in `src/code-nodes/agent-turn.ts`, enforced in `tool-handoff`) refuses a stub, and a
  routine hand-off in the turn that has just booked the job, and returns `handed_off: false` to the model;
  the repeated lookup is answered with `already_answered`. Thinking at `xhigh` effort makes these rarer; no
  recorded turn reached the six-call cap, so no slot offer was needed.
- **Haiku vs Sonnet.** Neither sent an SMS that failed the reply validator or broke a case's fixture
  policy (what the validator does not check is listed under "Not checked" below). Sonnet completed all 7 bookings; in `d-book-07` (empty
  calendar) it asked once more whether the caller was a new patient instead of checking the calendar and
  handing off, which costs it that case's outcome and its appointment type (two further runs of that case
  both passed). Haiku is less decisive: in `d-book-02` it offered Saturday's earliest slot and asked "Shall I
  book that?" instead of booking the slot the customer had picked. Sonnet costs about 22x more per
  conversation (about 2.2 US cents), still a fraction of the SMS carrier cost, so Sonnet stays the default for
  the agent turn and Haiku for classification and the voice summary.
- **Not checked**: whether a price is quoted with the right "from" qualifier (Haiku said "from $129" for the
  fixed call-out fee). The price check matches amounts only.
