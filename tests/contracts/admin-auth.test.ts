// The sandbox admin routes need the ops token, and the sandbox only ever sends webhooks to n8n's webhook
// paths when hosted: being on the private network is not enough to pick a tenant, read or reset its mock
// state, or make the sandbox call something else.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { config } from '../../src/lib/config.js';
import { assertWebhookTarget, WEBHOOK_PATH } from '../../src/sandbox/vendors/deliver.js';
import {
  type AdminJobChange,
  type AdminState,
  app,
  call,
  newTenant,
  receiver,
  seedMocks,
  TOKENS,
} from './helpers.js';

const ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/state'],
  ['GET', '/requests'],
  ['GET', '/faults'],
  ['DELETE', '/faults'],
  ['GET', '/clock'],
  ['POST', '/clock', { now: '2026-11-28T10:00:00+11:00' }],
  ['POST', '/fault', { vendor: 'ghl', sequence: [500] }],
  ['POST', '/seed', { pack: 'stringybark-completed-job' }],
  ['POST', '/action', { action: 'clock', args: { now: null } }],
  ['POST', '/expect', { vendor: 'ghl', expect: { object: 'contact' } }],
  ['POST', '/sign', { vendor: 'ghl', path: 'ghl/inbound-message', payload: {} }],
  ['POST', '/deliver', { vendor: 'ghl', path: 'ghl/inbound-message', payload: {} }],
  ['POST', '/contacts', { phone: '+61491570156' }],
  ['POST', '/patch', { resource: 'job', uuid: 'x', fields: {} }],
  ['POST', '/limits', { vendor: 'ghl', name: 'burst', max: 1 }],
  ['PATCH', '/servicem8/job/458d4b03-e2f3-5dc2-a0c3-2c8725b71098', { status: 'Work Order' }],
  ['GET', '/servicem8/utilisation'],
  ['GET', '/packs'],
  ['DELETE', '/tenants/local'],
];

describe('sandbox admin routes', () => {
  it('refuse every request without the ops token, or with a wrong one', async () => {
    const t = newTenant();
    for (const [method, path, body] of ROUTES) {
      for (const token of ['', 'ops-wrong-token', `${config.opsToken}x`]) {
        const res = await call(t, '_admin', path, {
          method,
          ...(body ? { body } : {}),
          headers: { 'x-backburner-ops-token': token },
        });
        expect(res.status, `${method} ${path} with "${token}"`).toBe(401);
      }
    }
  });

  it('a refused reset leaves the tenant state alone', async () => {
    const t = newTenant();
    await seedMocks(t, 'stringybark-completed-job', { phone: '+61491570159' });
    const before = await call<AdminState>(t, '_admin', '/state?vendor=servicem8&object=job');
    await call(t, '_admin', `/tenants/${t}`, { method: 'DELETE', headers: { 'x-backburner-ops-token': '' } });
    expect((await call<AdminState>(t, '_admin', '/state?vendor=servicem8&object=job')).json.state).toEqual(
      before.json.state,
    );
  });

  it('answer with the token', async () => {
    const res = await call(newTenant(), '_admin', '/packs');
    expect(res.status).toBe(200);
  });
});

describe('webhook targets', () => {
  it('accepts plain webhook paths and refuses traversal and encoded tricks', () => {
    for (const ok of [
      'ghl/inbound-message',
      'servicem8/job-updated',
      'ops/outbox-drain',
      'retell/call-analyzed',
    ])
      expect(WEBHOOK_PATH.test(ok), ok).toBe(true);
    for (const bad of [
      '../rest/login',
      'ghl/../../rest/login',
      'ghl/%2e%2e/rest',
      '/ghl/inbound-message',
      'ghl//inbound',
      'ghl/inbound-message?x=1',
      'GHL/Inbound',
      'ghl/inbound message',
      '',
    ])
      expect(WEBHOOK_PATH.test(bad), bad).toBe(false);
  });

  it('/deliver refuses a path outside the webhook tree', async () => {
    for (const path of ['../rest/login', 'ghl/%2e%2e/x', 'webhook-test/../../healthz']) {
      const res = await call(newTenant(), '_admin', '/deliver', {
        body: { vendor: 'ghl', path, payload: {} },
      });
      expect(res.status, path).toBe(400);
    }
  });

  it('hosted: only n8n webhook URLs; local: any http(s) URL (the tests stand in for n8n)', () => {
    const n8n = new URL(config.n8nPublicUrl).origin;
    expect(() => assertWebhookTarget(`${n8n}/webhook/servicem8/job-updated?token=abc`, true)).not.toThrow();
    for (const bad of [
      'http://169.254.169.254/latest/meta-data/',
      'http://backburner-db.internal:5432/',
      `${n8n}/rest/login`,
      `${n8n}/webhook/../rest/login`,
      `${n8n}/webhook/%2e%2e/rest/login`,
      `http://user:pass@${new URL(n8n).host}/webhook/ghl/inbound-message`,
      `${n8n}/webhook-test/ghl/inbound-message`,
      'file:///etc/passwd',
      'not a url',
    ])
      expect(() => assertWebhookTarget(bad, true), bad).toThrow();
    expect(() => assertWebhookTarget('http://127.0.0.1:9/webhook/x', false)).not.toThrow();
    expect(() => assertWebhookTarget('file:///etc/passwd', false)).toThrow();
  });
});

describe('ServiceM8 thin webhooks when hosted', () => {
  let hook: Awaited<ReturnType<typeof receiver>>;
  const saved = { hosted: config.hosted };
  beforeAll(async () => {
    hook = await receiver();
    config.hosted = true;
  });
  afterAll(async () => {
    config.hosted = saved.hosted;
    await hook?.close();
  });

  it('never call a subscriber URL that is not an n8n webhook path', async () => {
    const t = newTenant();
    await seedMocks(t, 'stringybark-completed-job', { phone: '+61491570159' });
    const sub = await app.request('/servicem8/webhook_subscriptions/object', {
      method: 'POST',
      headers: {
        'x-backburner-tenant': t,
        'x-api-key': TOKENS.servicem8,
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        object: 'job',
        fields: 'status',
        callback_url: `${hook.base}/internal/anything`,
      }).toString(),
    });
    expect(sub.status).toBe(200);
    const res = await call<AdminJobChange>(
      t,
      '_admin',
      '/servicem8/job/458d4b03-e2f3-5dc2-a0c3-2c8725b71098',
      {
        method: 'PATCH',
        body: { status: 'Work Order' },
      },
    );
    expect(res.json.webhooks).toEqual([{ callback_url: `${hook.base}/internal/anything`, status: 0 }]);
    await new Promise((r) => setTimeout(r, 200));
    expect(hook.received).toHaveLength(0);
  });
});
