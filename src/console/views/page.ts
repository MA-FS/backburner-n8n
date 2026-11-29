// Server-rendered console page: the layout, the workspace with its three panes, the scenario picker and the
// busy page. Each pane's renderer is its own module (phone-screen, run-card, trace, outcomes-pane), as htmx
// swaps each one in on its own.
import type { ConsoleEvent } from '../../../contracts/events.js';
import type { Outcomes } from '../outcomes.js';
import type { PhoneItem } from '../phone.js';
import { PITCH, type ScenarioDef, SHORT_TITLES } from '../scenarios/catalog.js';
import type { Run } from '../scenarios/runner.js';
import { settings } from '../settings.js';
import type { WarmupStatus } from '../warmup.js';
import { auPhone } from './format.js';
import { html, type Raw, raw, when } from './html.js';
import { icons } from './icons.js';
import { outcomesPane } from './outcomes-pane.js';
import { phoneScreen } from './phone-screen.js';
import { runCard } from './run-card.js';
import { legend, traceEmpty, traceRow } from './trace.js';

const ASSET_VERSION = Date.now().toString(36);
/** n8n's preview web component, pinned to one file and checked with Subresource Integrity. */
export const N8N_DEMO = 'https://cdn.jsdelivr.net/npm/@n8n_io/n8n-demo-component@1.0.20/n8n-demo.bundled.js';
const N8N_DEMO_SRI = 'sha384-aFom9fiO8R2aGLz5XooQK70H33kayU/NpPVVA0OayjMc7Qg+gePQOJOEINwGSx1q';

// ---- layout -----------------------------------------------------------------------------------------------
export function layout(title: string, body: Raw, opts: { canvas?: boolean } = {}): string {
  return html`<!doctype html>
<html lang="en-AU">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${title}</title>
<meta name="description" content="Live demo: n8n SMS agents, reactivation campaigns and CRM sync for service businesses, on synthetic data.">
<meta name="theme-color" content="#d4470c">
<meta name="htmx-config" content='{"includeIndicatorStyles": false, "allowEval": false, "selfRequestsOnly": true}'>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23d4470c'/%3E%3Cpath fill='%23fff' d='M16.8 4c.5 4-1.7 6.1-3.9 8.4C10.9 14.5 8.7 16.9 8.7 21a7.3 7.3 0 0 0 14.6 0c0-3-1.3-5.2-2.7-6.8-.3 1.7-1 3-2.5 3.7.8-4.8-.3-10.1-1.3-13.9Z'/%3E%3C/svg%3E">
<link rel="stylesheet" href="/assets/console.css?v=${ASSET_VERSION}">
<script src="/assets/htmx.min.js?v=${ASSET_VERSION}" defer></script>
<script src="/assets/htmx-sse.js?v=${ASSET_VERSION}" defer></script>
<script src="/assets/console.js?v=${ASSET_VERSION}" defer></script>
${when(opts.canvas, () => html`<script type="module" src="${N8N_DEMO}" integrity="${N8N_DEMO_SRI}" crossorigin="anonymous"></script>`)}
</head>
<body data-tab="phone">
<header class="topbar">
  <a class="brand" href="/" aria-label="Backburner demo home">
    <span class="brand-mark">${icons.flame}</span>
    <span class="brand-name">Backburner</span>
    <span class="brand-tag">Live demo · synthetic data</span>
  </a>
  <nav>
    <a href="/workflows">Workflows</a>
    <a href="${settings.repoUrl}" rel="noopener">GitHub</a>
  </nav>
</header>
${body}
</body>
</html>`.value;
}

// ---- workspace ---------------------------------------------------------------------------------------------
export type ChatView = {
  enabled: boolean;
  remaining: number;
  limit: number;
  awaiting: boolean;
  fallback?: string | undefined;
  maxChars: number;
};

export type WorkspaceView = {
  tenantId: string;
  kind: 'idle' | 'scenario' | 'chat';
  baseMs: number;
  run?: Run | undefined;
  events: ConsoleEvent[];
  phoneItems: PhoneItem[];
  phone: string | null;
  outcomes: Outcomes;
  chat: ChatView;
  notice?: string | undefined;
  scenarios: ScenarioDef[];
  /** The workspace's business time (ISO): the demo clock every visitor runs on. */
  demoNow: string;
  /** Whether n8n is ready for a visitor's run (it is warmed after every restart). */
  warmup: WarmupStatus;
};

export function intro(): Raw {
  return html`<section class="intro">
  <h1>Leads off the back burner, <em>live</em>.</h1>
  <p>Stringybark Plumbing &amp; Gas is a fictional six-van plumber in Melbourne. Run a scenario and watch n8n handle it:
  the customer’s phone, every workflow step with its n8n execution, and what lands in the CRM.</p>
</section>`;
}

export function workspace(v: WorkspaceView): Raw {
  const lastId = v.events.at(-1)?.event_id ?? 0;
  return html`<div id="workspace"><main class="workspace${v.kind === 'idle' ? ' is-idle' : ''}" hx-ext="sse"
  sse-connect="/events/stream?w=${v.tenantId}&amp;after=${lastId}">
  <div hidden sse-swap="workspace_changed"></div>
  <div class="feed-note" sse-swap="feed_closed" hx-swap="innerHTML" role="status"></div>
  <section class="pane pane-phone" aria-label="Customer phone">
    <div class="pane-head"><span class="eyebrow">Customer’s phone</span><span class="hint">${phoneHint(v)}</span></div>
    <div class="device"><div class="screen" id="screen" hx-get="/panes/phone" hx-trigger="sse:phone, sse:trace_html delay:350ms" hx-swap="innerHTML">
      ${phoneScreen(v)}
    </div></div>
    ${picker(v)}
  </section>
  <section class="pane pane-trace" aria-label="Workflow trace">
    <div class="pane-head"><span class="eyebrow">What the workflows did</span><span class="hint">live from n8n</span></div>
    <div id="run" sse-swap="run_html" hx-swap="innerHTML">${runCard(v.run)}</div>
    <div class="card trace-card">
      <div class="trace-top"><h3>Trace</h3>${legend()}</div>
      <ol class="trace" id="trace" sse-swap="trace_html" hx-swap="beforeend" aria-live="polite">
        ${v.events.length === 0 ? traceEmpty(v.kind) : v.events.map((e) => traceRow(e, v.baseMs))}
      </ol>
    </div>
  </section>
  <section class="pane pane-outcomes" aria-label="Business outcomes">
    <div class="pane-head"><span class="eyebrow">What the business sees</span><span class="hint">CRM · jobs · ledger</span></div>
    <div id="outcomes" hx-get="/panes/outcomes" hx-trigger="sse:trace_html delay:700ms" hx-swap="innerHTML">
      ${outcomesPane(v.outcomes, v.baseMs)}
    </div>
  </section>
</main>
<dialog id="mail-dialog" aria-label="Email"></dialog>
<nav class="tabbar" role="tablist" aria-label="Panes">
  <button role="tab" data-tab="phone" aria-selected="true">${icons.phone}Phone</button>
  <button role="tab" data-tab="trace" aria-selected="false">${icons.trace}Trace<span class="count" id="trace-count"></span></button>
  <button role="tab" data-tab="outcomes" aria-selected="false">${icons.outcomes}Outcomes</button>
</nav>
<footer class="foot">Every business, person and figure here is fictional; phone numbers come from ACMA’s ranges reserved for fiction.
n8n, the database and the vendor mocks run privately: this page only triggers fixed demo webhooks and reads your own session’s results.
<a href="${settings.repoUrl}">Source on GitHub</a>.</footer></div>`;
}

// The visitor's own number (in a free chat, the one they were given). The free-message count is in the
// composer instead: a text refreshes only the phone screen, so a count up here would go stale.
const phoneHint = (v: WorkspaceView) => (v.phone ? `you are ${auPhone(v.phone)}` : '');

/** Seconds left in a warm-up, never below a few (the estimate is a measured average, not a promise). */
export function warmupSecondsLeft(w: WarmupStatus, now = Date.now()): number | null {
  if (w.state !== 'warming') return null;
  return Math.max(5, Math.ceil((w.startedAt + w.expectedMs - now) / 1000));
}

export function picker(v: Pick<WorkspaceView, 'run' | 'scenarios' | 'warmup'>): Raw {
  const active = v.run?.scenario.id;
  const w = v.warmup;
  const ready = w.state === 'ready';
  const left = warmupSecondsLeft(w);
  const pct =
    w.state === 'warming' ? Math.min(95, Math.round(((Date.now() - w.startedAt) / w.expectedMs) * 100)) : 0;
  const head = ready
    ? html`<div class="pane-head"><span class="eyebrow">Run a scenario</span><span class="hint">replayed, about a minute each</span></div>`
    : html`<div class="warming" role="status" aria-live="polite">
    <b>${w.state === 'warming' ? 'Getting the workflows ready' : 'Starting the workflow engine'}</b>
    <span>${
      w.state === 'warming'
        ? `n8n has just restarted, so every scenario is running once, out of sight, to warm it up. About ${left} s.`
        : 'n8n is starting up. The scenarios unlock as soon as it is warm.'
    }</span>
    <div class="progress" aria-hidden="true"><span style="width:${pct}%"></span></div>
  </div>`;
  return html`<div class="picker${ready ? '' : ' is-warming'}" id="picker"${
    ready ? '' : raw(' hx-get="/panes/picker" hx-trigger="every 3s" hx-swap="outerHTML"')
  }>
  ${head}
  <ul class="picker-list">
    ${v.scenarios.map(
      (s) => html`<li><button class="scn${s.id === active ? ' active' : ''}${s.number === 1 ? ' hero' : ''}"
        hx-post="/scenarios/${s.id}/run" hx-target="#workspace" hx-swap="outerHTML" hx-disabled-elt="this"${ready ? '' : raw(' disabled aria-disabled="true"')}>
        <span class="n">${s.number}</span><span class="t">${SHORT_TITLES[s.number] ?? s.title}</span>
        <span class="go">${!ready ? 'Warming up' : s.id === active && v.run?.status === 'running' ? 'Running' : s.id === active ? 'Run again' : 'Run ▸'}</span>
        <span class="p">${PITCH[s.number] ?? s.summary}</span></button></li>`,
    )}
  </ul>
</div>`;
}

export function busyPage(reason: 'busy' | 'rate_limited' = 'busy'): string {
  const [title, text, every] =
    reason === 'busy'
      ? [
          'The live demo is full right now',
          'Each visitor gets a private copy of the stack, and they are all in use. This page tries again every 30 seconds.',
          30,
        ]
      : [
          'Too many new sessions from your network',
          'Each new session gets its own copy of the stack, so new ones are limited per network for a few minutes. This page tries again every minute.',
          60,
        ];
  return layout(
    'Backburner · demo busy',
    html`<main class="card busy"><meta http-equiv="refresh" content="${String(every)}">
    <h1>${title}</h1>
    <p>${text}</p>
    <p>Meanwhile, the workflows are readable on their own.</p>
    <p><a class="btn primary" href="/workflows">Browse the workflows</a> <a class="btn" href="${settings.repoUrl}">GitHub</a></p></main>`,
  );
}
