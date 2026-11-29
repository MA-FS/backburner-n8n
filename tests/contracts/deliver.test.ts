// Signed delivery to n8n (a local receiver stands in for it): signatures verify against the public URL,
// vendor side effects are applied, and scenario mock assertions evaluate.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { RetellCallAnalyzed } from '../../contracts/vendors.js';
import { config } from '../../src/lib/config.js';
import { getTenant, table } from '../../src/sandbox/vendors/core.js';
import type { DeliverResult } from '../../src/sandbox/vendors/deliver.js';
import { verifyGhl, verifyRetell, verifyServicem8, verifyTwilio } from '../../src/sandbox/vendors/signing.js';
import {
  type AdminExpectation,
  admin,
  call,
  ghl,
  newTenant,
  receiver,
  seedMocks,
  TOKENS,
} from './helpers.js';

/** Admin POST /sign: the signed request the sandbox would send. */
type SignedRequest = { signed_url: string; headers: Record<string, string> };
/** Twilio's error body. */
type TwilioError = { code: number; message: string };
/** Retell's get-call reply: the call object its call_analyzed webhook carries. */
type RetellCall = z.infer<typeof RetellCallAnalyzed>['call'];
/** A ServiceM8 job record; amounts are decimal strings. */
type Sm8Job = { total_invoice_amount: string };

let hook: Awaited<ReturnType<typeof receiver>>;
const PUBLIC = 'http://localhost:5999';
beforeAll(async () => {
  hook = await receiver();
  Object.assign(config, { n8nPublicUrl: PUBLIC, n8nUrl: hook.base });
});
afterAll(() => hook?.close());
const last = () => hook.received.at(-1);

describe('POST /vendors/_admin/deliver', () => {
  it('GHL: signs the raw body with Ed25519 and forwards the public host', async () => {
    const t = newTenant();
    const res = await admin(t, '/deliver', {
      body: { vendor: 'ghl', path: 'ghl/inbound-message', fixture: 'ghl/inbound-sms.json' },
    });
    expect(res.json).toMatchObject({ status: 200, url: `${PUBLIC}/webhook/ghl/inbound-message` });
    const r = last();
    expect(r?.url).toBe('/webhook/ghl/inbound-message');
    expect(r?.headers['x-forwarded-host']).toBe('localhost:5999');
    expect(r?.headers['x-backburner-tenant']).toBe(t);
    expect(verifyGhl(r?.body ?? '', String(r?.headers['x-ghl-signature']))).toBe(true);
    expect(JSON.parse(r?.body ?? '{}').messageId).toMatch(new RegExp(`^${t}-fixture-sms-\\d+$`));
  });

  it('re-sends exact bytes with raw, and tamper breaks the signature', async () => {
    const t = newTenant();
    const first = await admin<DeliverResult>(t, '/deliver', {
      body: { vendor: 'ghl', path: 'ghl/inbound-message', fixture: 'ghl/inbound-sms.json' },
    });
    await admin(t, '/deliver', { body: { vendor: 'ghl', path: 'ghl/inbound-message', raw: first.json.raw } });
    expect(last()?.body).toBe(first.json.raw);
    await admin(t, '/deliver', {
      body: { vendor: 'ghl', path: 'ghl/inbound-message', raw: first.json.raw, tamper: true },
    });
    expect(verifyGhl(last()?.body ?? '', String(last()?.headers['x-ghl-signature']))).toBe(false);
  });

  it('Twilio: form body signed over the public URL; an inbound STOP makes the next send fail with 21610', async () => {
    const t = newTenant();
    await admin(t, '/deliver', {
      body: { vendor: 'twilio', path: 'twilio/inbound-sms', fixture: 'twilio/inbound-stop.form' },
    });
    const r = last();
    expect(r?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(r?.body ?? '');
    expect(params.get('Body')).toBe('STOP');
    expect(params.get('MessageSid')).toMatch(/^SM[0-9a-f]{32}$/);
    expect(params.get('SmsSid')).toBe(params.get('MessageSid'));
    expect(
      verifyTwilio(
        'twilio-local-auth-token',
        `${PUBLIC}/webhook/twilio/inbound-sms`,
        params,
        String(r?.headers['x-twilio-signature']),
      ),
    ).toBe(true);
    const send = await call<TwilioError>(
      t,
      'twilio',
      '/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json',
      {
        form: { To: '+61491572665', From: '+61491570110', Body: 'Your recall is due' },
        headers: { authorization: TOKENS.twilio },
      },
    );
    expect(send.status).toBe(400);
    expect(send.json.code).toBe(21610);
  });

  it('Retell: signs body + timestamp and records the call for get-call', async () => {
    const t = newTenant();
    await admin(t, '/deliver', {
      body: { vendor: 'retell', path: 'retell/call-analyzed', fixture: 'retell/call-analyzed.json' },
    });
    const r = last();
    expect(
      verifyRetell('retell-local-api-key', r?.body ?? '', String(r?.headers['x-retell-signature'])).valid,
    ).toBe(true);
    const got = await call<RetellCall>(t, 'retell', `/v2/get-call/retell-${t}-s8-call`, {
      headers: { authorization: TOKENS.retell },
    });
    expect(got.json.call_analysis.custom_analysis_data).toMatchObject({
      suburb: 'Thornbury',
      owner_or_tenant: 'tenant',
    });
  });

  it('ServiceM8: unsigned, with the client secret token on the callback URL', async () => {
    const t = newTenant();
    const res = await admin<DeliverResult>(t, '/deliver', {
      body: {
        vendor: 'servicem8',
        path: 'servicem8/job-updated',
        fixture: 'servicem8/job-completed-webhook.json',
      },
    });
    expect(res.json.signed_url).toBe(
      `${PUBLIC}/webhook/servicem8/job-updated?token=servicem8-local-webhook-secret`,
    );
    expect(last()?.url).toBe('/webhook/servicem8/job-updated?token=servicem8-local-webhook-secret');
    expect(verifyServicem8('servicem8-local-webhook-secret', `${PUBLIC}${last()?.url}`)).toBe(true);
  });

  it('/sign returns the headers without sending', async () => {
    const before = hook.received.length;
    const res = await admin<SignedRequest>(newTenant(), '/sign', {
      body: { vendor: 'ghl', path: 'ghl/inbound-message', payload: { a: 1 } },
    });
    expect(res.json.headers['x-ghl-signature']).toBeTruthy();
    expect(hook.received.length).toBe(before);
  });
});

describe('scenario mock assertions', () => {
  it('s5: the opportunity is won with the invoiced amount ("from_invoice")', async () => {
    const t = newTenant();
    await seedMocks(t, 'stringybark-completed-job', { phone: '+61491570159' });
    const expectation = {
      vendor: 'ghl',
      expect: { object: 'opportunity', status: 'won', monetaryValue: 'from_invoice' },
    };
    expect((await admin<AdminExpectation>(t, '/expect', { body: expectation })).json.ok).toBe(false);
    const job = await call<Sm8Job>(t, 'servicem8', '/api_1.0/job/458d4b03-e2f3-5dc2-a0c3-2c8725b71098.json', {
      headers: { 'x-api-key': TOKENS.servicem8 },
    });
    await ghl(t, '/opportunities/ghl-opp-570159', {
      method: 'PUT',
      body: { monetaryValue: Number(job.json.total_invoice_amount), status: 'won' },
    });
    expect((await admin(t, '/expect', { body: expectation })).json).toMatchObject({ ok: true, count: 1 });
  });

  it('tenant reset drops the state', async () => {
    const t = newTenant();
    await ghl(t, '/contacts/upsert', { body: { locationId: 'loc-stringybark-demo', phone: '+61491579212' } });
    expect((await call(t, '_admin', `/tenants/${t}`, { method: 'DELETE' })).json).toEqual({
      ok: true,
      existed: true,
    });
    expect([...table(getTenant(t), 'ghl', 'contact').values()].some((c) => c.phone === '+61491579212')).toBe(
      false,
    );
  });
});
