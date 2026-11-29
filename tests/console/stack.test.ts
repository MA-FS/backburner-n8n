// End-to-end checks of the console against a running stack. Skipped unless CONSOLE_URL is set:
//   CONSOLE_URL=http://127.0.0.1:3000 npx vitest run tests/console/stack.test.ts
// Two browser-like sessions run scenarios at the same time; each must only ever see its own tenant.
import { describe, expect, it } from 'vitest';
import { Visitor } from '../e2e/visitor.js';

const base = process.env.CONSOLE_URL?.replace(/\/$/, '');

describe.skipIf(!base)('console against a running stack', () => {
  it('gives two visitors separate tenants and never mixes their events', async () => {
    const a = new Visitor(base as string);
    const b = new Visitor(base as string);
    await a.open();
    await b.open();
    const [ta, tb] = await Promise.all([
      a.click('s2-burst-pipe-emergency'),
      b.click('s7-double-text-injection'),
    ]);
    expect(ta).toMatch(/^v-[a-z0-9]{16}-[0-9a-z]+$/);
    expect(tb).toMatch(/^v-[a-z0-9]{16}-[0-9a-z]+$/);
    expect(ta).not.toBe(tb);
    const [evA, evB] = await Promise.all([a.collect(ta, 6000), b.collect(tb, 6000)]);
    expect(evA.length).toBeGreaterThan(1);
    expect(evB.length).toBeGreaterThan(1);
    expect(evA.every((e) => e.tenant_id === ta)).toBe(true);
    expect(evB.every((e) => e.tenant_id === tb)).toBe(true);
    expect(evA.map((e) => e.type)).toContain('scenario.started');
    expect(evA.map((e) => e.type)).toContain('inbound.received');
    // s7 sends three texts in 2.6 s; all three reach the inbound workflow.
    expect(evB.filter((e) => e.type === 'inbound.received').length).toBe(3);
  }, 30_000);

  it('refuses another session’s stream and starts each run on a clean slate', async () => {
    const a = new Visitor(base as string);
    const b = new Visitor(base as string);
    await a.open();
    const ta = await a.click('s2-burst-pipe-emergency');
    await b.open();
    const res = await b.request(`/events/stream?w=${ta}`);
    const text = await res.text();
    expect(text).toContain('event: workspace_changed');
    expect(text).not.toContain('event: trace');
    await new Promise((r) => setTimeout(r, 3500));
    const ta2 = await a.click('s2-burst-pipe-emergency');
    expect(ta2).not.toBe(ta);
  }, 30_000);

  it('rejects cross-site posts and unknown scenarios', async () => {
    const v = new Visitor(base as string);
    await v.open();
    expect((await v.request('/scenarios/s1-missed-call-booking/run', { method: 'POST' })).status).toBe(400);
    expect(
      (await v.request('/chat', { method: 'POST', body: new URLSearchParams({ text: 'hi' }) })).status,
    ).toBe(400);
    expect(
      (await v.request('/scenarios/s9-nope/run', { method: 'POST', headers: { 'hx-request': 'true' } }))
        .status,
    ).toBe(404);
  });

  it('serves read-only canvases for contract workflows only', async () => {
    const v = new Visitor(base as string);
    const page = await (await v.request('/workflows/sub-send-sms')).text();
    expect(page).toContain('<n8n-demo');
    expect((await v.request('/workflows/sub-send-sms.json')).status).toBe(200);
    expect((await v.request('/workflows/..%2Fpackage.json')).status).toBe(404);
  });
});
