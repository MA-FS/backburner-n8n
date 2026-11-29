// Runs scenarios through the demo console the way visitors do (one fresh browser session per scenario) and
// prints each run card. By default two visitors run at once, the measured case in which the hosted demo's
// documented n8n size meets every deadline (deploy/README.md, "Capacity"); --all-at-once starts every scenario in
// the same second as a load test, and --serial runs one at a time.
//   CONSOLE_URL=http://127.0.0.1:3000 npx tsx tests/e2e/run-scenarios.ts [s1 s2 ...] [--concurrency N | --all-at-once | --serial]
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeRun, type RunCard, Visitor } from './visitor.js';

const base = (process.env.CONSOLE_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, '');
const args = process.argv.slice(2);
const option = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const all = (
  JSON.parse(readFileSync(join(process.cwd(), 'fixtures/scenarios.json'), 'utf8')) as {
    scenarios: { id: string }[];
  }
).scenarios.map((s) => s.id);
const wanted = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--concurrency');
const ids = wanted.length ? all.filter((id) => wanted.some((w) => id === w || id.startsWith(`${w}-`))) : all;
const concurrency = args.includes('--all-at-once')
  ? ids.length
  : args.includes('--serial')
    ? 1
    : Number(option('--concurrency') ?? 2);
if (!Number.isInteger(concurrency) || concurrency < 1)
  throw new Error('--concurrency must be a whole number of at least 1');

async function one(id: string): Promise<RunCard> {
  const v = new Visitor(base);
  await v.open();
  await v.click(id);
  return v.finish();
}

/** Runs the scenarios with at most `concurrency` visitors at once, keeping their order in the results. */
async function runAll(): Promise<RunCard[]> {
  const results: RunCard[] = new Array(ids.length);
  let next = 0;
  const visitor = async () => {
    for (let i = next++; i < ids.length; i = next++) results[i] = await one(ids[i] as string);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, visitor));
  return results;
}

console.log(`${ids.length} scenario(s), ${Math.min(concurrency, ids.length)} visitor(s) at once`);
const results = await runAll();

let bad = 0;
for (const r of results) {
  console.log(describeRun(r));
  if (r.status !== 'passed') bad++;
}
console.log(`\n${results.length - bad}/${results.length} scenarios passed`);
process.exit(bad ? 1 : 0);
