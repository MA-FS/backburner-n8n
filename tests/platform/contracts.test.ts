// Keeps the contracts, the workflow JSON, the bootstrap manifest and the scenario fixtures in step. The
// committed catalogue is complete: every contract id has exactly one file, every file is in the contract and the
// manifest, and nothing is skipped because it is missing.
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACMA_FICTITIOUS_MOBILES } from '../../contracts/common.js';
import { ScenarioFile } from '../../contracts/scenarios.js';
import { CREDENTIALS, SUB_WORKFLOWS, WEBHOOK_PATHS, WORKFLOW_IDS } from '../../contracts/workflows.js';
import { readWorkflow, type Workflow, workflowFiles } from '../../n8n/tools/workflow-json.js';

const root = join(import.meta.dirname, '../..');
const files = workflowFiles().map((file) => ({ stem: basename(file, '.json'), wf: readWorkflow(file) }));
const workflows = files.map((f) => f.wf);
const byId = new Map(workflows.map((wf) => [wf.id, wf]));
const manifest = JSON.parse(readFileSync(join(root, 'n8n/bootstrap/manifest.json'), 'utf8')) as {
  publishOrder: { tier: string; workflows: string[] }[];
};
const manifestIds = manifest.publishOrder.flatMap((t) => t.workflows);
const sorted = (ids: Iterable<string>) => [...ids].sort();
const duplicates = (ids: readonly string[]) => ids.filter((id, i) => ids.indexOf(id) !== i);

function nodesOfType(wf: Workflow, type: string) {
  return wf.nodes.filter((n) => n.type === type);
}

/** Input names declared on a sub-workflow's Execute Workflow Trigger. */
function declaredInputs(wf: Workflow): string[] {
  const [trigger] = nodesOfType(wf, 'n8n-nodes-base.executeWorkflowTrigger');
  const values = (trigger?.parameters.workflowInputs as { values?: { name: string }[] } | undefined)?.values;
  return (values ?? []).map((v) => v.name);
}

describe('the workflow catalogue is complete', () => {
  it('the contract lists each workflow id once', () => {
    expect(duplicates(WORKFLOW_IDS)).toEqual([]);
  });

  it('every workflow file is named after its id and name', () => {
    for (const { stem, wf } of files) {
      expect(wf.id, stem).toBe(stem);
      expect(wf.name, stem).toBe(stem);
    }
  });

  it('workflows/ holds exactly the contract ids, one file each', () => {
    expect(duplicates(workflows.map((wf) => wf.id))).toEqual([]);
    expect(sorted(byId.keys())).toEqual(sorted(WORKFLOW_IDS));
  });

  it('the publish manifest lists every workflow id exactly once', () => {
    expect(duplicates(manifestIds)).toEqual([]);
    expect(sorted(manifestIds)).toEqual(sorted(WORKFLOW_IDS));
  });
});

describe('workflow JSON matches the contracts', () => {
  it('sub-workflows declare exactly the contract inputs', () => {
    for (const [id, io] of Object.entries(SUB_WORKFLOWS)) {
      const wf = byId.get(id);
      expect(wf, `workflows/${id}.json`).toBeDefined();
      if (wf) expect(sorted(declaredInputs(wf)), id).toEqual(sorted(Object.keys(io.input.shape)));
    }
  });

  it('webhook paths are unique and each workflow serves exactly its contract paths', () => {
    const owner = new Map<string, string>();
    for (const wf of workflows) {
      const paths = nodesOfType(wf, 'n8n-nodes-base.webhook').map((n) => String(n.parameters.path));
      for (const path of paths) {
        expect(owner.get(path), `duplicate webhook path ${path}`).toBeUndefined();
        owner.set(path, wf.id);
      }
      const contract: readonly string[] = WEBHOOK_PATHS[wf.id as keyof typeof WEBHOOK_PATHS] ?? [];
      expect(sorted(paths), wf.id).toEqual(sorted(contract));
    }
  });

  it('every workflow except the error handler routes errors to ops-error-handler', () => {
    for (const wf of workflows.filter((w) => w.id !== 'ops-error-handler')) {
      expect(wf.settings.errorWorkflow, wf.id).toBe('ops-error-handler');
    }
  });

  it('credentials are referenced by fixed id only', () => {
    const known = new Set(Object.values(CREDENTIALS).map((c) => c.id));
    const stubs = JSON.parse(readFileSync(join(root, 'n8n/bootstrap/credentials.json'), 'utf8')) as {
      id: string;
    }[];
    expect(sorted(stubs.map((s) => s.id))).toEqual(sorted(known));
    for (const wf of workflows) {
      for (const n of wf.nodes) {
        for (const cred of Object.values(n.credentials ?? {}))
          expect(known, `${wf.id}/${n.name}`).toContain(cred.id);
      }
    }
  });
});

describe('scenario fixtures', () => {
  const file = ScenarioFile.parse(JSON.parse(readFileSync(join(root, 'fixtures/scenarios.json'), 'utf8')));

  it('has scenarios 1-8 in order, each naming real workflow ids', () => {
    expect(file.scenarios.map((s) => s.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const s of file.scenarios) for (const w of s.workflows) expect(WORKFLOW_IDS).toContain(w);
  });

  it('uses only ACMA fictitious mobile numbers, each allocated once', () => {
    const numbers = Object.values(file.phone_allocation);
    for (const n of numbers) expect(ACMA_FICTITIOUS_MOBILES).toContain(n);
    expect(new Set(numbers).size).toBe(numbers.length);
    const everyPhone = JSON.stringify(file).match(/\+614\d{8}/g) ?? [];
    for (const n of everyPhone) expect(ACMA_FICTITIOUS_MOBILES).toContain(n);
  });
});
