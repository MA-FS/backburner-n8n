// Demo console: the only public surface of the hosted demo.
//
// Every visitor gets a cookie session and a private sandbox tenant. The console sends signed fixtures to
// fixed n8n webhook paths (from fixtures/scenarios.json, plus the GHL inbound path for free chat), streams
// that tenant's trace events over SSE, and reads that tenant's results. It never forwards a request whose
// path or target the visitor chooses.
//
// Capacity: admission is atomic with a per-client creation rate (sessions.ts), request bodies are capped
// before anything parses them, each session may start only so many runs per window, live feeds are bounded
// per session and in total and expire, and the sweeper drops what this process holds for swept tenants.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { Context, MiddlewareHandler } from 'hono';
import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import {
  admitChatMessage,
  type ChatRefusal,
  cancelAwait,
  deliverChat,
  eligibleText,
  isInputRefusal,
  REFUSAL_TEXT,
  recordFallback,
} from './chat.js';
import { forgetTenantState, reconcileTenantState } from './lifecycle.js';
import { emailDetail, outcomesFor } from './outcomes.js';
import { scenarioById, scenarios } from './scenarios/catalog.js';
import { pinDemoClock, runFor, startRun } from './scenarios/runner.js';
import { type Session, startWorkspace, sweepTenants } from './sessions.js';
import { settings } from './settings.js';
import { eventStream } from './sse.js';
import { CLIENT_JS } from './views/client.js';
import { html } from './views/html.js';
import { emailDialog, outcomesPane } from './views/outcomes-pane.js';
import { busyPage, intro, layout, N8N_DEMO, picker, workspace } from './views/page.js';
import { phoneScreen } from './views/phone-screen.js';
import { runCard } from './views/run-card.js';
import { CSS } from './views/styles.js';
import { workflowJson, workflowsPage } from './views/workflows.js';
import { resolveSession } from './visitor.js';
import { startWarmupWatch, warmupStatus } from './warmup.js';
import { baseMs, buildView, phoneView } from './workspace-view.js';

const require = createRequire(import.meta.url);
const vendorAsset = (spec: string) => readFileSync(require.resolve(spec), 'utf8');

const CSP = [
  "default-src 'self'",
  `script-src 'self' ${N8N_DEMO}`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  'frame-src https://n8n-preview-service.internal.n8n.cloud',
  "frame-ancestors 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');

/** Response headers for every console response, the health check and 404s included. */
export function securityHeaders(): MiddlewareHandler {
  return async (c, next) => {
    await next();
    c.header('content-security-policy', CSP);
    c.header('x-content-type-options', 'nosniff');
    c.header('x-frame-options', 'DENY');
    c.header('referrer-policy', 'same-origin');
    c.header('cross-origin-opener-policy', 'same-origin');
    c.header('permissions-policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
    // HTTPS only when hosted; a local http://127.0.0.1 console must not pin itself to HTTPS.
    if (settings.publicDemo) c.header('strict-transport-security', 'max-age=31536000; includeSubDomains');
  };
}

/**
 * Unknown paths. A browser gets a page that leads back to the demo; anything else gets a plain 404 that says
 * nothing about what runs behind the console. Both are 404s and carry the security headers.
 */
export function notFound(c: Context): Response {
  if (!(c.req.header('accept') ?? '').includes('text/html')) return c.text('404 Not Found', 404);
  return c.html(
    layout(
      'Backburner · not found',
      html`<main class="card busy"><h1>Nothing here</h1>
    <p>That page is not part of the demo.</p>
    <p><a class="btn primary" href="/">Back to the demo</a> <a class="btn" href="/workflows">Browse the workflows</a></p></main>`,
    ),
    404,
  );
}

type Resolved = { session: Session } | { response: Response };

async function sessionOr(c: Context, kind: 'page' | 'fragment'): Promise<Resolved> {
  const res = await resolveSession(c);
  if (res.ok) return { session: res.session };
  if (res.reason === 'rate_limited') {
    c.header('retry-after', String(settings.session.createWindowMinutes * 60));
    return {
      response:
        kind === 'page'
          ? c.html(busyPage('rate_limited'), 429)
          : c.text('Too many new sessions from your network. Try again in a few minutes.', 429),
    };
  }
  return { response: kind === 'page' ? c.html(busyPage(), 503) : c.text('The demo is full right now.', 503) };
}

/** POSTs must come from htmx on this page: a cross-site form cannot set this header. */
const fromPage = (c: Context) => c.req.header('hx-request') === 'true';

export function consoleApp(): Hono {
  const app = new Hono();
  const assets: Record<string, [string, string]> = {
    'console.css': ['text/css; charset=utf-8', CSS],
    'console.js': ['text/javascript; charset=utf-8', CLIENT_JS],
    'htmx.min.js': ['text/javascript; charset=utf-8', vendorAsset('htmx.org/dist/htmx.min.js')],
    'htmx-sse.js': ['text/javascript; charset=utf-8', vendorAsset('htmx-ext-sse/sse.js')],
  };

  const sweeper = setInterval(() => {
    void (async () => {
      forgetTenantState(await sweepTenants());
      await reconcileTenantState();
    })().catch((err: Error) => console.error(`[console] sweep failed: ${err.message}`));
  }, 60_000);
  sweeper.unref();
  if (settings.warmUpN8n) startWarmupWatch();

  // Bodies are capped before any handler parses them (Content-Length first, then the stream itself).
  app.use(
    '*',
    bodyLimit({ maxSize: settings.maxBodyBytes, onError: (c) => c.text('That request is too large.', 413) }),
  );

  app.get('/assets/:file', (c) => {
    const asset = assets[c.req.param('file')];
    if (!asset) return c.notFound();
    return c.body(asset[1], 200, { 'content-type': asset[0], 'cache-control': 'public, max-age=86400' });
  });

  app.get('/', async (c) => {
    const r = await sessionOr(c, 'page');
    if ('response' in r) return r.response;
    const view = await buildView(r.session);
    return c.html(layout('Backburner · live demo', html`${intro()}${workspace(view)}`), 200, {
      'cache-control': 'no-store',
    });
  });

  app.post('/scenarios/:id/run', async (c) => {
    if (!fromPage(c)) return c.text('Use the demo page.', 400);
    const scenario = scenarioById(c.req.param('id'));
    if (!scenario) return c.notFound();
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    if (warmupStatus().state !== 'ready') {
      return c.html(
        workspace(await buildView(r.session, 'The workflows are warming up after a restart. One moment.'))
          .value,
      );
    }
    const { scenarioStarts, scenarioWindowMinutes } = settings.session;
    // One locked step: a start racing another from the same session gets that run, and only a real start
    // uses an allowance.
    cancelAwait(r.session.tenantId);
    const started = await startWorkspace(
      r.session,
      'scenario',
      { chat_fallback: '', scenario_id: scenario.id },
      { limit: scenarioStarts, windowMinutes: scenarioWindowMinutes },
    );
    if (!started.ok) {
      const notice =
        started.reason === 'just_started'
          ? 'One moment: the last run only just started.'
          : `That is ${scenarioStarts} runs in ${scenarioWindowMinutes} minutes, the most one visitor can start. Try again shortly.`;
      return c.html(workspace(await buildView(started.session, notice)).value);
    }
    forgetTenantState([r.session.tenantId], { closeFeeds: false });
    const session = started.session;
    startRun(session.tenantId, scenario);
    return c.html(workspace(await buildView(session)).value);
  });

  app.post('/chat', async (c) => {
    if (!fromPage(c)) return c.text('Use the demo page.', 400);
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    const form = await c.req.parseBody();
    const eligible = await eligibleText(typeof form.text === 'string' ? form.text : '');
    const refused = async (reason: ChatRefusal) => {
      if (isInputRefusal(reason))
        return c.html(phoneScreen(await buildView(r.session, REFUSAL_TEXT[reason])).value);
      await recordFallback(r.session, reason);
      return c.html(phoneScreen(await buildView(r.session)).value);
    };
    if (!eligible.ok) return refused(eligible.reason);
    if (r.session.meta.kind !== 'chat' && warmupStatus().state !== 'ready') {
      return c.html(
        phoneScreen(await buildView(r.session, 'The workflows are warming up after a restart. One moment.'))
          .value,
      );
    }
    const admitted = await admitChatMessage(r.session.sid, eligible.text);
    if (!admitted.ok) return refused(admitted.reason);
    const { session, replaced } = admitted;
    if (replaced) {
      forgetTenantState([replaced], { closeFeeds: false });
      await pinDemoClock(session.tenantId).catch((err: Error) =>
        console.error(`[console] chat workspace clock: ${err.message}`),
      );
    }
    await deliverChat(admitted, eligible.text);
    const view = await buildView(session);
    if (replaced) {
      c.header('hx-retarget', '#workspace');
      c.header('hx-reswap', 'outerHTML');
      return c.html(workspace(view).value);
    }
    return c.html(phoneScreen(view).value);
  });

  app.get('/panes/phone', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    return c.html(phoneScreen(await phoneView(r.session)).value);
  });

  app.get('/panes/picker', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    return c.html(
      picker({ run: runFor(r.session.tenantId), scenarios: scenarios(), warmup: warmupStatus() }).value,
    );
  });

  app.get('/panes/outcomes', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    return c.html(outcomesPane(await outcomesFor(r.session.tenantId), baseMs(r.session)).value);
  });

  app.get('/panes/run', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    return c.html(String(runCard(runFor(r.session.tenantId))));
  });

  // The same run card as JSON, for this session only: what the e2e suite and CI read instead of scraping HTML.
  app.get('/runs/current.json', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    const run = runFor(r.session.tenantId);
    if (!run) return c.json({ tenant_id: r.session.tenantId, run: null });
    return c.json({
      tenant_id: r.session.tenantId,
      run: {
        scenario_id: run.scenario.id,
        status: run.status,
        started_at: new Date(run.startedAt).toISOString(),
        duration_ms: run.finishedAt ? run.finishedAt - run.startedAt : null,
        error: run.error ?? null,
        steps: run.steps.map(({ index, label, status, http, error }) => ({
          index,
          label,
          status,
          http,
          error,
        })),
        checks: run.checks.map(({ index, obs, label, status, at_ms, last_false_ms, note }) => ({
          index,
          kind: obs.kind,
          label,
          status,
          at_ms,
          last_false_ms,
          note,
        })),
      },
    });
  });

  app.get('/emails/:id', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    const m = await emailDetail(r.session.tenantId, c.req.param('id'));
    if (!m) return c.html('<div class="mail-body">That email is not part of this session.</div>', 404);
    return c.html(emailDialog(m).value);
  });

  app.get('/events/stream', async (c) => {
    const r = await sessionOr(c, 'fragment');
    if ('response' in r) return r.response;
    return eventStream(c, r.session);
  });

  app.get('/workflows', (c) => c.html(workflowsPage('')));
  app.get('/workflows/:id', (c) => {
    const id = c.req.param('id');
    if (id.endsWith('.json')) {
      const json = workflowJson(id.slice(0, -5));
      if (!json) return c.notFound();
      return c.body(json, 200, {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `inline; filename="${id}"`,
      });
    }
    if (!workflowJson(id)) return c.redirect('/workflows');
    return c.html(workflowsPage(id));
  });

  return app;
}
