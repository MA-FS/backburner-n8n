// The live-call budget, against a fake Anthropic upstream: every live call reserves its worst case before it
// starts, so concurrent calls cannot overshoot the daily cap; calls settle to the reported usage; a call
// whose outcome is unknown counts in full; and scenario traffic in hybrid mode never goes upstream.
import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BudgetLedger, MemoryLedger } from '../../src/sandbox/llm/budget.js';
import { type GatewayOptions, llmGateway, worstCaseUsd } from '../../src/sandbox/llm/gateway.js';
import { costUsd } from '../../src/sandbox/llm/pricing.js';
import { replayKeyFor } from '../../src/sandbox/llm/replay-key.js';
import { closeServer, listenOnLoopback } from './loopback.js';

type Upstream = {
  base: string;
  hits: number;
  mode: 'ok' | 'hang' | 'error' | 'refused' | 'garbage' | 'no-usage' | 'null-usage' | 'empty-usage';
  close: () => Promise<void>;
};

let up: Upstream;
beforeAll(async () => {
  const state = { hits: 0, mode: 'ok' as Upstream['mode'] };
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      state.hits++;
      const delay = 150; // long enough that concurrent calls overlap upstream
      setTimeout(() => {
        if (state.mode === 'hang') return; // never answers: the gateway times out
        if (state.mode === 'garbage') return res.writeHead(200).end('<html>proxy error</html>');
        if (state.mode === 'refused')
          return res.writeHead(400, { 'content-type': 'application/json' }).end(
            JSON.stringify({
              type: 'error',
              error: { type: 'invalid_request_error', message: 'bad request' },
            }),
          );
        if (state.mode === 'error')
          return res
            .writeHead(529, { 'content-type': 'application/json' })
            .end(
              JSON.stringify({ type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }),
            );
        const body = JSON.parse(raw || '{}');
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            id: 'msg_fake',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            ...(state.mode === 'no-usage'
              ? {}
              : state.mode === 'null-usage'
                ? { usage: null }
                : state.mode === 'empty-usage'
                  ? { usage: {} }
                  : { usage: { input_tokens: 1000, output_tokens: 100 } }),
          }),
        );
      }, delay);
    });
  });
  up = {
    base: await listenOnLoopback(server),
    get hits() {
      return state.hits;
    },
    set hits(n) {
      state.hits = n;
    },
    get mode() {
      return state.mode;
    },
    set mode(m) {
      state.mode = m;
    },
    close: () => closeServer(server),
  };
});
afterAll(() => up?.close());

const KEY = 'test-gateway-key';
const gateway = (o: Partial<GatewayOptions>) =>
  llmGateway({
    mode: 'live',
    apiKey: 'sk-test',
    gatewayKey: KEY,
    upstream: up.base,
    timeoutMs: 2000,
    maxTokensCap: 512,
    tenantKind: async () => null,
    freeChat: async () => false,
    ...o,
  });

let n = 0;
const request = (max_tokens = 200, text = `free chat message ${++n} ${Date.now()}`) => ({
  model: 'claude-sonnet-5-5',
  max_tokens,
  system: 'prompt_version: budget-test@1\nYou are a test.',
  messages: [{ role: 'user', content: text }],
});
const call = async (gw: ReturnType<typeof llmGateway>, body: unknown, headers: Record<string, string> = {}) =>
  await gw.request('/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': KEY, ...headers },
    body: JSON.stringify(body),
  });

/** What the gateway reserves for this request (it clamps max_tokens to the cap first). */
const worstFor = (body: ReturnType<typeof request>) =>
  worstCaseUsd(body.model, Buffer.byteLength(JSON.stringify(body), 'utf8'), Math.min(body.max_tokens, 512));

describe('LLM gateway budget', () => {
  it('lets exactly as many concurrent calls start as the cap can cover, at the boundary', async () => {
    up.mode = 'ok';
    up.hits = 0;
    const ledger = new MemoryLedger();
    const bodies = Array.from({ length: 12 }, () => request(500));
    const worst = Math.max(...bodies.map(worstFor));
    // Room for exactly three worst cases (and a bit), never a fourth.
    const cap = worst * 3.5;
    const gw = gateway({ ledger, dailyUsdCap: cap });
    const results = await Promise.all(bodies.map((b) => call(gw, b)));
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(3);
    expect(statuses.filter((s) => s === 429)).toHaveLength(9);
    expect(up.hits).toBe(3);
    // Settled to the provider's usage, far below the worst case.
    const settled = ledger.rows.filter((r) => r.status === 'ok');
    expect(settled).toHaveLength(3);
    for (const r of settled) expect(r.cost_usd).toBeCloseTo(costUsd('claude-sonnet-5-5', 1000, 100), 9);
    expect(await ledger.spentToday()).toBeLessThanOrEqual(cap);
    expect(ledger.rows.filter((r) => r.status === 'cap_reached')).toHaveLength(9);
  });

  it('never spends past the cap when calls keep arriving while others are in flight', async () => {
    up.mode = 'ok';
    up.hits = 0;
    const ledger = new MemoryLedger();
    const worst = worstFor(request(512));
    const gw = gateway({ ledger, dailyUsdCap: worst * 2 });
    const waves = await Promise.all(
      [0, 20, 40, 60, 80].map(
        (d) =>
          new Promise<number>((r) =>
            setTimeout(() => void call(gw, request(512)).then((x) => r(x.status)), d),
          ),
      ),
    );
    // Two fit; every later one was refused at reservation time, before any upstream request.
    expect(waves.filter((s) => s === 200)).toHaveLength(2);
    expect(up.hits).toBe(2);
  });

  it('counts a timed-out call at its worst case (the provider may have billed it)', async () => {
    up.mode = 'hang';
    up.hits = 0;
    const ledger = new MemoryLedger();
    const body = request(300);
    const gw = gateway({ ledger, dailyUsdCap: 10, timeoutMs: 400 });
    const res = await call(gw, body);
    expect(res.status).toBe(504);
    expect(up.hits).toBe(1);
    const row = ledger.rows.find((r) => r.mode === 'live');
    expect(row?.status).toBe('unknown');
    expect(row?.cost_usd).toBeCloseTo(worstFor(body), 9);
  });

  it('counts an unreadable or usage-less response at its worst case', async () => {
    for (const mode of ['garbage', 'no-usage', 'null-usage', 'empty-usage'] as const) {
      up.mode = mode;
      const ledger = new MemoryLedger();
      const body = request(300);
      await call(gateway({ ledger, dailyUsdCap: 10 }), body);
      const row = ledger.rows.find((r) => r.mode === 'live');
      expect(row?.status, mode).toBe('unknown');
      expect(row?.cost_usd, mode).toBeCloseTo(worstFor(body), 9);
    }
  });

  it('settles a definite refusal (4xx error) to zero cost, and keeps the worst case on a server error', async () => {
    up.mode = 'refused';
    let ledger = new MemoryLedger();
    const refused = await call(gateway({ ledger, dailyUsdCap: 10 }), request());
    expect(refused.status).toBe(400);
    let row = ledger.rows.find((r) => r.mode === 'live');
    expect(row?.status).toBe('error');
    expect(row?.cost_usd).toBe(0);
    // A 529 (or any 5xx) without usage may have been run: it counts in full.
    up.mode = 'error';
    ledger = new MemoryLedger();
    const body = request(300);
    const overloaded = await call(gateway({ ledger, dailyUsdCap: 10 }), body);
    expect(overloaded.status).toBe(529);
    row = ledger.rows.find((r) => r.mode === 'live');
    expect(row?.status).toBe('unknown');
    expect(row?.cost_usd).toBeCloseTo(worstFor(body), 9);
  });

  it('keeps the worst case when the settle write fails', async () => {
    up.mode = 'ok';
    const ledger = new MemoryLedger();
    ledger.failSettle = true;
    const body = request(300);
    expect((await call(gateway({ ledger, dailyUsdCap: 10 }), body)).status).toBe(200);
    const row = ledger.rows.find((r) => r.mode === 'live');
    expect(row?.status).toBe('reserved');
    expect(await ledger.spentToday()).toBeCloseTo(worstFor(body), 9);
  });

  it('makes no upstream call when the ledger cannot record a reservation', async () => {
    up.mode = 'ok';
    up.hits = 0;
    const broken: BudgetLedger = {
      log: async () => {},
      reserve: async () => {
        throw new Error('database down');
      },
      settle: async () => {},
      spentToday: async () => 0,
    };
    const res = await call(gateway({ ledger: broken, dailyUsdCap: 10 }), request());
    expect(res.status).toBe(503);
    expect(up.hits).toBe(0);
  });

  it('clamps max_tokens (and fills it in when missing) before pricing the worst case', async () => {
    up.mode = 'ok';
    const ledger = new MemoryLedger();
    const body = { ...request(), max_tokens: undefined };
    await call(gateway({ ledger, dailyUsdCap: 10, maxTokensCap: 64 }), body);
    expect(ledger.rows.find((r) => r.mode === 'live')?.status).toBe('ok');
  });
});

describe('LLM gateway hybrid mode: scenario traffic is replay only', () => {
  it('refuses an unrecorded turn of a recorded scenario conversation without going upstream', async () => {
    up.hits = 0;
    up.mode = 'ok';
    const ledger = new MemoryLedger();
    const gw = gateway({ mode: 'hybrid', ledger, dailyUsdCap: 10 });
    // Scenario 1's first customer message (a recorded conversation), at a turn nobody recorded.
    const first = "Hi, hot water system is leaking from the bottom. We're in Brunswick";
    const res = await call(gw, {
      model: 'claude-sonnet-5-5',
      max_tokens: 200,
      system: 'prompt_version: plumbing@1\nYou are Sam.',
      messages: [
        { role: 'user', content: first },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'a turn that was never recorded' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and another' },
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: 'and one more' },
      ],
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(
      /never sent to the live model/,
    );
    expect(up.hits).toBe(0);
    expect(ledger.rows.every((r) => r.mode === 'replay')).toBe(true);
  });

  it('treats any customer text from fixtures/scenarios.json as a scenario conversation', async () => {
    up.hits = 0;
    const gw = gateway({ mode: 'hybrid', ledger: new MemoryLedger(), dailyUsdCap: 10 });
    // Scenario 2 and 4 never reach the model (emergency script, opt-out), so they have no recordings.
    for (const text of [
      'flexi hose burst under the kitchen sink, water everywhere!!',
      'pls stop texting me mate',
    ])
      expect((await call(gw, request(200, text))).status, text).toBe(400);
    expect(up.hits).toBe(0);
  });

  it('goes live only for a conversation the console registered as a free chat', async () => {
    up.hits = 0;
    up.mode = 'ok';
    const registered = new Set<string>();
    const kinds: Record<string, string> = {
      'v-aaaaaaaaaaaaaaaa-1': 'scenario',
      'v-bbbbbbbbbbbbbbbb-1': 'chat',
    };
    const gw = gateway({
      mode: 'hybrid',
      ledger: new MemoryLedger(),
      dailyUsdCap: 10,
      tenantKind: async (t) => kinds[t] ?? null,
      freeChat: async (h) => registered.has(h),
    });
    // No provenance: replay only, whatever the tenant header says (and n8n's model node sends none).
    const bare = request();
    expect((await call(gw, bare)).status).toBe(400);
    expect((await call(gw, request(), { 'x-backburner-tenant': 'v-bbbbbbbbbbbbbbbb-1' })).status).toBe(400);
    expect(up.hits).toBe(0);
    // Registered by the console for a free chat: live, within the caps.
    const chat = request(200, 'hi, is anyone around to fix a tap?');
    registered.add(replayKeyFor(chat).conversation);
    expect((await call(gw, chat)).status).toBe(200);
    expect(up.hits).toBe(1);
    // A registered conversation sent under a tenant that is not a chat workspace stays on replay.
    expect((await call(gw, chat, { 'x-backburner-tenant': 'v-aaaaaaaaaaaaaaaa-1' })).status).toBe(400);
    expect(up.hits).toBe(1);
  });
});
