// @ts-check
// Publishes workflows in manifest order (sub-workflows first, then the workflows that call them, then
// triggers). Before publishing anything it checks that:
//   * every imported workflow appears in the manifest, so nothing is silently left unpublished;
//   * every sub-workflow a workflow calls (Execute Workflow, agent tool) and its error workflow are
//     published earlier in the order, so a caller is never live before its callee (publish-order.mjs).
// Manifest ids with no imported file are reported as missing from the import and skipped, so a partial import
// still publishes in order.
// A publish that fails is retried once (the CLI occasionally loses a race with a starting n8n).
//   node publish.mjs <manifest.json> <directory of imported workflow files>
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { manifestOrder, publishOrderViolations } from './publish-order.mjs';

const [manifestFile, dir] = process.argv.slice(2);
if (!manifestFile || !dir) {
  console.error('usage: node publish.mjs <manifest.json> <workflow dir>');
  process.exit(2);
}
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
/** @type {Map<string, import('./publish-order.mjs').WorkflowRefs>} */
const imported = new Map();
for (const f of readdirSync(dir).filter((f) => f.endsWith('.json'))) {
  const wf = JSON.parse(readFileSync(join(dir, f), 'utf8'));
  imported.set(wf.id, wf);
}
const order = manifestOrder(manifest);
const unknown = order.filter((id) => !imported.has(id));
const unlisted = [...imported.keys()].filter((id) => !order.includes(id));
if (unknown.length)
  console.error(`[publish] manifest workflows missing from the import, not published: ${unknown.join(', ')}`);
if (unlisted.length) {
  console.error(`[publish] in workflows/ but not in manifest.json: ${unlisted.join(', ')}`);
  process.exit(1);
}

const misordered = publishOrderViolations([...imported.values()], order);
if (misordered.length) {
  const list = misordered.map((v) => `${v.caller} calls ${v.callee}`).join('; ');
  console.error(`[publish] manifest.json publishes a caller before its callee: ${list}`);
  process.exit(1);
}

/** @param {string} id */
function publish(id) {
  execFileSync('n8n', ['publish:workflow', `--id=${id}`], { stdio: ['ignore', 'ignore', 'inherit'] });
}

for (const tier of manifest.publishOrder) {
  for (const id of tier.workflows) {
    if (!imported.has(id)) continue;
    try {
      publish(id);
    } catch {
      console.log(`[publish] ${id} failed, retrying once`);
      publish(id);
    }
    console.log(`[publish] ${tier.tier}: ${id}`);
  }
}
