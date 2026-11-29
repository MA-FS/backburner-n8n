// The run card: a scenario run's steps and the observations it checks off, as they happen.
import type { Run } from '../scenarios/runner.js';
import { offset } from './format.js';
import { html, type Raw, when } from './html.js';

const STATUS_TEXT = {
  running: 'Running',
  passed: 'All checks passed',
  failed: 'Some checks failed',
  partial: 'Partly checked',
  stopped: 'Stopped',
} as const;
const markFor = (s: string) =>
  s === 'passed' || s === 'sent'
    ? '✓'
    : s === 'failed' || s === 'skipped'
      ? '✕'
      : s === 'unavailable'
        ? '–'
        : '';

/** A failed run whose checks all passed failed on a step the stack refused or that was never sent. */
const statusText = (run: Run) =>
  run.status === 'failed' && !run.error && !run.checks.some((c) => c.status === 'failed')
    ? 'A step was not sent'
    : STATUS_TEXT[run.status];

export function runCard(run: Run | undefined): Raw | '' {
  if (!run) return '';
  const settled = run.checks.filter((c) => c.status !== 'pending').length;
  const pct = run.checks.length ? Math.round((settled / run.checks.length) * 100) : 0;
  const s = run.scenario;
  return html`<article class="card card-pad">
  <div class="run-head">
    <div style="flex:1;min-width:0">
      <span class="eyebrow">Scenario ${s.number}</span>
      <h2>${s.title}</h2>
      <p>${s.summary}</p>
    </div>
    <span class="pill ${run.status}">${statusText(run)}</span>
  </div>
  <div class="progress" aria-hidden="true"><span style="width:${pct}%"></span></div>
  ${when(run.error, () => html`<p class="run-error">Could not run: ${run.error ?? ''}</p>`)}
  <div class="run-cols">
    <div><h4>What we send</h4><ol class="steps">
      ${run.steps.map(
        (st) => html`<li><span class="mark ${st.status}">${markFor(st.status)}</span>
        <span>${st.label}${when(st.error || st.note, () => html`<span class="sub">${st.error ?? st.note ?? ''}</span>`)}</span>
        <span class="when">${offset(run.startedAt + st.at_ms, run.startedAt)}</span></li>`,
      )}
    </ol></div>
    <div><h4>What must happen</h4><ul class="checks">
      ${run.checks.map(
        (c) => html`<li><span class="mark ${c.status}">${markFor(c.status)}</span>
        <span>${c.label}<span class="sub">${c.note ? `${c.note} · ` : ''}${c.detail}</span></span>
        <span class="when">${c.at_ms !== undefined ? offset(run.startedAt + c.at_ms, run.startedAt) : ''}</span></li>`,
      )}
    </ul></div>
  </div>
</article>`;
}
