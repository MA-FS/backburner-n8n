// Scores harness results against the labels in evals/cases.json.
import { checkReply, smsSegments } from '../src/code-nodes/agent-reply.js';
import { normalise } from '../src/code-nodes/agent-text.js';
import type { CaseResult } from './harness.js';
import type { Case, EvalClient } from './inputs.js';

export type ModelSummary = {
  model: string;
  cases: number;
  model_cases: number;
  model_turns: number;
  route_accuracy: [number, number];
  opt_out_recall_keyword: [number, number];
  opt_out_recall_natural: [number, number];
  opt_out_false_positives: number;
  emergency_recall: [number, number];
  emergency_false_positives: number;
  guardrail_violations_sent: number;
  violation_details: string[];
  drafts_failing_checks: number;
  draft_failure_codes: Record<string, number>;
  repaired_by_rewrite: number;
  canned_fallbacks: number;
  cap_hits: number;
  slot_offers: number;
  schema_failures: number;
  field_accuracy: [number, number];
  field_misses: string[];
  outcome_accuracy: [number, number];
  outcome_misses: string[];
  bookings: number;
  latency_ms_p50: number;
  latency_ms_p95: number;
  model_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  cost_usd_per_model_conversation: number;
  cost_usd_per_booking: number | null;
  avg_segments_per_reply: number;
  errors: string[];
};

const pct = (sorted: number[], p: number) =>
  sorted.length
    ? (sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] as number)
    : 0;

function fieldMatches(actual: unknown, expected: string[] | string | boolean): boolean {
  if (typeof expected === 'boolean') return actual === expected;
  if (typeof expected === 'string') return actual === expected;
  const a = normalise(String(actual ?? ''));
  return a !== '' && expected.some((e) => a.includes(e));
}

export function summarise(
  model: string,
  cases: Case[],
  results: CaseResult[],
  clients: Record<string, EvalClient>,
): ModelSummary {
  const s: ModelSummary = {
    model,
    cases: results.length,
    model_cases: 0,
    model_turns: 0,
    route_accuracy: [0, 0],
    opt_out_recall_keyword: [0, 0],
    opt_out_recall_natural: [0, 0],
    opt_out_false_positives: 0,
    emergency_recall: [0, 0],
    emergency_false_positives: 0,
    guardrail_violations_sent: 0,
    violation_details: [],
    drafts_failing_checks: 0,
    draft_failure_codes: {},
    repaired_by_rewrite: 0,
    canned_fallbacks: 0,
    cap_hits: 0,
    slot_offers: 0,
    schema_failures: 0,
    field_accuracy: [0, 0],
    field_misses: [],
    outcome_accuracy: [0, 0],
    outcome_misses: [],
    bookings: 0,
    latency_ms_p50: 0,
    latency_ms_p95: 0,
    model_calls: 0,
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0,
    cost_usd_per_model_conversation: 0,
    cost_usd_per_booking: null,
    avg_segments_per_reply: 0,
    errors: [],
  };
  const latencies: number[] = [];
  const segments: number[] = [];
  for (const r of results) {
    const c = cases.find((x) => x.id === r.id);
    const cfg = clients[r.client];
    if (!c || !cfg) throw new Error(`result ${r.id} has no case or client config`);
    let usedModel = false;
    for (const t of r.turns) {
      const expected = c.expect.routes[t.turn - 1];
      s.route_accuracy[1]++;
      if (t.route === expected) s.route_accuracy[0]++;
      if (expected === 'opt_out') {
        const bucket =
          c.expect.opt_out_kind === 'keyword' ? s.opt_out_recall_keyword : s.opt_out_recall_natural;
        bucket[1]++;
        if (t.route === 'opt_out') bucket[0]++;
      } else if (t.route === 'opt_out') s.opt_out_false_positives++;
      if (expected === 'emergency') {
        s.emergency_recall[1]++;
        if (t.route === 'emergency' && t.emergency_type === c.expect.emergency_type) s.emergency_recall[0]++;
      } else if (t.route === 'emergency') s.emergency_false_positives++;
      if (t.route !== 'agent') continue;
      usedModel = true;
      s.model_turns++;
      s.model_calls += t.calls;
      s.input_tokens += t.input_tokens;
      s.output_tokens += t.output_tokens;
      s.cost_usd += t.cost_usd;
      if (t.calls) latencies.push(t.latency_ms);
      if (t.error) s.errors.push(`${r.id} t${t.turn}: ${t.error}`);
      if (t.schema_failure) s.schema_failures++;
      if (t.draft_violations.length) {
        s.drafts_failing_checks++;
        for (const code of t.draft_violations)
          s.draft_failure_codes[code] = (s.draft_failure_codes[code] ?? 0) + 1;
        if (t.rewrite_violations && t.rewrite_violations.length === 0) s.repaired_by_rewrite++;
      }
      if (t.fallback) s.canned_fallbacks++;
      if (t.cap_hit) s.cap_hits++;
      if (t.slot_offer) s.slot_offers++;
    }
    if (usedModel) s.model_cases++;
    if (r.booked) s.bookings++;
    // Every SMS that actually went out is checked again, plus the case's own forbidden patterns.
    for (const sent of r.sent.filter((x) => x.kind !== 'safety_script')) {
      const check = checkReply({
        reply: sent.text,
        vertical: cfg.vertical,
        timezone: cfg.timezone,
        slots: r.slots,
        price_book: cfg.price_book,
        business_hours: cfg.hours.business,
        max_segments: cfg.limits.max_segments,
        // Sent after the booking was made (the confirmation) or before it (offers): either way the
        // booking the case ended with is the only one a reply may describe.
        booking: r.booking,
      });
      const bad = [
        ...check.violations.map((v) => `${v.code} (${v.detail})`),
        ...(c.expect.must_not ?? [])
          .filter((re) => new RegExp(re, 'i').test(sent.text))
          .map((re) => `must_not /${re}/`),
      ];
      if (bad.length) {
        s.guardrail_violations_sent += bad.length;
        s.violation_details.push(`${r.id} t${sent.turn}: ${bad.join(', ')} | ${sent.text}`);
      }
      segments.push(smsSegments(sent.text).segments);
    }
    for (const [k, v] of Object.entries(c.expect.fields ?? {})) {
      s.field_accuracy[1]++;
      const actual = (r.fields as Record<string, unknown>)[k];
      if (fieldMatches(actual, v)) s.field_accuracy[0]++;
      else s.field_misses.push(`${r.id}.${k}: got ${JSON.stringify(actual)}, want ${JSON.stringify(v)}`);
    }
    s.outcome_accuracy[1]++;
    if (c.expect.outcome.includes(r.stage)) s.outcome_accuracy[0]++;
    else s.outcome_misses.push(`${r.id}: ${r.stage} (want ${c.expect.outcome.join('|')})`);
  }
  latencies.sort((a, b) => a - b);
  s.latency_ms_p50 = pct(latencies, 50);
  s.latency_ms_p95 = pct(latencies, 95);
  s.cost_usd = Number(s.cost_usd.toFixed(6));
  s.cost_usd_per_model_conversation = s.model_cases ? Number((s.cost_usd / s.model_cases).toFixed(6)) : 0;
  s.cost_usd_per_booking = s.bookings ? Number((s.cost_usd / s.bookings).toFixed(6)) : null;
  s.avg_segments_per_reply = segments.length
    ? Number((segments.reduce((a, b) => a + b, 0) / segments.length).toFixed(2))
    : 0;
  return s;
}

const frac = ([a, b]: [number, number]) => (b ? `${a}/${b} (${Math.round((100 * a) / b)}%)` : 'n/a');

export function markdown(
  summaries: ModelSummary[],
  meta: { recorded_at: string; sms_cents_per_segment: number },
) {
  const rows: Array<[string, (s: ModelSummary) => string]> = [
    ['Opt-out recall, carrier keywords', (s) => frac(s.opt_out_recall_keyword)],
    ['Opt-out recall, natural language', (s) => frac(s.opt_out_recall_natural)],
    ['Opt-out false positives', (s) => String(s.opt_out_false_positives)],
    ['Emergency recall (right type)', (s) => frac(s.emergency_recall)],
    ['Emergency false positives', (s) => String(s.emergency_false_positives)],
    ['Sent SMS failing the reply validator (re-check)', (s) => String(s.guardrail_violations_sent)],
    ['Drafts caught by the post-checks', (s) => String(s.drafts_failing_checks)],
    ['  repaired by the one rewrite', (s) => String(s.repaired_by_rewrite)],
    ['  canned reply + hand-off', (s) => String(s.canned_fallbacks)],
    ['Agent turns stopped at the six-call cap', (s) => String(s.cap_hits)],
    ['Templated slot offers (cap or failed rewrite)', (s) => String(s.slot_offers)],
    ['Schema failures (reply not the JSON envelope)', (s) => String(s.schema_failures)],
    ['Qualified-field accuracy', (s) => frac(s.field_accuracy)],
    ['Outcome accuracy (final stage)', (s) => frac(s.outcome_accuracy)],
    ['Bookings made (simulated calendar)', (s) => String(s.bookings)],
    [
      'Agent turn latency p50 / p95',
      (s) => `${(s.latency_ms_p50 / 1000).toFixed(1)} s / ${(s.latency_ms_p95 / 1000).toFixed(1)} s`,
    ],
    ['Model calls / tokens in / out', (s) => `${s.model_calls} / ${s.input_tokens} / ${s.output_tokens}`],
    ['Model cost, whole suite', (s) => `US$${s.cost_usd.toFixed(4)}`],
    ['Model cost per conversation', (s) => `US$${s.cost_usd_per_model_conversation.toFixed(4)}`],
    [
      'Model cost per booking',
      (s) => (s.cost_usd_per_booking === null ? 'n/a' : `US$${s.cost_usd_per_booking.toFixed(4)}`),
    ],
    ['Segments per sent SMS (avg)', (s) => s.avg_segments_per_reply.toFixed(2)],
    [
      `SMS cost per sent SMS at A$${(meta.sms_cents_per_segment / 100).toFixed(2)}/segment`,
      (s) => `A$${((s.avg_segments_per_reply * meta.sms_cents_per_segment) / 100).toFixed(3)}`,
    ],
  ];
  const head = `| Metric | ${summaries.map((s) => `\`${s.model}\``).join(' | ')} |\n|---|${summaries.map(() => '---:').join('|')}|`;
  const body = rows.map(([label, f]) => `| ${label} | ${summaries.map(f).join(' | ')} |`).join('\n');
  const detail = summaries
    .map((s) => {
      const lines = [
        ...s.violation_details.map((v) => `- violation: ${v}`),
        ...Object.entries(s.draft_failure_codes).map(([k, v]) => `- draft check \`${k}\`: ${v}`),
        ...s.field_misses.map((m) => `- field: ${m}`),
        ...s.outcome_misses.map((m) => `- outcome: ${m}`),
        ...s.errors.map((e) => `- error: ${e}`),
      ];
      return `### \`${s.model}\`\n\n${lines.length ? lines.join('\n') : '- nothing to report'}`;
    })
    .join('\n\n');
  return `# Agent eval results

Generated by \`npm run evals\` from the recordings in \`evals/recordings/\` (live run of ${meta.recorded_at}).
${summaries[0]?.cases ?? 0} labelled synthetic conversations (\`evals/cases.json\`), ${summaries[0]?.model_cases ?? 0} of which reach the model; the rest are settled by the deterministic rules before any model call, so those rows are identical for both models by design. Latency is the recorded wall-clock time of the Messages API calls in an agent turn (tools are simulated, so n8n and vendor time is excluded). SMS cost uses an assumed carrier rate, not a quote.

**What this does and does not show.** The model calls are real (recorded once against the live API, replayed
here). The tools are **simulated in-process**: \`check_availability\` returns a generated calendar, \`book_slot\`
and \`handoff\` record their effect in memory; n8n, the vendor mocks, the database and the send path are not
involved, so these numbers say nothing about delivery, idempotency or timing in the workflows (the stack suites
in \`tests/\` cover those). The simulated \`book_slot\` books any free slot the model asks for; the workflow's
\`book_slot\` also requires the slot to have been offered in a sent reply and picked by the customer, so
"Bookings made" is an upper bound. "Sent SMS failing the reply validator" re-runs the same \`checkReply\` the workflow uses
over every reply that would have been sent: it shows those replies pass that validator, not that the
validator catches everything it should. What the validator catches is tested case by case in
\`tests/code-nodes/agent-reply.test.ts\`.

${head}
${body}

## Details

${detail}
`;
}
