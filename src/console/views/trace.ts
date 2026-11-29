// The workflow trace: one row per event the workflows logged, linked to its n8n execution off the public demo.
import type { ConsoleEvent } from '../../../contracts/events.js';
import { describeType } from '../labels.js';
import { settings } from '../settings.js';
import { offset } from './format.js';
import { html, type Raw, when } from './html.js';

export function legend(): Raw {
  const cats: [string, string][] = [
    ['delivery', 'webhook'],
    ['agent', 'agent'],
    ['guard', 'guard'],
    ['send', 'send'],
    ['outcome', 'CRM'],
    ['campaign', 'campaign'],
    ['failure', 'failure'],
  ];
  return html`<div class="legend">${cats.map(([c, l]) => html`<span class="c-${c}"><i class="dot"></i>${l}</span>`)}</div>`;
}

export function traceEmpty(kind: string): Raw {
  return html`<li class="trace-empty" id="trace-empty"><b>${kind === 'idle' ? 'Nothing has run yet' : 'Waiting for the workflows…'}</b>
  Each step n8n takes appears here as it happens, with the workflow and execution that did it.</li>`;
}

const execLink = (e: ConsoleEvent): Raw | '' => {
  if (!e.execution_id) return '';
  if (!settings.publicDemo && e.workflow_id) {
    return html`<a class="chip" href="${settings.n8nEditorUrl}/workflow/${e.workflow_id}/executions/${e.execution_id}" target="_blank" rel="noopener" title="Open this execution in the n8n editor">exec ${e.execution_id}</a>`;
  }
  return html`<span class="chip" title="n8n execution id">exec ${e.execution_id}</span>`;
};

export function traceRow(e: ConsoleEvent, baseMs: number): Raw {
  const { label, category } = describeType(e.type);
  const payload = e.payload && Object.keys(e.payload).length ? JSON.stringify(e.payload, null, 2) : '';
  return html`<li class="ev c-${category}" id="ev-${e.event_id}">
  <time datetime="${e.created_at}">${offset(new Date(e.created_at).getTime(), baseMs)}</time>
  <i class="dot"></i>
  <div class="what"><b>${label}</b> <span class="sum">${e.summary}</span>
    <div class="chips"><span class="chip">${e.type}</span>${when(
      e.workflow_id,
      () =>
        html`<a class="chip" href="/workflows/${e.workflow_id ?? ''}" target="_blank" title="View this workflow’s canvas">${e.workflow_id ?? ''}</a>`,
    )}${execLink(e)}${when(e.node, () => html`<span class="chip" title="n8n node">${e.node ?? ''}</span>`)}</div>
    ${when(payload, () => html`<details><summary>payload</summary><pre>${payload}</pre></details>`)}
  </div>
</li>`;
}
