// Workflow JSON hygiene. Files in workflows/ are what n8n exports, minus everything that changes on every
// save or identifies an instance: version ids, instance id, pinned test data, static data, timestamps,
// sharing and activation state. Keys are sorted (node order is n8n's own, which is stable), so a diff shows
// only real edits.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const WORKFLOWS_DIR = join(import.meta.dirname, '../../workflows');

/**
 * Each node type defines its own parameters, so the bag stays open. The ones tooling reads are typed here:
 * Code nodes' source, sub-workflow references, HTTP request headers, webhook paths and Postgres queries.
 */
export type NodeParameters = {
  jsCode?: string;
  workflowId?: { mode?: string; value?: string };
  headerParameters?: { parameters?: Array<{ name?: string; value?: string }> };
  path?: string;
  query?: string;
  [key: string]: unknown;
};

export type WorkflowNode = {
  id: string;
  name: string;
  type: string;
  typeVersion: number;
  position: [number, number];
  parameters: NodeParameters;
  credentials?: Record<string, { id: string; name?: string }>;
  [key: string]: unknown;
};
export type Connection = { node: string; type: string; index: number };
export type Workflow = {
  id: string;
  name: string;
  nodes: WorkflowNode[];
  connections: Record<string, Record<string, (Connection[] | null)[]>>;
  settings: Record<string, unknown>;
  /** Names once normalised; an n8n export has { id, name } objects. */
  tags?: Array<string | { name: string }>;
  [key: string]: unknown;
};

/** Top-level keys kept in the committed JSON. Everything else n8n adds on export is dropped. */
const KEEP = new Set([
  'id',
  'name',
  'description',
  'nodes',
  'connections',
  'settings',
  'meta',
  'tags',
  'active',
]);

/** The same value with every object's keys in sorted order. */
function sortKeys<T>(value: T): T {
  if (Array.isArray(value)) return value.map(sortKeys) as T;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, sortKeys(obj[k])]),
    ) as T;
  }
  return value;
}

/** The committed form of a workflow: kept keys only, no activation state, tag names, every key sorted. */
export function normaliseWorkflow(input: Record<string, unknown>): Workflow {
  const source = asWorkflow(input, `workflow ${String(input.id ?? '')}`);
  const wf: Workflow = { ...source };
  for (const key of Object.keys(wf)) if (!KEEP.has(key)) delete wf[key];
  wf.active = false; // bootstrap publishes; the file never carries activation state
  wf.meta = { templateCredsSetupCompleted: true };
  wf.tags = (source.tags ?? []).map((t) => (typeof t === 'string' ? t : t.name)).sort();
  if (wf.description == null) delete wf.description;
  return sortKeys(wf);
}

export function stringifyWorkflow(wf: Workflow): string {
  return `${JSON.stringify(sortKeys(wf), null, 2)}\n`;
}

export function workflowFiles(dir = WORKFLOWS_DIR): string[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => join(dir, f));
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Checks the fields the tooling relies on; `where` (a file, usually) names the workflow in the error. */
function asWorkflow(value: unknown, where: string): Workflow {
  const fail = (what: string): never => {
    throw new Error(`${where}: ${what}`);
  };
  if (!isObject(value)) return fail('not a JSON object');
  const { id, name, nodes, connections, settings, tags } = value;
  if (typeof id !== 'string' || typeof name !== 'string') return fail('id and name must be strings');
  if (!Array.isArray(nodes)) return fail('nodes must be an array');
  nodes.forEach((n: unknown, i) => {
    if (!isObject(n) || typeof n.name !== 'string' || typeof n.type !== 'string' || !isObject(n.parameters))
      fail(`node ${i} needs a name, a type and a parameters object`);
  });
  if (!isObject(connections)) return fail('connections must be an object');
  if (!isObject(settings)) return fail('settings must be an object');
  const tagOk = (t: unknown) => typeof t === 'string' || (isObject(t) && typeof t.name === 'string');
  if (tags !== undefined && !(Array.isArray(tags) && tags.every(tagOk)))
    return fail('tags must be names or { name } objects');
  return value as Workflow;
}

/** Parses a committed or exported workflow file. */
export function readWorkflow(file: string): Workflow {
  return asWorkflow(JSON.parse(readFileSync(file, 'utf8')), file);
}

export function readWorkflows(dir = WORKFLOWS_DIR): Workflow[] {
  return workflowFiles(dir).map(readWorkflow);
}

/** Writes the file only if its normalised text changed. Returns true when it did. */
export function writeWorkflow(file: string, wf: Workflow): boolean {
  const next = stringifyWorkflow(normaliseWorkflow(wf));
  let current = '';
  try {
    current = readFileSync(file, 'utf8');
  } catch {}
  if (current === next) return false;
  writeFileSync(file, next);
  return true;
}
