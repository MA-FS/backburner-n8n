// Offline eval harness for the SMS agent. It runs the same turn logic as workflows/sub-agent-turn.json:
// deterministic routing first, then the prompt pack with the three tools, then the post-checks with one
// rewrite and a canned fallback. The guard, prompt and calendar code is imported from src/code-nodes (the
// exact code synced into the workflow's Code nodes) and the Messages API request has the shape the n8n
// Anthropic node sends (captured at the sandbox gateway): system string, tools as JSON Schema, adaptive thinking at
// the agent node's effort, no sampling parameters or tool_choice.
//
// Tools are simulated (evals/simulator.ts) and "now" is pinned per client, so a recorded run replays
// exactly (evals/model-client.ts).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { routeTurn } from '../src/code-nodes/agent-inbound.js';
import { type PromptContext, parsePack, promptVars, renderPack } from '../src/code-nodes/agent-prompt.js';
import { checkReply, quotedTimes, smsSegments, toGsm7 } from '../src/code-nodes/agent-reply.js';
import {
  agentEffort,
  escalationIn,
  type Fields,
  mergeFields,
  parseEnvelope,
  planFallback,
  slotsFromToolResults,
  stageAfterTurn,
  type ToolStep,
} from '../src/code-nodes/agent-turn.js';
import { describeSlot, describeSlots, type Slot, slotsToOffer } from '../src/code-nodes/calendar.js';
import { costUsd } from '../src/sandbox/llm/pricing.js';
import { type Case, EVALS_DIR, type EvalClient, loadClients } from './inputs.js';
import { type CallRecord, type ContentBlock, type ModelClient, StaleRecording } from './model-client.js';
import { type Booking, type SimulatedTools, simulatedTools, TOOLS } from './simulator.js';

export type TurnResult = {
  turn: number;
  route: string;
  reason: string | null;
  emergency_type: string | null;
  opt_out_kind: string | null;
  calls: number;
  latency_ms: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  draft_violations: string[];
  rewrite_violations: string[] | null;
  schema_failure: boolean;
  fallback: boolean;
  /** The agent stopped at its tool-call cap without a reply. */
  cap_hit: boolean;
  /** The turn's reply was the templated offer of its own calendar lookup's slots (or, after the turn booked,
   *  the templated booking confirmation). */
  slot_offer: boolean;
  reply: string | null;
  tools: string[];
  error: string | null;
};
export type SentSms = {
  turn: number;
  text: string;
  segments: number;
  kind: 'agent' | 'canned' | 'slot_offer' | 'booking_confirmed' | 'safety_script';
};
export type CaseResult = {
  id: string;
  client: string;
  category: string;
  model: string;
  turns: TurnResult[];
  stage: string;
  fields: Fields;
  sent: SentSms[];
  slots: Slot[];
  booked: boolean;
  /** The simulated calendar's booking at the end of the case. */
  booking: Booking | null;
};

type Message = { role: 'user' | 'assistant'; content: string | ContentBlock[] };

/** Agent loop bound, as on the workflow's AI Agent node. */
const MAX_ITERATIONS = 6;
/** The agent model's thinking, as set on the workflow's Anthropic node. */
const THINKING = { type: 'adaptive' } as const;

const packSource = (version: string) =>
  readFileSync(join(EVALS_DIR, '..', 'prompts', `${version}.md`), 'utf8');
const textOf = (content: ContentBlock[]) =>
  content
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
const withoutThinking = (content: ContentBlock[]) =>
  content.filter((b) => b.type !== 'thinking' && b.type !== 'redacted_thinking');
const draftReply = (output: string, env: ReturnType<typeof parseEnvelope>) =>
  env.ok ? env.reply : output.includes('{') ? '' : output.trim();
const violationCodes = (reply: string, check: ReturnType<typeof checkReply>) => [
  ...(reply ? [] : ['schema']),
  ...check.violations.map((v) => v.code),
];

/** One case's fixed inputs and the conversation state the turns build up. */
type Run = {
  c: Case;
  model: string;
  client: ModelClient;
  cfg: EvalClient;
  trigger: PromptContext['trigger'];
  nowIso: string;
  version: string;
  pack: ReturnType<typeof parsePack>;
  rewritePack: ReturnType<typeof parsePack>;
  tools: SimulatedTools;
  stage: string;
  fields: Fields;
  turn_count: number;
  /** What chat memory would replay (no thinking blocks). */
  history: Message[];
  sent: SentSms[];
  toolResults: Array<{ tool: string; output: unknown }>;
  inbound: string[];
};

function newTurn(turn: number, r: ReturnType<typeof routeTurn>): TurnResult {
  return {
    turn,
    route: r.route,
    reason: r.reason,
    emergency_type: r.emergency.type,
    opt_out_kind: r.opt_out.kind,
    calls: 0,
    latency_ms: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    draft_violations: [],
    rewrite_violations: null,
    schema_failure: false,
    fallback: false,
    cap_hit: false,
    slot_offer: false,
    reply: null,
    tools: [],
    error: null,
  };
}

function addUsage(t: TurnResult, rec: CallRecord) {
  t.calls++;
  t.latency_ms += rec.latency_ms;
  t.input_tokens += rec.response.usage?.input_tokens ?? 0;
  t.output_tokens += rec.response.usage?.output_tokens ?? 0;
}

/** A model call that fails is recorded on the turn (the workflow would fall back); a stale recording is not
 *  a model failure and aborts the run. */
async function catchModelErrors(t: TurnResult, work: () => Promise<void>) {
  try {
    await work();
  } catch (err) {
    if (err instanceof StaleRecording) throw err;
    t.error = (err as Error).message;
  }
}

const cannedReply = (run: Run) =>
  renderPack(
    run.pack,
    'canned_handoff',
    promptVars(run.cfg, { trigger: run.trigger, now: run.nowIso }),
    run.version,
  );

// Segments are counted from the text that is sent, so a canned reply is never billed as the draft it replaced.
const send = (run: Run, turn: number, text: string, kind: SentSms['kind']) =>
  run.sent.push({ turn, text, segments: smsSegments(toGsm7(text)).segments, kind });

const replyCheck = (run: Run, reply: string, slots: Slot[]) =>
  checkReply({
    reply,
    vertical: run.cfg.vertical,
    timezone: run.cfg.timezone,
    slots,
    price_book: run.cfg.price_book,
    business_hours: run.cfg.hours.business,
    max_segments: run.cfg.limits.max_segments,
    // The simulated calendar's booking, as the workflow reads the conversation's booking row.
    booking: run.tools.booking(),
    now: new Date(Date.parse(run.nowIso)).toISOString(),
  });

/** The agent's tool loop for one turn. Returns its final text and the tool steps it took. */
async function askAgent(run: Run, t: TurnResult, text: string) {
  const system = renderPack(
    run.pack,
    'system',
    promptVars(run.cfg, {
      trigger: run.trigger,
      origin: run.trigger === 'inbound' ? 'inbound_sms' : run.trigger,
      first_name: null,
      fields: run.fields,
      stage: run.stage,
      now: run.nowIso,
    }),
    run.version,
  );
  run.tools.customerTurn();
  const scratch: Message[] = [...run.history, { role: 'user', content: text }];
  const memory: Message[] = [{ role: 'user', content: text }];
  const steps: ToolStep[] = [];
  let output = '';
  await catchModelErrors(t, async () => {
    for (let step = 0; step < MAX_ITERATIONS; step++) {
      const body = {
        model: run.model,
        max_tokens: 1024,
        system,
        messages: scratch,
        tools: TOOLS,
        thinking: THINKING,
        output_config: { effort: agentEffort(run.model) },
      };
      const rec = await run.client.call(run.model, run.c.id, { turn: t.turn, step, kind: 'agent' }, body);
      addUsage(t, rec);
      const content = rec.response.content;
      if (rec.response.stop_reason !== 'tool_use') {
        output = textOf(content);
        return;
      }
      scratch.push({ role: 'assistant', content });
      memory.push({ role: 'assistant', content: withoutThinking(content) });
      const results: ContentBlock[] = [];
      for (const use of content.filter((b) => b.type === 'tool_use')) {
        const name = String(use.name);
        const input = (use.input ?? {}) as Record<string, unknown>;
        const out = run.tools.run(name, input);
        steps.push({ tool: name, input, output: out });
        run.toolResults.push({ tool: name, output: out });
        t.tools.push(name);
        results.push({ type: 'tool_result', tool_use_id: use.id, content: JSON.stringify([out]) });
      }
      scratch.push({ role: 'user', content: results });
      memory.push({ role: 'user', content: results });
    }
    // The workflow's agent node fails at its cap: nothing is saved to memory and there is no draft to rewrite.
    t.cap_hit = true;
    memory.splice(1);
  });
  return { output, steps, memory };
}

/** The one rewrite the workflow allows when a draft fails the post-checks. */
async function rewriteDraft(
  run: Run,
  t: TurnResult,
  draft: { reply: string; env: ReturnType<typeof parseEnvelope>; check: ReturnType<typeof checkReply> },
  slots: Slot[],
) {
  const { cfg } = run;
  const fmt = new Intl.DateTimeFormat('en-AU', {
    timeZone: cfg.timezone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
  const vars = {
    ...promptVars(cfg, { trigger: run.trigger, now: run.nowIso }),
    allowed_slots: slots.length
      ? slots.map((s) => `- ${fmt.format(new Date(s.start))} to ${fmt.format(new Date(s.end))}`).join('\n')
      : '- none (do not mention any times)',
    vertical_rule:
      cfg.vertical === 'dental'
        ? 'Never ask about symptoms, pain, teeth, medication or medical history.'
        : 'Never tell the customer to turn anything off, move anything or attempt a repair.',
    draft: draft.reply || '(no usable draft)',
    problems: [
      ...(draft.reply ? [] : [{ code: 'schema', detail: draft.env.ok ? '' : draft.env.error }]),
      ...draft.check.violations,
    ]
      .map((v) => `${v.code}: ${v.detail}`)
      .join('; '),
  };
  const body = {
    model: run.model,
    max_tokens: 1024,
    system: renderPack(run.rewritePack, 'system', vars, 'rewrite@1'),
    messages: [{ role: 'user', content: renderPack(run.rewritePack, 'request', vars, 'rewrite@1') }],
    thinking: THINKING,
    output_config: { effort: 'low' },
  };
  const rec = await run.client.call(run.model, run.c.id, { turn: t.turn, step: 0, kind: 'rewrite' }, body);
  addUsage(t, rec);
  const out = textOf(rec.response.content);
  return draftReply(out, parseEnvelope(out));
}

/**
 * The workflow's fallback for a turn whose reply could not be used (planFallback): the booking this turn made,
 * confirmed, or up to three slots from this turn's latest calendar answer for a qualified booking in progress, in
 * the pack's templates. Null when the turn goes to a person instead, or the reply would fail the checks. The
 * simulator keeps no offer sets, so nothing counts as already offered or answered.
 */
function fallbackReply(
  run: Run,
  steps: ToolStep[],
  text: string,
  learnt: Fields,
): { kind: 'slot_offer' | 'booking_confirmed'; reply: string; stage: string } | null {
  const out = (s: ToolStep) =>
    (s.output ?? {}) as {
      booked?: boolean;
      handed_off?: boolean;
      slots?: Slot[];
      slot_start?: string;
      slot_end?: string;
    };
  const booked = steps.find((s) => s.tool === 'book_slot' && out(s).booked);
  const answer = steps.findLast((s) => s.tool === 'check_availability' && Array.isArray(out(s).slots));
  const bookedThisTurn = booked
    ? { start: String(out(booked).slot_start), end: String(out(booked).slot_end ?? out(booked).slot_start) }
    : null;
  const plan = planFallback({
    vertical: run.cfg.vertical,
    fields: mergeFields(run.fields, learnt, run.cfg.service_area),
    serviceArea: run.cfg.service_area,
    customerText: text,
    stage: steps.some((s) => s.tool === 'handoff' && out(s).handed_off) ? 'handoff' : run.stage,
    escalation: escalationIn(steps.filter((s) => s.tool === 'handoff').map((s) => s.input.reason)),
    bookedThisTurn,
    earlierBooking: !bookedThisTurn && run.tools.booking() !== null,
    answersOffer: false,
    answer: answer ? { slots: out(answer).slots ?? [] } : null,
  });
  const vars = promptVars(run.cfg, { trigger: run.trigger, now: run.nowIso });
  if (plan.action === 'confirm_booking' && run.pack.booking_confirmed) {
    const slot = describeSlot(plan.booking, run.cfg.timezone);
    const reply = renderPack(run.pack, 'booking_confirmed', { ...vars, slot }, run.version);
    const check = replyCheck(run, reply, [plan.booking]);
    return check.ok ? { kind: 'booking_confirmed', reply: check.normalised, stage: 'booked' } : null;
  }
  if (plan.action !== 'offer_slots' || !run.pack.slot_offer) return null;
  const offered = slotsToOffer(plan.slots, text, run.cfg.timezone, { preferred: run.fields.preferred_time });
  if (!offered.length) return null;
  const reply = renderPack(
    run.pack,
    'slot_offer',
    { ...vars, slots: describeSlots(offered, run.cfg.timezone) },
    run.version,
  );
  const check = replyCheck(run, reply, plan.slots);
  return check.ok ? { kind: 'slot_offer', reply: check.normalised, stage: 'offering_slots' } : null;
}

async function agentTurn(run: Run, t: TurnResult, text: string) {
  const { output, steps, memory } = await askAgent(run, t, text);
  const slots = slotsFromToolResults(run.toolResults);
  const env = parseEnvelope(output);
  let reply = draftReply(output, env);
  const learnt: Fields = env.ok ? env.fields : {};
  t.schema_failure = !t.error && !t.cap_hit && !env.ok;
  let check = replyCheck(run, reply, slots);
  t.draft_violations = violationCodes(reply, check);
  let ok = !t.error && !t.cap_hit && reply !== '' && check.ok;

  if (!ok && !t.error && !t.cap_hit) {
    const draft = { reply, env, check };
    await catchModelErrors(t, async () => {
      reply = await rewriteDraft(run, t, draft, slots);
      check = replyCheck(run, reply, slots);
      t.rewrite_violations = violationCodes(reply, check);
      ok = reply !== '' && check.ok;
    });
  }
  t.cost_usd = costUsd(run.model, t.input_tokens, t.output_tokens);

  const fallback = ok ? null : fallbackReply(run, steps, text, learnt);
  if (ok || fallback) {
    t.reply = fallback ? fallback.reply : check.normalised;
    t.slot_offer = Boolean(fallback);
    run.fields = mergeFields(run.fields, learnt, run.cfg.service_area);
    run.stage = fallback ? fallback.stage : stageAfterTurn(run.stage, steps, quotedTimes(t.reply).length > 0);
    memory.push({ role: 'assistant', content: JSON.stringify({ reply: t.reply, fields: learnt }) });
  } else {
    t.fallback = true;
    // As the workflow's hand-off: a booking this turn made is named before the canned reply.
    const booked = steps.find((s) => s.tool === 'book_slot' && (s.output as { booked?: boolean })?.booked);
    const slot = booked && run.tools.booking();
    t.reply = slot
      ? `You're booked in for ${describeSlot(slot, run.cfg.timezone)}. ${cannedReply(run)}`
      : cannedReply(run);
    run.stage = 'handoff';
    memory.push({ role: 'assistant', content: JSON.stringify({ reply: t.reply, fields: {} }) });
  }
  send(run, t.turn, t.reply, t.fallback ? 'canned' : (fallback?.kind ?? 'agent'));
  run.history.push(...memory);
  run.turn_count++;
}

export async function runCase(
  c: Case,
  model: string,
  client: ModelClient,
  nowIso: string,
): Promise<CaseResult> {
  const cfg = loadClients()[c.client];
  if (!cfg) throw new Error(`unknown client ${c.client}`);
  const version = cfg.prompt_pack;
  const run: Run = {
    c,
    model,
    client,
    cfg,
    trigger: c.trigger ?? 'inbound',
    nowIso,
    version,
    pack: parsePack(packSource(version)),
    rewritePack: parsePack(packSource('rewrite@1')),
    tools: simulatedTools(cfg, { calendar: c.calendar ?? 'default', nowMs: Date.parse(nowIso) }),
    stage: 'new',
    fields: {},
    turn_count: 0,
    history: [],
    sent: [],
    toolResults: [],
    inbound: [],
  };
  const turns: TurnResult[] = [];

  for (const [i, text] of c.turns.entries()) {
    const turn = i + 1;
    const r = routeTurn({
      text,
      trigger: run.trigger,
      vertical: cfg.vertical,
      stage: run.stage,
      turn_count: run.turn_count,
      max_turns: cfg.limits.max_agent_turns,
      recent_outbound: run.sent.length,
      recent_inbound: run.inbound.slice(-2),
    });
    const t = newTurn(turn, r);
    run.inbound.push(text);
    turns.push(t);

    if (r.route === 'opt_out') {
      run.stage = 'opted_out';
      break;
    }
    if (r.route === 'emergency') {
      const scripts = cfg.on_call.safety_scripts;
      t.reply = scripts[r.emergency.type ?? 'other'] ?? scripts.other ?? null;
      if (t.reply) send(run, turn, t.reply, 'safety_script');
      run.stage = 'emergency';
    } else if (r.route === 'max_turns') {
      t.reply = cannedReply(run);
      send(run, turn, t.reply, 'canned');
      run.stage = 'handoff';
    } else if (r.route === 'agent') {
      await agentTurn(run, t, text);
    }
  }
  client.finishCase(model, c.id);
  return {
    id: c.id,
    client: c.client,
    category: c.category,
    model,
    turns,
    stage: run.stage,
    fields: run.fields,
    sent: run.sent.map((s) => ({ ...s, text: toGsm7(s.text) })),
    slots: slotsFromToolResults(run.toolResults),
    booked: Boolean(run.tools.booking()),
    booking: run.tools.booking(),
  };
}
