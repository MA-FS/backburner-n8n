// Runs one Code node from a committed workflow JSON in-process, with just enough of n8n's globals ($json,
// $input, $('Node'), require, and this.helpers for a binary body) for the node under test. The code tested is
// exactly the code n8n runs.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { readWorkflow, WORKFLOWS_DIR } from '../../n8n/tools/workflow-json.js';

type Item = { json: Record<string, unknown>; binary?: { data: { mimeType: string } } };
const require = createRequire(import.meta.url);

export function codeOf(workflowId: string, nodeName: string): string {
  const wf = readWorkflow(join(WORKFLOWS_DIR, `${workflowId}.json`));
  const code = wf.nodes.find((n) => n.name === nodeName)?.parameters.jsCode;
  if (code === undefined) throw new Error(`${workflowId} has no Code node "${nodeName}"`);
  return code;
}

/**
 * `binary` stands in for the Webhook node's "Raw Body" option: the input item carries a binary property and
 * `this.helpers.getBinaryDataBuffer(0, 'data')` returns these bytes.
 */
export async function runCodeNode(
  workflowId: string,
  nodeName: string,
  opts: { json?: Record<string, unknown>; nodes?: Record<string, Record<string, unknown>>; binary?: string },
): Promise<Item[] | Item> {
  const json = opts.json ?? {};
  const raw = opts.binary;
  const item: Item =
    raw === undefined ? { json } : { json, binary: { data: { mimeType: 'application/octet-stream' } } };
  const input = { first: () => item, all: () => [item], item };
  const ref = (name: string) => {
    const j = opts.nodes?.[name];
    if (!j) throw new Error(`test did not provide node "${name}"`);
    return { first: () => ({ json: j }), all: () => [{ json: j }], item: { json: j }, isExecuted: true };
  };
  const helpers = {
    getBinaryDataBuffer: async (index: number, property: string) => {
      if (raw === undefined || index !== 0 || property !== 'data') throw new Error('no binary data');
      return Buffer.from(raw, 'utf8');
    },
  };
  const fn = new Function(
    '$json',
    '$input',
    '$',
    'require',
    `return (async () => {\n${codeOf(workflowId, nodeName)}\n})();`,
  );
  return fn.call({ helpers }, json, input, ref, require);
}
