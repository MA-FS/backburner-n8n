// Agent eval CLI.
//   npm run evals                                   replay both models from evals/recordings (no key needed)
//   npm run evals -- --check                        replay and compare with the committed reports; writes nothing
//   ANTHROPIC_API_KEY=... npm run evals -- --live    re-record (both models, capped by --max-usd, default 2)
// Options: --models a,b   --only <case id prefix>   --max-usd <n>
// A full run writes evals/results/summary.json, evals/results/cases.json and evals/RESULTS.md. Replaying
// unchanged recordings reproduces all three byte for byte.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { type CaseResult, runCase } from './harness.js';
import { EVALS_DIR, loadCases, loadClients } from './inputs.js';
import { liveClient, RECORDINGS_DIR, replayClient } from './model-client.js';
import { type ModelSummary, markdown, summarise } from './score.js';

const SMS_CENTS_PER_SEGMENT = 5; // assumption for the report, not a carrier quote
const DEFAULT_MODELS = ['claude-haiku-5-5', 'claude-sonnet-5-5'];

/** Date of the newest recording: the reports describe the live run the recordings came from. */
function latestRecording(models: string[]): string {
  let latest = '';
  for (const m of models) {
    const dir = join(RECORDINGS_DIR, m);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const at = JSON.parse(readFileSync(join(dir, f), 'utf8')).recorded_at as string;
      if (at > latest) latest = at;
    }
  }
  return latest.slice(0, 10) || 'not recorded';
}

/** The committed report files, keyed by path relative to evals/. */
export function renderReports(
  models: string[],
  summaries: ModelSummary[],
  results: Record<string, CaseResult[]>,
): Record<string, string> {
  return {
    'results/summary.json': `${JSON.stringify(summaries, null, 2)}\n`,
    'results/cases.json': `${JSON.stringify(results, null, 2)}\n`,
    'RESULTS.md': markdown(summaries, {
      recorded_at: latestRecording(models),
      sms_cents_per_segment: SMS_CENTS_PER_SEGMENT,
    }),
  };
}

/** Paths whose committed content differs from `reports`. */
function staleReports(reports: Record<string, string>): string[] {
  return Object.entries(reports)
    .filter(([path, text]) => {
      const file = join(EVALS_DIR, path);
      return !existsSync(file) || readFileSync(file, 'utf8') !== text;
    })
    .map(([path]) => path);
}

export async function runEvals(opts: { live?: boolean; models?: string[]; only?: string; maxUsd?: number }) {
  const { now, cases } = loadCases();
  const clients = loadClients();
  const models = opts.models ?? DEFAULT_MODELS;
  const selected = cases.filter((c) => !opts.only || c.id.startsWith(opts.only));
  const key = process.env.ANTHROPIC_API_KEY ?? '';
  if (opts.live && !key) throw new Error('--live needs ANTHROPIC_API_KEY');
  const client = opts.live ? liveClient(key, opts.maxUsd ?? 2) : replayClient();
  const results: Record<string, CaseResult[]> = {};
  for (const model of models) {
    const forModel: CaseResult[] = [];
    results[model] = forModel;
    for (const c of selected) {
      const nowIso = now[c.client];
      if (!nowIso) throw new Error(`no pinned "now" for client ${c.client}`);
      forModel.push(await runCase(c, model, client, nowIso));
      if (opts.live) process.stderr.write(`  ${model} ${c.id} (spent US$${client.spentUsd().toFixed(4)})\n`);
    }
  }
  const summaries = models.map((m) => summarise(m, selected, results[m] ?? [], clients));
  return { models, summaries, results, spent: client.spentUsd() };
}

function printSummary(s: ModelSummary) {
  console.log(
    `${s.model}: opt-out ${s.opt_out_recall_keyword.join('/')} kw, ${s.opt_out_recall_natural.join('/')} nl; emergency ${s.emergency_recall.join('/')}; ` +
      `violations ${s.guardrail_violations_sent}; drafts caught ${s.drafts_failing_checks}; schema ${s.schema_failures}; ` +
      `fields ${s.field_accuracy.join('/')}; outcomes ${s.outcome_accuracy.join('/')}; p95 ${s.latency_ms_p95} ms; US$${s.cost_usd.toFixed(4)}`,
  );
}

if (process.argv[1]?.endsWith('run.ts')) {
  const { values } = parseArgs({
    options: {
      live: { type: 'boolean', default: false },
      check: { type: 'boolean', default: false },
      models: { type: 'string' },
      only: { type: 'string' },
      'max-usd': { type: 'string' },
    },
  });
  if (values.check && (values.live || values.models || values.only))
    throw new Error('--check replays the full suite for the default models; it takes no other options');
  const { models, summaries, results, spent } = await runEvals({
    live: values.live,
    models: values.models?.split(','),
    only: values.only,
    maxUsd: values['max-usd'] ? Number(values['max-usd']) : undefined,
  });
  for (const s of summaries) printSummary(s);
  if (values.live) console.log(`live spend this run: US$${spent.toFixed(4)}`);

  // A filtered run does not describe the suite, so it never touches the reports.
  if (!values.only) {
    const reports = renderReports(models, summaries, results);
    if (values.check) {
      const stale = staleReports(reports);
      if (stale.length) {
        console.error(`out of date with the recordings: ${stale.map((p) => `evals/${p}`).join(', ')}`);
        process.exit(1);
      }
      console.log('reports match the recordings');
    } else {
      for (const [path, text] of Object.entries(reports)) {
        mkdirSync(dirname(join(EVALS_DIR, path)), { recursive: true });
        writeFileSync(join(EVALS_DIR, path), text);
      }
    }
  }
}
