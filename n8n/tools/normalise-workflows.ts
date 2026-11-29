// Normalises every file in workflows/ in place (see workflow-json.ts). `--check` exits 1 instead of writing.
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import {
  normaliseWorkflow,
  readWorkflow,
  stringifyWorkflow,
  workflowFiles,
  writeWorkflow,
} from './workflow-json.js';

const check = process.argv.includes('--check');
const stale: string[] = [];
for (const file of workflowFiles()) {
  const wf = readWorkflow(file);
  if (check) {
    if (readFileSync(file, 'utf8') !== stringifyWorkflow(normaliseWorkflow(wf))) stale.push(basename(file));
  } else if (writeWorkflow(file, wf)) {
    console.log(`normalised ${basename(file)}`);
  }
}
if (stale.length) {
  console.error(`not normalised (run npm run workflows:normalise): ${stale.join(', ')}`);
  process.exit(1);
}
