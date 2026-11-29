// Workflow lint rules. Each rule takes every workflow (some rules are cross-workflow, like unique webhook
// paths) and returns problems as "<workflow id>/<node>: message".
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { manifestOrder, publishOrderViolations } from '../../../n8n/bootstrap/publish-order.mjs';
import { syncJsCode } from '../../../n8n/tools/code-library.js';
import { normaliseWorkflow, stringifyWorkflow, type Workflow } from '../../../n8n/tools/workflow-json.js';

export type Rule = { id: string; description: string; check: (workflows: Workflow[]) => string[] };

const MANIFEST = join(import.meta.dirname, '../../../n8n/bootstrap/manifest.json');
const STICKY = 'n8n-nodes-base.stickyNote';
const HTTP = 'n8n-nodes-base.httpRequest';

/** Display names n8n gives new nodes. A canvas full of these tells the reader nothing. */
const DEFAULT_NAMES = [
  'HTTP Request',
  'Code',
  'Code in JavaScript',
  'Edit Fields',
  'Set',
  'If',
  'Switch',
  'Merge',
  'Postgres',
  'Execute a SQL query',
  'Webhook',
  'Wait',
  'Execute Workflow',
  'Call n8n Workflow Tool',
  'Respond to Webhook',
  'No Operation, do nothing',
  'Filter',
  'Loop Over Items',
  'Function',
  'Send Email',
  'Sticky Note',
  'AI Agent',
  'Schedule Trigger',
  'Error Trigger',
  'Execute Workflow Trigger',
  'Stop and Error',
];
const DEFAULT_NAME = new RegExp(
  `^(${DEFAULT_NAMES.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\d*$`,
);

/** Carrier messaging endpoints. Only sub-send-sms may call them. */
const MESSAGING_URL = /conversations\/messages|\/Messages\.json|api\.twilio\.com/i;
const MESSAGING_NODE_TYPES = new Set(['n8n-nodes-base.twilio', 'n8n-nodes-base.highLevel']);

/** Values that look like real secrets rather than credential references. */
const SECRET_VALUE =
  /sk-ant-[a-z0-9-]{10,}|pat-[a-z0-9]{2,}-[0-9a-f-]{20,}|\bBearer\s+[A-Za-z0-9._-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|xox[baprs]-[A-Za-z0-9-]{10,}/;
const AUTH_HEADER = /^(authorization|x-api-key|api-key|x-auth-token)$/i;

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value);
  else if (Array.isArray(value)) for (const v of value) strings(v, out);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) strings(v, out);
  return out;
}

function headerNames(node: Workflow['nodes'][number]): string[] {
  const params = node.parameters.headerParameters?.parameters ?? [];
  return params.map((p) => String(p.name ?? ''));
}

type Box = [left: number, top: number, right: number, bottom: number];

/** A node's canvas rectangle: a note's own size, n8n's 100 x 100 for any other node. */
function box(n: Workflow['nodes'][number]): Box {
  const [x, y] = n.position;
  const width = n.type === STICKY ? Number(n.parameters.width ?? 0) : 100;
  const height = n.type === STICKY ? Number(n.parameters.height ?? 0) : 100;
  return [x, y, x + width, y + height];
}
const overlaps = ([al, at, ar, ab]: Box, [bl, bt, br, bb]: Box) => al < br && bl < ar && at < bb && bt < ab;
const within = ([al, at, ar, ab]: Box, [bl, bt, br, bb]: Box) => al >= bl && ar <= br && at >= bt && ab <= bb;

/** Main (data flow) connections. AI sub-node links (model, memory, tools) attach from below and are skipped. */
function edges(wf: Workflow): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const [from, kinds] of Object.entries(wf.connections ?? {})) {
    for (const conns of kinds.main ?? []) for (const c of conns ?? []) out.push({ from, to: c.node });
  }
  return out;
}

function reachable(wf: Workflow, start: string, target: string): boolean {
  const next = new Map<string, string[]>();
  for (const e of edges(wf)) next.set(e.from, [...(next.get(e.from) ?? []), e.to]);
  const seen = new Set<string>();
  const stack = [start];
  for (let n = stack.pop(); n !== undefined; n = stack.pop()) {
    if (n === target) return true;
    if (seen.has(n)) continue;
    seen.add(n);
    stack.push(...(next.get(n) ?? []));
  }
  return false;
}

export const RULES: Rule[] = [
  {
    id: 'unique-webhook-paths',
    description: 'every production webhook path (per HTTP method) is unique across workflows',
    check(workflows) {
      const seen = new Map<string, string>();
      const problems: string[] = [];
      for (const wf of workflows) {
        for (const n of wf.nodes.filter((n) => n.type === 'n8n-nodes-base.webhook')) {
          const key = `${n.parameters.httpMethod ?? 'GET'} ${n.parameters.path}`;
          const other = seen.get(key);
          if (other) problems.push(`${wf.id}/${n.name}: webhook ${key} already used by ${other}`);
          seen.set(key, `${wf.id}/${n.name}`);
        }
      }
      return problems;
    },
  },
  {
    id: 'error-workflow',
    description: 'every workflow except the error handler sends failures to ops-error-handler',
    check: (workflows) =>
      workflows
        .filter((wf) => wf.id !== 'ops-error-handler' && wf.settings?.errorWorkflow !== 'ops-error-handler')
        .map((wf) => `${wf.id}: settings.errorWorkflow is not ops-error-handler`),
  },
  {
    id: 'named-nodes',
    description: 'no node keeps a default name like "HTTP Request3" or "Code"',
    check: (workflows) =>
      workflows.flatMap((wf) =>
        wf.nodes
          .filter((n) => DEFAULT_NAME.test(n.name))
          .map((n) => `${wf.id}/${n.name}: rename to say what it does`),
      ),
  },
  {
    id: 'single-carrier-path',
    description: 'only sub-send-sms calls a messaging endpoint (GHL Conversations, Twilio Messages)',
    check: (workflows) =>
      workflows
        .filter((wf) => wf.id !== 'sub-send-sms')
        .flatMap((wf) =>
          wf.nodes
            .filter(
              (n) =>
                MESSAGING_NODE_TYPES.has(n.type) ||
                (n.type === HTTP && MESSAGING_URL.test(String(n.parameters.url ?? ''))),
            )
            .map((n) => `${wf.id}/${n.name}: sends messages directly; call sub-send-sms instead`),
        ),
  },
  {
    id: 'no-inline-secrets',
    description: 'no secrets in parameters; HTTP auth goes through a credential, never a literal header',
    check: (workflows) =>
      workflows.flatMap((wf) =>
        wf.nodes.flatMap((n) => {
          const problems: string[] = [];
          if (strings(n.parameters).some((s) => SECRET_VALUE.test(s)))
            problems.push(`${wf.id}/${n.name}: secret-looking value`);
          if (n.type === HTTP && headerNames(n).some((h) => AUTH_HEADER.test(h))) {
            problems.push(`${wf.id}/${n.name}: auth header set inline; use a credential`);
          }
          return problems;
        }),
      ),
  },
  {
    id: 'tenant-header',
    description: 'every vendor API call passes the tenant header through (x-backburner-tenant)',
    check: (workflows) =>
      workflows.flatMap((wf) =>
        wf.nodes
          .filter((n) => n.type === HTTP && String(n.parameters.url ?? '').includes('vendor_base_urls'))
          .filter((n) => !headerNames(n).some((h) => h.toLowerCase() === 'x-backburner-tenant'))
          .map((n) => `${wf.id}/${n.name}: missing x-backburner-tenant header`),
      ),
  },
  {
    id: 'sub-workflow-by-id',
    description: 'Execute Workflow nodes reference their target by fixed id',
    check: (workflows) => {
      const ids = new Set(workflows.map((w) => w.id));
      return workflows.flatMap((wf) =>
        wf.nodes
          .filter(
            (n) =>
              n.type === 'n8n-nodes-base.executeWorkflow' ||
              n.type === '@n8n/n8n-nodes-langchain.toolWorkflow',
          )
          .flatMap((n) => {
            const ref = n.parameters.workflowId;
            if (ref?.mode !== 'id') return [`${wf.id}/${n.name}: reference the sub-workflow by id`];
            const target = String(ref.value);
            if (!target.startsWith('=') && !ids.has(target))
              return [`${wf.id}/${n.name}: unknown workflow ${target}`];
            return [];
          }),
      );
    },
  },
  {
    id: 'no-quoted-empty-inputs',
    description: "sub-workflow inputs are never the literal text '' (n8n sends the two quote characters)",
    check: (workflows) =>
      workflows.flatMap((wf) =>
        wf.nodes.flatMap((n) => {
          const value = (n.parameters.workflowInputs as { value?: Record<string, unknown> } | undefined)
            ?.value;
          return Object.entries(value ?? {})
            .filter(([, v]) => v === "''" || v === '""')
            .map(
              ([k]) =>
                `${wf.id}/${n.name}: input ${k} is the text ${String(value?.[k])}, not an empty string`,
            );
        }),
      ),
  },
  {
    id: 'sticky-notes',
    description: 'every workflow with more than three nodes explains its stages in sticky notes',
    check: (workflows) =>
      workflows
        .filter(
          (wf) =>
            wf.nodes.filter((n) => n.type !== STICKY).length > 3 && !wf.nodes.some((n) => n.type === STICKY),
        )
        .map((wf) => `${wf.id}: add a sticky note per stage`),
  },
  {
    id: 'sticky-layout',
    description: 'sticky notes do not overlap, and each node sits wholly inside or outside every note',
    check: (workflows) =>
      workflows.flatMap((wf) => {
        const notes = wf.nodes.filter((n) => n.type === STICKY);
        const problems: string[] = [];
        for (const [i, a] of notes.entries())
          for (const b of notes.slice(i + 1))
            if (overlaps(box(a), box(b)))
              problems.push(`${wf.id}: notes '${a.name}' and '${b.name}' overlap`);
        for (const n of wf.nodes.filter((x) => x.type !== STICKY))
          for (const note of notes)
            if (overlaps(box(n), box(note)) && !within(box(n), box(note)))
              problems.push(`${wf.id}/${n.name}: straddles the edge of '${note.name}'`);
        return problems;
      }),
  },
  {
    id: 'left-to-right',
    description: 'connections flow left to right; only loops (retries) may point back',
    check: (workflows) =>
      workflows.flatMap((wf) => {
        const pos = new Map(wf.nodes.map((n) => [n.name, n.position]));
        return edges(wf)
          .filter(
            (e) => (pos.get(e.to)?.[0] ?? 0) <= (pos.get(e.from)?.[0] ?? 0) && !reachable(wf, e.to, e.from),
          )
          .map((e) => `${wf.id}/${e.from}: connects backwards to '${e.to}'`);
      }),
  },
  {
    id: 'no-overlap',
    description: 'no two nodes sit on the same spot',
    check: (workflows) =>
      workflows.flatMap((wf) => {
        const seen = new Map<string, string>();
        const problems: string[] = [];
        for (const n of wf.nodes.filter((n) => n.type !== STICKY)) {
          const key = n.position.join(',');
          if (seen.has(key)) problems.push(`${wf.id}/${n.name}: overlaps '${seen.get(key)}'`);
          seen.set(key, n.name);
        }
        return problems;
      }),
  },
  {
    id: 'normalised',
    description: 'files are normalised: no pinned data, static data, version or instance ids',
    check: (workflows) =>
      workflows.flatMap((wf) => {
        const problems: string[] = [];
        for (const key of [
          'pinData',
          'staticData',
          'versionId',
          'activeVersionId',
          'shared',
          'createdAt',
          'updatedAt',
        ]) {
          if (key in wf) problems.push(`${wf.id}: drop ${key} (run npm run workflows:normalise)`);
        }
        if ((wf.meta as Record<string, unknown> | undefined)?.instanceId)
          problems.push(`${wf.id}: drop meta.instanceId`);
        if (wf.active !== false)
          problems.push(`${wf.id}: active must be false in the file (bootstrap publishes)`);
        if (stringifyWorkflow(normaliseWorkflow(wf)) !== stringifyWorkflow(wf)) {
          problems.push(`${wf.id}: keys not sorted (run npm run workflows:normalise)`);
        }
        return problems;
      }),
  },
  {
    id: 'dispatch-timings',
    description:
      'every opt-out waits longer than any dispatch deadline, and every carrier or lookup call times out before it',
    check(workflows) {
      const problems: string[] = [];
      const deadlines: Array<{ where: string; s: number }> = [];
      const waits: Array<{ where: string; ms: number }> = [];
      for (const wf of workflows) {
        for (const n of wf.nodes) {
          const q = String(n.parameters.query ?? '');
          if (/\bbegin_dispatch\(/.test(q)) {
            // The seventh argument, after the outbox lease: begin_dispatch(..., NULLIF($6, '')::uuid, <s>, ...)
            const m = q.match(/begin_dispatch\([\s\S]*?NULLIF\(\$6, ''\)::uuid,\s*(\d+)/);
            if (!m) problems.push(`${wf.id}/${n.name}: begin_dispatch without an explicit deadline`);
            else deadlines.push({ where: `${wf.id}/${n.name}`, s: Number(m[1]) });
          }
          for (const m of q.matchAll(/await_contact_dispatches\([^)]*?,\s*(\d+)\)/g))
            waits.push({ where: `${wf.id}/${n.name}`, ms: Number(m[1]) });
          if (/await_contact_dispatches\(/.test(q) && !/await_contact_dispatches\([^)]*?,\s*\d+\)/.test(q))
            problems.push(`${wf.id}/${n.name}: await_contact_dispatches without an explicit wait`);
        }
      }
      const longest = Math.max(0, ...deadlines.map((d) => d.s));
      for (const w of waits)
        if (w.ms <= longest * 1000)
          problems.push(`${w.where}: waits ${w.ms} ms but a dispatch deadline is ${longest} s`);
      for (const wf of workflows.filter((w) => w.id === 'sub-send-sms')) {
        for (const n of wf.nodes.filter((x) => x.type === HTTP)) {
          const timeout = Number(
            (n.parameters.options as { timeout?: number } | undefined)?.timeout ?? 300_000,
          );
          if (timeout >= longest * 1000)
            problems.push(
              `${wf.id}/${n.name}: times out after ${timeout} ms, not before the ${longest} s deadline`,
            );
        }
      }
      if (deadlines.length === 0) problems.push('no begin_dispatch call found');
      return problems;
    },
  },
  {
    id: 'code-library-in-sync',
    description: 'Code nodes carrying the shared library match src/code-nodes',
    check: (workflows) =>
      workflows.flatMap((wf) =>
        wf.nodes
          .filter((n) => {
            const code = n.type === 'n8n-nodes-base.code' ? n.parameters.jsCode : undefined;
            if (code === undefined) return false;
            const synced = syncJsCode(code);
            return synced !== null && synced !== code;
          })
          .map((n) => `${wf.id}/${n.name}: library block is stale (run npm run code-nodes:sync)`),
      ),
  },
  {
    id: 'publish-order',
    description: 'the bootstrap manifest publishes every callee (and the error workflow) before its callers',
    check: (workflows) =>
      publishOrderViolations(workflows, manifestOrder(JSON.parse(readFileSync(MANIFEST, 'utf8')))).map(
        (v) => `${v.caller}: published before ${v.callee}, which it calls (n8n/bootstrap/manifest.json)`,
      ),
  },
];

export function lint(workflows: Workflow[]): Record<string, string[]> {
  return Object.fromEntries(RULES.map((r) => [r.id, r.check(workflows)]));
}
