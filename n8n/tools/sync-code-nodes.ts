// Writes the src/code-nodes library into every Code node that declares a `// <library ...>` block, then
// normalises the workflow file. `--check` changes nothing and exits 1 if any file is out of date (CI).
//   npm run code-nodes:sync            # after editing src/code-nodes/*.ts
//   npm run code-nodes:sync -- --check
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { syncJsCode } from './code-library.js';
import {
  normaliseWorkflow,
  readWorkflow,
  stringifyWorkflow,
  workflowFiles,
  writeWorkflow,
} from './workflow-json.js';

const check = process.argv.includes('--check');
const stale: string[] = [];
let synced = 0;

for (const file of workflowFiles()) {
  const wf = readWorkflow(file);
  for (const node of wf.nodes) {
    if (node.type !== 'n8n-nodes-base.code' || typeof node.parameters.jsCode !== 'string') continue;
    let next: string | null;
    try {
      next = syncJsCode(node.parameters.jsCode);
    } catch (err) {
      throw new Error(`${basename(file)} / ${node.name}: ${(err as Error).message}`);
    }
    if (next === null) continue;
    synced += 1;
    node.parameters.jsCode = next;
  }
  const text = stringifyWorkflow(normaliseWorkflow(wf));
  if (check) {
    if (readFileSync(file, 'utf8') !== text) stale.push(basename(file));
  } else if (writeWorkflow(file, wf)) {
    console.log(`updated ${basename(file)}`);
  }
}

if (check && stale.length) {
  console.error(`out of date (run npm run code-nodes:sync): ${stale.join(', ')}`);
  process.exit(1);
}
console.log(`${synced} Code node(s) carry the shared library${check ? ', all in sync' : ''}`);
