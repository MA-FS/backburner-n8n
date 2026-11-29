// Hosted-mode guards that need no database: the process refuses to start with unsafe settings, every
// response carries the security headers, bodies are capped before parsing, live feeds are bounded, the
// picker holds visitors back while n8n warms up, and the client address comes from the proxy header.
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { consoleApp, notFound, securityHeaders } from '../../src/console/app.js';
import { forgetTenantState, heldTenants } from '../../src/console/lifecycle.js';
import { phoneTenants, recordSent } from '../../src/console/phone.js';
import { scenarios } from '../../src/console/scenarios/catalog.js';
import { hostedProblems, settings } from '../../src/console/settings.js';
import { closeStreamsFor, openStream, openStreamCount } from '../../src/console/streams.js';
import { picker, warmupSecondsLeft } from '../../src/console/views/page.js';
import { clientAddress, hashAddress } from '../../src/console/visitor.js';
import { setWarmupStateForTests, warmupStatus, warmupTick } from '../../src/console/warmup.js';
import { config, hostedConfigProblems, LOCAL_GATEWAY_KEY, LOCAL_OPS_TOKEN } from '../../src/lib/config.js';

const strong = 'x'.repeat(40);
const hostedConfig = (over: Partial<typeof config> = {}) => ({
  ...config,
  hosted: true,
  role: 'sandbox' as const,
  opsToken: strong,
  databaseUrl: 'postgres://app:secret@db.internal:5432/app',
  llm: { ...config.llm, gatewayKey: strong, mode: 'hybrid' as const },
  ...over,
});
const hostedSettings = (over: Partial<typeof settings> = {}) => ({
  ...settings,
  publicDemo: true,
  cookieSecure: true,
  clientIpHeader: 'fly-client-ip',
  session: { ...settings.session, maxConcurrent: 25, createPerClient: 8, scenarioStarts: 12 },
  ...over,
});

describe('hosted configuration is fail-closed', () => {
  it('accepts a complete hosted configuration', () => {
    expect(hostedConfigProblems(hostedConfig())).toEqual([]);
    const c = hostedConfig({ role: 'console' });
    expect(hostedProblems(hostedSettings(), { sessionSecret: strong }, c)).toEqual([]);
  });

  it('refuses the public local secrets, short secrets and a local database', () => {
    expect(hostedConfigProblems(hostedConfig({ opsToken: LOCAL_OPS_TOKEN })).join()).toMatch(
      /OPS_WEBHOOK_TOKEN/,
    );
    expect(hostedConfigProblems(hostedConfig({ opsToken: 'short' })).join()).toMatch(/OPS_WEBHOOK_TOKEN/);
    expect(
      hostedConfigProblems(hostedConfig({ llm: { ...config.llm, gatewayKey: LOCAL_GATEWAY_KEY } })).join(),
    ).toMatch(/LLM_GATEWAY_KEY/);
    expect(hostedConfigProblems(hostedConfig({ databaseUrl: config.databaseUrl })).join()).toMatch(
      /DATABASE_URL/,
    );
    expect(
      hostedConfigProblems(
        hostedConfig({ llm: { ...config.llm, gatewayKey: strong, mode: 'record' } }),
      ).join(),
    ).toMatch(/record/);
    // The console holds no gateway key.
    expect(
      hostedConfigProblems(
        hostedConfig({ role: 'console', llm: { ...config.llm, gatewayKey: LOCAL_GATEWAY_KEY } }),
      ),
    ).toEqual([]);
  });

  it('refuses an insecure cookie, a missing session secret, no proxy address header and unbounded caps', () => {
    const c = hostedConfig({ role: 'console' });
    const p = (s: Partial<typeof settings>, secret = strong) =>
      hostedProblems(hostedSettings(s), { sessionSecret: secret }, c).join();
    expect(p({ cookieSecure: false })).toMatch(/SESSION_COOKIE_SECURE/);
    expect(p({}, '')).toMatch(/SESSION_SECRET/);
    expect(p({ clientIpHeader: '' })).toMatch(/CLIENT_IP_HEADER/);
    expect(p({ session: { ...settings.session, maxConcurrent: 0 } })).toMatch(/MAX_CONCURRENT_SESSIONS/);
    expect(
      p({ session: { ...settings.session, maxConcurrent: 25, createPerClient: 0, scenarioStarts: 12 } }),
    ).toMatch(/SESSIONS_PER_CLIENT/);
    expect(
      p({ session: { ...settings.session, maxConcurrent: 25, createPerClient: 8, scenarioStarts: 0 } }),
    ).toMatch(/SCENARIO_STARTS_PER_WINDOW/);
  });

  it('is not applied to a sandbox-only process, which serves no console', () => {
    const c = hostedConfig({ role: 'sandbox' });
    expect(hostedProblems(hostedSettings({ cookieSecure: false }), { sessionSecret: '' }, c)).toEqual([]);
  });

  it('is not applied locally', () => {
    expect(hostedConfigProblems({ ...config, hosted: false })).toEqual([]);
    expect(hostedProblems({ ...settings, publicDemo: false }, { sessionSecret: '' })).toEqual([]);
  });
});

describe('console responses', () => {
  const app = new Hono();
  app.use('*', securityHeaders());
  app.get('/healthz', (c) => c.json({ ok: true }));
  app.route('/', consoleApp());
  const saved = settings.publicDemo;
  afterEach(() => {
    settings.publicDemo = saved;
  });

  it('carry the security headers on pages, assets, the health check and 404s', async () => {
    settings.publicDemo = true;
    for (const path of ['/assets/console.css', '/healthz', '/no-such-page', '/workflows']) {
      const res = await app.request(path);
      const h = res.headers;
      expect(h.get('content-security-policy'), path).toMatch(/frame-ancestors 'none'/);
      expect(h.get('content-security-policy'), path).toMatch(/object-src 'none'/);
      expect(h.get('x-content-type-options'), path).toBe('nosniff');
      expect(h.get('x-frame-options'), path).toBe('DENY');
      expect(h.get('referrer-policy'), path).toBe('same-origin');
      expect(h.get('strict-transport-security'), path).toMatch(/max-age=31536000/);
    }
  });

  it('send no HSTS from a local (plain http) console', async () => {
    settings.publicDemo = false;
    expect((await app.request('/assets/console.css')).headers.get('strict-transport-security')).toBeNull();
  });

  it('refuse an oversized body before any handler parses it', async () => {
    const big = `text=${'a'.repeat(settings.maxBodyBytes + 1)}`;
    const res = await app.request('/chat', {
      method: 'POST',
      headers: { 'hx-request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
      body: big,
    });
    expect(res.status).toBe(413);
  });
});

describe('live feed bookkeeping', () => {
  it('keeps at most N feeds per session (closing the oldest), refuses past the total, closes on sweep', () => {
    const closed: string[] = [];
    const reasons: string[] = [];
    const limits = { perSession: 2, total: 4 };
    // Each feed releases itself once it has finished closing, as the SSE handler does.
    const releases = new Map<string, (() => void) | undefined>();
    const feed = (sid: string, tid: string, name: string) => {
      releases.set(
        name,
        openStream(
          sid,
          tid,
          (r) => {
            closed.push(name);
            reasons.push(r);
            releases.get(name)?.();
          },
          limits,
        ),
      );
      return releases.get(name);
    };
    feed('sa', 'ta', 'a');
    feed('sa', 'ta', 'b');
    feed('sa', 'ta', 'c');
    expect(closed).toEqual(['a']);
    expect(reasons).toEqual(['superseded']);
    expect(openStreamCount('sa')).toBe(2);
    feed('sb', 'tb', 'd');
    feed('sc', 'tc', 'e');
    expect(feed('sd', 'td', 'f')).toBeUndefined();
    expect(closeStreamsFor(['ta', 'tb', 'tc'])).toBe(4);
    expect(closed).toEqual(['a', 'b', 'c', 'd', 'e']);
    expect(reasons).toEqual(['superseded', 'ended', 'ended', 'ended', 'ended']);
    expect(openStreamCount()).toBe(0);
    releases.get('a')?.(); // releasing an already closed feed is harmless
  });

  it('counts an evicted feed until it has actually closed', () => {
    const limits = { perSession: 1, total: 2 };
    let releaseOld: (() => void) | undefined;
    releaseOld = openStream('se', 'te', () => {}, limits); // told to close, still writing its last event
    const releaseNew = openStream('se', 'te', () => {}, limits);
    expect(openStreamCount('se')).toBe(1); // the session's live feed
    expect(openStreamCount()).toBe(2); // both sockets are still open
    expect(openStream('sf', 'tf', () => {}, limits)).toBeUndefined(); // so the total is reached
    releaseOld?.();
    releaseOld = undefined;
    const third = openStream('sf', 'tf', () => {}, limits);
    expect(third).toBeDefined();
    releaseNew?.();
    third?.();
    expect(openStreamCount()).toBe(0);
  });

  it('forgets everything held for a tenant', () => {
    recordSent('v-gone0000000000000-1', { key: 'k', at: Date.now(), kind: 'sms', body: 'hi' });
    openStream('gone000000000000', 'v-gone0000000000000-1', () => {}, { perSession: 3, total: 10 });
    expect(heldTenants()).toContain('v-gone0000000000000-1');
    forgetTenantState(['v-gone0000000000000-1']);
    expect(heldTenants()).not.toContain('v-gone0000000000000-1');
    expect(phoneTenants()).not.toContain('v-gone0000000000000-1');
  });
});

describe('warm-up watcher', () => {
  it('a warm-up that throws holds visitors back and runs again on the next tick', async () => {
    setWarmupStateForTests({ started: true, up: false });
    let runs = 0;
    const deps = {
      healthy: async () => true,
      settleMs: 0,
      run: async () => {
        runs += 1;
        if (runs === 1) throw new Error('sandbox went away');
        return { passed: 8, total: 8, seconds: 1 };
      },
    };
    await warmupTick(deps);
    expect(runs).toBe(1);
    expect(warmupStatus().state).toBe('waiting_for_n8n');
    await warmupTick(deps);
    expect(runs).toBe(2);
    expect(warmupStatus().state).toBe('ready');
    setWarmupStateForTests({ started: false });
  });
});

describe('warm-up state on the page', () => {
  it('disables every scenario button with a countdown while n8n warms up, and polls until ready', () => {
    const startedAt = Date.now() - 20_000;
    const out = picker({
      scenarios: scenarios(),
      warmup: { state: 'warming', startedAt, expectedMs: 78_000 },
    }).value;
    expect(out.match(/<button class="scn[^"]*"[^>]*disabled/g)).toHaveLength(8);
    expect(out).toContain('hx-get="/panes/picker" hx-trigger="every 3s"');
    expect(out).toMatch(/Getting the workflows ready/);
    expect(out).toMatch(/About 5\d s/);
    expect(warmupSecondsLeft({ state: 'warming', startedAt: Date.now() - 500_000, expectedMs: 1000 })).toBe(
      5,
    );
  });

  it('says n8n is starting when it is not up yet', () => {
    const out = picker({ scenarios: scenarios(), warmup: { state: 'waiting_for_n8n' } }).value;
    expect(out).toMatch(/Starting the workflow engine/);
    expect(out.match(/disabled aria-disabled/g)).toHaveLength(8);
  });

  it('is a plain picker once ready (no polling, nothing disabled)', () => {
    const out = picker({ scenarios: scenarios(), warmup: { state: 'ready' } }).value;
    expect(out).not.toMatch(/ disabled[ >]/);
    expect(out).not.toContain('every 3s');
    expect(out.match(/hx-post="\/scenarios\/s[1-8]-/g)).toHaveLength(8);
  });
});

describe('client address for rate limiting', () => {
  const saved = settings.clientIpHeader;
  afterEach(() => {
    settings.clientIpHeader = saved;
  });
  const app = new Hono();
  app.get('/ip', (c) => c.text(String(clientAddress(c))));
  const ip = async (headers: Record<string, string>) => (await app.request('/ip', { headers })).text();

  it('reads only the configured proxy header, and groups IPv6 by /64', async () => {
    settings.clientIpHeader = 'fly-client-ip';
    expect(await ip({ 'fly-client-ip': '203.0.113.7', 'x-forwarded-for': '198.51.100.1' })).toBe(
      '203.0.113.7',
    );
    expect(await ip({ 'fly-client-ip': '2001:db8:1:2:aaaa:bbbb:cccc:dddd' })).toBe('2001:db8:1:2::/64');
    expect(await ip({ 'fly-client-ip': '2001:db8:1:2::9' })).toBe('2001:db8:1:2::/64');
    expect(await ip({ 'fly-client-ip': '2001:db8::1' })).toBe('2001:db8:0:0::/64');
    expect(await ip({ 'fly-client-ip': '::ffff:203.0.113.7' })).toBe('203.0.113.7');
    // A spoofed X-Forwarded-For alone is never used.
    expect(await ip({ 'x-forwarded-for': '198.51.100.1' })).toBe('null');
  });

  it('hashes the address with the session secret (no raw addresses stored)', () => {
    const h = hashAddress('203.0.113.7');
    expect(h).toMatch(/^[0-9a-f]{32}$/);
    expect(h).not.toContain('203');
    expect(hashAddress(null)).toBeNull();
  });
});

describe('unknown paths', () => {
  const app = new Hono();
  app.use('*', securityHeaders());
  app.notFound(notFound);

  it('show a browser a page that leads back to the demo, still as a 404', async () => {
    const res = await app.request('/no-such-page', {
      headers: { accept: 'text/html' },
    });
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).toContain('<title>Backburner · not found</title>');
    expect(body).toContain('href="/"');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('answer anything else with a plain 404 that says nothing about what runs behind', async () => {
    const res = await app.request('/rest/login', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe('404 Not Found');
  });
});
