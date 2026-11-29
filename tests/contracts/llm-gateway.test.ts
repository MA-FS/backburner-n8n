// The sandbox LLM gateway speaks the Messages API error shapes: unknown replay keys fail fast (400), and
// injected faults (rate limit, overloaded) come back as Anthropic errors with Retry-After when asked.
import { describe, expect, it } from 'vitest';
import { config } from '../../src/lib/config.js';
import { llmGateway } from '../../src/sandbox/llm/gateway.js';
import { admin, newTenant } from './helpers.js';

const gw = llmGateway();
const ops = { 'x-backburner-ops-token': config.opsToken };
const body = (text: string) => ({
  model: 'claude-sonnet-5-5',
  max_tokens: 200,
  system: 'prompt_version: contract-test@1\nYou are a test.',
  messages: [{ role: 'user', content: text }],
});
const send = (text: string, headers: Record<string, string> = {}) =>
  gw.request('/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': config.llm.gatewayKey, ...headers },
    body: JSON.stringify(body(text)),
  });

describe('LLM gateway (replay mode)', () => {
  it('fails loudly with 400 invalid_request_error for an unrecorded request, naming the key', async () => {
    const res = await send(`unrecorded ${Date.now()}`);
    expect(res.status).toBe(400);
    const json = (await res.json()) as { type: string; error: { type: string; message: string } };
    expect(json.type).toBe('error');
    expect(json.error.type).toBe('invalid_request_error');
    expect(json.error.message).toMatch(/contract-test@1\/[0-9a-f]{12}\/t1\/s0/);
  }, 15_000);

  it('lists recordings with their keys and files', async () => {
    const res = await gw.request('/_recordings', { headers: ops });
    const json = (await res.json()) as { count: number; recordings: Array<{ key: string; file: string }> };
    expect(json.count).toBeGreaterThanOrEqual(2);
    expect(json.recordings.find((r) => r.file.startsWith('platform-check/'))?.key).toMatch(
      /^platform-check@0\//,
    );
  });

  it('plays an armed fault sequence (429 with Retry-After, then 529 overloaded), then resumes', async () => {
    await admin(newTenant(), '/fault', {
      body: { vendor: 'anthropic', route: 'POST /v1/messages', sequence: [429, 529], retry_after_s: 3 },
    });
    const a = await send('fault test');
    expect(a.status).toBe(429);
    expect(a.headers.get('retry-after')).toBe('3');
    expect(await a.json()).toMatchObject({ type: 'error', error: { type: 'rate_limit_error' } });
    const b = await send('fault test');
    expect(b.status).toBe(529);
    expect(await b.json()).toMatchObject({ error: { type: 'overloaded_error' } });
    expect((await send('fault test')).status).toBe(400);
  }, 15_000);

  it('honours X-Sandbox-Fault on a single request', async () => {
    const res = await send('header fault', { 'x-sandbox-fault': '500' });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ error: { type: 'api_error' } });
  }, 15_000);

  it('refuses callers without the gateway key, and management routes without the ops token', async () => {
    expect((await send('no key', { 'x-api-key': '' })).status).toBe(401);
    expect((await send('wrong key', { 'x-api-key': 'not-the-key' })).status).toBe(401);
    for (const [method, path] of [
      ['GET', '/_recordings'],
      ['GET', '/_debug/requests'],
      ['POST', '/_debug/reload'],
    ] as const) {
      expect((await gw.request(path, { method })).status, `${method} ${path}`).toBe(401);
      expect((await gw.request(path, { method, headers: { 'x-backburner-ops-token': 'nope' } })).status).toBe(
        401,
      );
    }
  });

  it('switches the request-body debug log off when hosted', async () => {
    const hosted = llmGateway({ hosted: true });
    expect((await hosted.request('/_debug/requests', { headers: ops })).status).toBe(404);
    expect((await gw.request('/_debug/requests', { headers: ops })).status).toBe(200);
  });
});
