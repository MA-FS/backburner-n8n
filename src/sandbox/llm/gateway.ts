// LLM gateway: the Anthropic credential in n8n points its base URL here (`<sandbox>/llm`), so every
// Messages API call from the workflows passes through one place.
//
//   replay  (default) serve recorded responses from fixtures/llm; an unknown request fails loudly (400,
//           not 422: LangChain retries 422s)
//   hybrid  recorded response if one exists, otherwise a live call within the caps, but only for traffic
//           that is not a scenario (see below)
//   live    always call the real API (needs ANTHROPIC_API_KEY), within the caps
//   record  live call, and save the response as a new recording under fixtures/llm/_recorded/
//
// Who may call: n8n's Anthropic credential sends LLM_GATEWAY_KEY as x-api-key (the real key only ever lives
// in this process). The management routes (/_recordings, /_debug/*) need the ops token; hosted processes
// (PUBLIC_DEMO=true) also switch off the request-body debug log.
//
// Scenario traffic never goes live. In hybrid mode a request is treated as a scenario's, and only ever
// replayed, when its conversation is one the recordings or fixtures/scenarios.json know about, or when it
// carries a tenant whose workspace is not a free-chat one. A missing recording then fails like replay mode
// instead of quietly spending money.
//
// Budget: every live call reserves its worst-case cost (request bytes as input tokens, plus max_tokens out,
// at the model's price) before it starts, and settles to the reported usage afterwards (see budget.ts).
// Concurrent calls cannot overshoot LLM_DAILY_USD_CAP, and a call whose outcome is unknown counts in full.
//
// Faults (scenario 6 and resilience tests): arm a sequence with POST /vendors/_admin/fault
// {vendor: "anthropic", sequence: [429, 529]} or send `X-Sandbox-Fault: 529` on a request. Errors use the
// Messages API error shape (rate_limit_error, overloaded_error, api_error), with Retry-After when asked.

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type Context, Hono } from 'hono';
import { OPS_TOKEN_HEADER, requireSecret, safeEqual } from '../../lib/auth.js';
import { config, type LlmMode } from '../../lib/config.js';
import { getTenant } from '../vendors/core.js';
import { faultDelay, LLM_FAULT_TENANT, parseFaultHeader, takeFault, waitAtHold } from '../vendors/faults.js';
import type { RouteDef } from '../vendors/mount.js';
import { type BudgetLedger, PgLedger, type Reservation, type Settlement } from './budget.js';
import { costUsd } from './pricing.js';
import { freeChatFromDb, type ProvenanceSources, replayOnlyTest, tenantKindFromDb } from './provenance.js';
import { loadRecordings, type Recording, scenarioConversations } from './recordings.js';
import { type MessagesBody, type ReplayKey, replayKeyFor } from './replay-key.js';

/** The route faults are matched against (armed with vendor "anthropic"). */
const MESSAGES_ROUTE: RouteDef = {
  method: 'POST',
  path: '/v1/messages',
  summary: 'Messages API',
  doc: 'https://docs.anthropic.com/en/api/messages',
  handler: () => new Response(null),
};
const FAULT_ERRORS: Record<number, { type: string; message: string }> = {
  400: { type: 'invalid_request_error', message: 'Injected invalid request' },
  401: { type: 'authentication_error', message: 'invalid x-api-key' },
  403: { type: 'permission_error', message: 'Injected permission error' },
  404: { type: 'not_found_error', message: 'Injected not found' },
  429: {
    type: 'rate_limit_error',
    message: 'Number of request tokens has exceeded your per-minute rate limit',
  },
  500: { type: 'api_error', message: 'Internal server error' },
  529: { type: 'overloaded_error', message: 'Overloaded' },
};

const anthropicError = (type: string, message: string) => ({ type: 'error', error: { type, message } });

export type GatewayOptions = {
  mode: LlmMode;
  apiKey: string;
  gatewayKey: string;
  opsToken: string;
  hosted: boolean;
  upstream: string;
  dailyUsdCap: number;
  timeoutMs: number;
  maxTokensCap: number;
  recordingsDir: string;
  fixturesDir: string;
  ledger: BudgetLedger;
} & ProvenanceSources;

const defaults = (): GatewayOptions => ({
  mode: config.llm.mode,
  apiKey: config.llm.apiKey,
  gatewayKey: config.llm.gatewayKey,
  opsToken: config.opsToken,
  hosted: config.hosted,
  upstream: config.llm.upstream,
  dailyUsdCap: config.llm.dailyUsdCap,
  timeoutMs: config.llm.timeoutMs,
  maxTokensCap: config.llm.maxTokensCap,
  recordingsDir: join(config.fixturesDir, 'llm'),
  fixturesDir: config.fixturesDir,
  ledger: new PgLedger(),
  tenantKind: tenantKindFromDb,
  freeChat: freeChatFromDb,
});

/** Worst-case USD for one call: every request byte as an input token, and the full max_tokens out. */
export function worstCaseUsd(model: string, requestBytes: number, maxTokens: number): number {
  return costUsd(model, requestBytes, maxTokens);
}

type Usage = {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
};

/**
 * The settlement for an upstream call that answered. Usage counts only when it is there and readable (an
 * input and an output token count). A 4xx error body is a definite refusal (the request was not run). Anything
 * else, a 5xx included, may have been run and billed, so the reservation's worst case stays.
 */
function settlementFor(
  model: string,
  res: Response,
  json: Record<string, unknown>,
  text: string,
  latency: number,
): Settlement {
  const usage = json.usage as Usage | null | undefined;
  const usable =
    usage !== null &&
    typeof usage === 'object' &&
    Number.isFinite(usage.input_tokens) &&
    Number.isFinite(usage.output_tokens);
  if (usable) {
    const inTok =
      (usage.input_tokens ?? 0) +
      (usage.cache_creation_input_tokens ?? 0) +
      (usage.cache_read_input_tokens ?? 0);
    const outTok = usage.output_tokens ?? 0;
    return {
      status: res.ok ? 'ok' : 'error',
      input_tokens: inTok,
      output_tokens: outTok,
      cost_usd: costUsd(model, inTok, outTok),
      latency_ms: latency,
      error: res.ok ? undefined : text.slice(0, 500),
    };
  }
  const definiteRefusal = !res.ok && res.status >= 400 && res.status < 500 && json.type === 'error';
  if (definiteRefusal)
    return {
      status: 'error',
      input_tokens: 0,
      output_tokens: 0,
      cost_usd: 0,
      latency_ms: latency,
      error: text.slice(0, 500),
    };
  return {
    status: 'unknown',
    latency_ms: latency,
    error: res.ok ? 'no usable usage in response' : text.slice(0, 500),
  };
}

/** A JSON object from response text, or undefined when the text is not one. */
function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function llmGateway(overrides: Partial<GatewayOptions> = {}): Hono {
  const o: GatewayOptions = { ...defaults(), ...overrides };
  const app = new Hono();
  let recordings = loadRecordings(o.recordingsDir);
  let scenarioConvs = scenarioConversations(recordings, o.fixturesDir);
  const replayOnlyFor = replayOnlyTest(o);

  // Recent request bodies, for debugging what n8n actually sends. Local only: never kept when hosted.
  const recent: Array<{ at: string; key: ReplayKey; body: unknown }> = [];

  const ops = requireSecret(OPS_TOKEN_HEADER, () => o.opsToken, 'ops token required');
  app.use('/_*', ops);
  app.get('/_debug/requests', (c) => (o.hosted ? c.notFound() : c.json(recent)));
  app.get('/_recordings', (c) =>
    c.json({
      mode: o.mode,
      count: recordings.size,
      recordings: [...recordings.values()]
        .map((r) => ({
          key: r.key,
          scenario_id: r.scenario_id ?? null,
          description: r.description ?? null,
          file: r.file ?? null,
          stop_reason: r.response.stop_reason ?? null,
        }))
        .sort((a, b) => a.key.localeCompare(b.key)),
    }),
  );
  app.post('/_debug/reload', (c) => {
    recordings = loadRecordings(o.recordingsDir);
    scenarioConvs = scenarioConversations(recordings, o.fixturesDir);
    return c.json({ recordings: recordings.size });
  });

  /** One Messages API request, as the three outcomes below need it. */
  type Call = { body: MessagesBody & Record<string, unknown>; key: ReplayKey; model: string; tenant: string };

  /** An armed or header fault: holds and delays first, then the vendor-shaped error if it has a status. */
  async function injectedFault(c: Context, call: Call): Promise<Response | undefined> {
    const step =
      parseFaultHeader(c.req.header('x-sandbox-fault')) ??
      takeFault(getTenant(LLM_FAULT_TENANT), 'anthropic', 'POST', MESSAGES_ROUTE, '/v1/messages')?.step;
    if (!step) return undefined;
    // LLM holds live under the gateway's pseudo-tenant (n8n's model credential cannot send a tenant header).
    if (step.hold) await waitAtHold(LLM_FAULT_TENANT, step.hold);
    if (step.delay_ms) await faultDelay(step.delay_ms);
    if (step.status < 400) return undefined;
    const e = FAULT_ERRORS[step.status] ?? { type: 'api_error', message: 'Injected error' };
    await o.ledger.log({
      tenant_id: call.tenant,
      mode: 'replay',
      model: call.model,
      key: call.key,
      status: 'error',
      error: `injected fault ${step.status}`,
    });
    const headers: Record<string, string> = { 'x-sandbox-fault': String(step.status) };
    if (step.retry_after_s !== undefined) headers['retry-after'] = String(step.retry_after_s);
    return c.json(anthropicError(e.type, e.message), step.status as 500, headers);
  }

  /** The recorded response, or a 400 that says why there is none (never a live call). */
  async function replay(c: Context, call: Call, recorded: Recording | undefined): Promise<Response> {
    const { tenant, model, key } = call;
    if (!recorded) {
      await o.ledger.log({ tenant_id: tenant, mode: 'replay', model, key, status: 'not_recorded' });
      return c.json(
        anthropicError(
          'invalid_request_error',
          o.mode === 'hybrid'
            ? `No recording for replay key "${key.key}", and scenario traffic is never sent to the live model.`
            : `No recording for replay key "${key.key}". Record it with LLM_MODE=record, or add fixtures/llm/<scenario>/<file>.json with this key.`,
        ),
        400,
      );
    }
    await o.ledger.log({ tenant_id: tenant, mode: 'replay', model, key, status: 'ok' });
    return c.json({
      id: `msg_replay_${key.conversation}_${key.user_turn}_${key.step}`,
      model,
      ...recorded.response,
    });
  }

  /** A live call: reserve its worst case, call upstream, settle to the reported usage, record if asked. */
  async function live(c: Context, call: Call): Promise<Response> {
    const { body, key, model, tenant } = call;
    if (!o.apiKey) {
      return c.json(
        anthropicError('authentication_error', `LLM_MODE=${o.mode} needs ANTHROPIC_API_KEY`),
        401,
      );
    }
    const maxTokens = Math.min(
      typeof body.max_tokens === 'number' && body.max_tokens > 0 ? body.max_tokens : o.maxTokensCap,
      o.maxTokensCap,
    );
    const payload = JSON.stringify({ ...body, max_tokens: maxTokens });
    const worst = worstCaseUsd(model, Buffer.byteLength(payload, 'utf8'), maxTokens);
    // llm_calls.mode is replay | live | record: a hybrid call that goes upstream is logged as live, so the
    // daily USD cap counts it.
    const liveMode = o.mode === 'record' ? 'record' : 'live';
    let reservation: Reservation;
    try {
      reservation = await o.ledger.reserve(
        { tenant_id: tenant, mode: liveMode, model, key },
        worst,
        o.dailyUsdCap,
      );
    } catch (err) {
      // No reservation, no call: an unwritable ledger must not turn into unaccounted spend.
      console.error(`[llm] budget ledger unavailable: ${(err as Error).message}`);
      return c.json(anthropicError('api_error', 'Budget ledger unavailable; no live call made'), 503);
    }
    if (!reservation.ok) {
      return c.json(anthropicError('rate_limit_error', 'Demo limit reached for today'), 429, {
        'retry-after': '3600',
      });
    }
    const settle = async (s: Settlement) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await o.ledger.settle(reservation.id, s);
          return;
        } catch (err) {
          if (attempt === 1)
            console.error(
              `[llm] could not settle call ${reservation.id}, its worst case stays: ${(err as Error).message}`,
            );
        }
      }
    };

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      'x-api-key': o.apiKey,
      'anthropic-version': c.req.header('anthropic-version') ?? '2023-06-01',
    };
    const beta = c.req.header('anthropic-beta');
    if (beta) headers['anthropic-beta'] = beta;

    const started = Date.now();
    let res: Response;
    let text: string;
    try {
      res = await fetch(`${o.upstream}/v1/messages`, {
        method: 'POST',
        headers,
        body: payload,
        signal: AbortSignal.timeout(o.timeoutMs),
      });
      text = await res.text();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // The provider may have run (and billed) the request: keep the worst case.
      await settle({ status: 'unknown', latency_ms: Date.now() - started, error: message.slice(0, 500) });
      return c.json(anthropicError('api_error', `upstream request failed: ${message}`), 504);
    }
    const latency = Date.now() - started;
    const json = parseObject(text);
    if (!json) {
      await settle({ status: 'unknown', latency_ms: latency, error: text.slice(0, 500) });
      return c.json(anthropicError('api_error', 'unreadable upstream response'), 502);
    }
    await settle(settlementFor(model, res, json, text, latency));
    if (res.ok && o.mode === 'record') saveRecording(key, json);
    return new Response(text, { status: res.status, headers: { 'content-type': 'application/json' } });
  }

  /** Writes a recorded response under fixtures/llm/_recorded/ and serves it from now on. */
  function saveRecording(key: ReplayKey, json: Record<string, unknown>): void {
    const dir = join(o.recordingsDir, '_recorded');
    mkdirSync(dir, { recursive: true });
    const { id: _id, ...response } = json;
    const file = join(dir, `${key.key.replaceAll('/', '__')}.json`);
    writeFileSync(file, `${JSON.stringify({ key: key.key, description: 'recorded', response }, null, 2)}\n`);
    recordings.set(key.key, { key: key.key, response });
  }

  app.post('/v1/messages', async (c) => {
    if (!safeEqual(c.req.header('x-api-key'), o.gatewayKey))
      return c.json(anthropicError('authentication_error', 'invalid x-api-key'), 401);
    let body: Call['body'];
    try {
      body = (await c.req.json()) as Call['body'];
    } catch {
      return c.json(anthropicError('invalid_request_error', 'body must be JSON'), 400);
    }
    const tenantHeader = c.req.header('x-backburner-tenant');
    const call: Call = {
      body,
      key: replayKeyFor(body),
      model: String(body.model ?? 'unknown'),
      tenant: tenantHeader ?? 'local',
    };
    if (!o.hosted) {
      recent.unshift({ at: new Date().toISOString(), key: call.key, body });
      recent.length = Math.min(recent.length, 25);
    }

    const fault = await injectedFault(c, call);
    if (fault) return fault;
    const recorded = recordings.get(call.key.key);
    const replayOnly =
      o.mode === 'replay' ||
      (o.mode === 'hybrid' &&
        (recorded !== undefined || (await replayOnlyFor(call.key, tenantHeader, scenarioConvs))));
    return replayOnly ? replay(c, call, recorded) : live(c, call);
  });
  return app;
}
