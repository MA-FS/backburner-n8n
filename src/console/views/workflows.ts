// Read-only workflow canvases. The committed workflow JSON is rendered in the browser by n8n's own
// <n8n-demo> web component; no n8n instance is exposed. Descriptions come from workflows/workflows.md.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKFLOW_IDS } from '../../../contracts/workflows.js';
import { settings } from '../settings.js';
import { html } from './html.js';
import { icons } from './icons.js';
import { layout } from './page.js';

type WorkflowInfo = { id: string; trigger: string; paths: string; purpose: string };

const GROUPS: [string, (id: string) => boolean][] = [
  ['Inbound', (id) => id.startsWith('in-')],
  ['Campaigns', (id) => id.startsWith('campaign-')],
  ['Sync', (id) => id.startsWith('sync-')],
  ['Agent', (id) => id === 'sub-agent-turn' || id.startsWith('tool-')],
  ['Shared building blocks', (id) => id.startsWith('sub-')],
  ['Operations', (id) => id.startsWith('ops-')],
];

let manifest: Map<string, WorkflowInfo> | undefined;

const clean = (s: string) => s.replaceAll('`', '').replaceAll('**', '').trim();

function workflowManifest(): Map<string, WorkflowInfo> {
  if (manifest) return manifest;
  const map = new Map<string, WorkflowInfo>();
  const file = join(settings.workflowsDir, 'workflows.md');
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  for (const line of text.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    const id = clean(cells[1] ?? '');
    if (!(WORKFLOW_IDS as readonly string[]).includes(id) || map.has(id)) continue;
    map.set(id, {
      id,
      trigger: clean(cells[2] ?? ''),
      paths: clean(cells[3] ?? ''),
      purpose: clean(cells[4] ?? ''),
    });
  }
  manifest = map;
  return map;
}

/** Only ids from the contract, and only files that exist, are ever served. */
export function workflowJson(id: string): string | undefined {
  if (!(WORKFLOW_IDS as readonly string[]).includes(id)) return undefined;
  const file = join(settings.workflowsDir, `${id}.json`);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

function availableWorkflows(): string[] {
  return (WORKFLOW_IDS as readonly string[]).filter((id) =>
    existsSync(join(settings.workflowsDir, `${id}.json`)),
  );
}

export function workflowsPage(selected: string): string {
  const ids = availableWorkflows();
  const info = workflowManifest();
  const current = ids.includes(selected)
    ? selected
    : (ids.find((i) => i === 'sub-agent-turn') ?? ids[0] ?? '');
  const json = workflowJson(current) ?? '{}';
  let nodeCount = 0;
  try {
    nodeCount = (JSON.parse(json).nodes ?? []).filter(
      (n: { type: string }) => n.type !== 'n8n-nodes-base.stickyNote',
    ).length;
  } catch {
    nodeCount = 0;
  }
  const meta = info.get(current);
  const grouped = new Set<string>();
  const nav = GROUPS.map(([title, test]) => {
    const members = ids.filter((id) => !grouped.has(id) && test(id));
    for (const m of members) grouped.add(m);
    if (members.length === 0) return '';
    return html`<h4>${title}</h4>${members.map(
      (id) =>
        html`<a href="/workflows/${id}" class="${id === current ? 'on' : ''}"><code>${id}</code><span>${info.get(id)?.purpose ?? ''}</span></a>`,
    )}`;
  });
  return layout(
    `Backburner · ${current}`,
    html`<div class="wf-layout">
  <nav class="card wf-nav" aria-label="Workflows">${nav}</nav>
  <main class="wf-main">
    <span class="eyebrow">${meta?.trigger ?? 'Workflow'}${meta?.paths ? ` · ${meta.paths}` : ''}</span>
    <h1>${current}</h1>
    <p>${meta?.purpose ?? ''} ${nodeCount ? `(${nodeCount} nodes)` : ''}</p>
    <div class="wf-actions">
      <a class="btn" href="/workflows/${current}.json" download>Download JSON</a>
      <a class="btn" href="${settings.repoUrl}/blob/main/workflows/${current}.json" rel="noopener">${icons.github} View on GitHub</a>
      <a class="btn primary" href="/">Back to the demo</a>
    </div>
    <div class="wf-canvas">
      <n8n-demo workflow="${json}" frame="false" clicktointeract="true" collapseformobile="false" hidecanvaserrors="true"></n8n-demo>
    </div>
    <p style="margin-top:10px;font-size:12.5px;color:var(--ink-3)">Read-only preview of the committed workflow file, drawn by n8n’s preview component.
    Import the JSON into any n8n 2.x instance to run it.</p>
  </main>
</div>`,
    { canvas: true },
  );
}
