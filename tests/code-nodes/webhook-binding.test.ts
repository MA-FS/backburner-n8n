import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SignatureScheme, VerifySignatureOutput } from '../../contracts/workflows.js';
import { readWorkflows } from '../../n8n/tools/workflow-json.js';
import {
  bindWebhook,
  leadFormSignature,
  retellSignature,
  twilioSignature,
  type WebhookClient,
} from '../../src/code-nodes/signatures.js';
import { runCodeNode } from '../support/code-node.js';

type SchemeInput = { value: { scheme: string } };

const fixture = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../fixtures/keys/ghl-webhook-ed25519.json'), 'utf8'),
);
const FIXTURE_KEY = fixture.spki_der_base64 as string;
const signFixture = (raw: string) =>
  sign(null, Buffer.from(raw), createPrivateKey({ key: fixture.jwk, format: 'jwk' })).toString('base64');
const real = generateKeyPairSync('ed25519');
const REAL_KEY = real.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const signReal = (raw: string) => sign(null, Buffer.from(raw), real.privateKey).toString('base64');

const now = Date.parse('2026-12-01T00:00:00Z');
const client = (over: Partial<WebhookClient>): WebhookClient => ({
  client_id: 'stringybark-plumbing',
  secrets: { twilio_auth_token: 'tok-a', retell_api_key: 'retell-a', lead_form_secret: 'form-a' },
  ghl_public_key: null,
  ghl_location_id: 'loc-a',
  sms_number: '+61491570006',
  twilio_account_sid: 'AC-a',
  retell_agent_id: 'agent-a',
  hubspot_portal_id: null,
  sandbox: false,
  ...over,
});
const bind = (
  scheme: string,
  raw: string,
  headers: Record<string, string>,
  clients: WebhookClient[],
  extra = {},
) =>
  bindWebhook({
    scheme,
    raw,
    headers,
    url: 'https://n8n.example/webhook/x',
    clients,
    tenantKind: 'local',
    nowMs: now,
    fixtureGhlKey: FIXTURE_KEY,
    ...extra,
  });

describe('bindWebhook: GHL', () => {
  const raw = JSON.stringify({ type: 'InboundMessage', locationId: 'loc-a', messageId: 'm1' });
  it('accepts the fixture key only for a sandbox client', () => {
    const sig = { 'x-ghl-signature': signFixture(raw) };
    expect(bind('ghl-ed25519', raw, sig, [client({ ghl_public_key: REAL_KEY })])).toMatchObject({
      valid: false,
    });
    expect(bind('ghl-ed25519', raw, sig, [client({ sandbox: true })])).toMatchObject({
      valid: true,
      client_id: 'stringybark-plumbing',
    });
  });
  it("verifies with the client's configured key and binds the signed locationId to that client", () => {
    const sig = { 'x-ghl-signature': signReal(raw) };
    const out = bind('ghl-ed25519', raw, sig, [
      client({ ghl_public_key: REAL_KEY }),
      client({ client_id: 'other', ghl_location_id: 'loc-b' }),
    ]);
    expect(out).toMatchObject({ valid: true, client_id: 'stringybark-plumbing', account: 'loc-a' });
  });
  it('rejects a location no client in the tenant owns', () => {
    const other = JSON.stringify({ type: 'InboundMessage', locationId: 'loc-z', messageId: 'm1' });
    expect(
      bind('ghl-ed25519', other, { 'x-ghl-signature': signReal(other) }, [
        client({ ghl_public_key: REAL_KEY }),
      ]),
    ).toMatchObject({
      valid: false,
      reason: 'no client is configured for this vendor account',
    });
  });
  it('honours a tenant header only for sandbox clients', () => {
    const sig = { 'x-ghl-signature': signReal(raw) };
    expect(
      bind('ghl-ed25519', raw, sig, [client({ ghl_public_key: REAL_KEY })], { tenantKind: 'visitor' }),
    ).toMatchObject({
      valid: false,
      reason: 'tenant header is only honoured for sandbox clients',
    });
    expect(
      bind('ghl-ed25519', raw, sig, [client({ ghl_public_key: REAL_KEY, sandbox: true })], {
        tenantKind: 'visitor',
      }),
    ).toMatchObject({ valid: true });
  });
});

describe('bindWebhook: Twilio', () => {
  const url = 'https://n8n.example/webhook/x';
  const form = (p: Record<string, string>) => new URLSearchParams(p).toString();
  const headers = (p: Record<string, string>, token: string) => ({
    'content-type': 'application/x-www-form-urlencoded',
    'x-twilio-signature': twilioSignature(url, p, token),
  });
  const a = client({});
  const b = client({
    client_id: 'quandong',
    sms_number: '+61491570110',
    twilio_account_sid: 'AC-b',
    secrets: { twilio_auth_token: 'tok-b' },
  });
  it('verifies with the token of the client that owns AccountSid and the number, and binds to it', () => {
    const p = { AccountSid: 'AC-b', To: '+61491570110', From: '+61491572665', Body: 'hi', MessageSid: 'SM1' };
    expect(bind('twilio-hmac-sha1', form(p), headers(p, 'tok-b'), [a, b])).toMatchObject({
      valid: true,
      client_id: 'quandong',
    });
  });
  it("refuses a message signed with one client's token but addressed to another client's number", () => {
    const p = { AccountSid: 'AC-a', To: '+61491570110', From: '+61491572665', Body: 'hi', MessageSid: 'SM1' };
    expect(bind('twilio-hmac-sha1', form(p), headers(p, 'tok-a'), [a, b])).toMatchObject({ valid: false });
  });
  it('binds a delivery receipt by its From number', () => {
    const p = {
      AccountSid: 'AC-a',
      From: '+61491570006',
      To: '+61491572665',
      MessageStatus: 'delivered',
      MessageSid: 'SM2',
    };
    expect(bind('twilio-hmac-sha1', form(p), headers(p, 'tok-a'), [a, b])).toMatchObject({
      valid: true,
      client_id: 'stringybark-plumbing',
    });
  });
});

describe('bindWebhook: Retell and lead forms', () => {
  it('binds Retell by agent_id', () => {
    const raw = JSON.stringify({ event: 'call_analyzed', call: { call_id: 'c1', agent_id: 'agent-a' } });
    const sig = { 'x-retell-signature': retellSignature(raw, 'retell-a', now) };
    expect(bind('retell', raw, sig, [client({})])).toMatchObject({
      valid: true,
      client_id: 'stringybark-plumbing',
    });
    const wrong = JSON.stringify({ event: 'call_analyzed', call: { call_id: 'c1', agent_id: 'agent-z' } });
    expect(
      bind('retell', wrong, { 'x-retell-signature': retellSignature(wrong, 'retell-a', now) }, [client({})])
        .valid,
    ).toBe(false);
  });
  it('authenticates a lead form with the named client’s secret', () => {
    const raw = JSON.stringify({
      client_id: 'stringybark-plumbing',
      form_id: 'website-quote',
      phone: '0491570156',
    });
    const good = { 'x-backburner-signature': leadFormSignature(raw, 'form-a', now / 1000) };
    expect(bind('lead-form', raw, good, [client({})])).toMatchObject({
      valid: true,
      client_id: 'stringybark-plumbing',
    });
    expect(bind('lead-form', raw, {}, [client({})])).toMatchObject({
      valid: false,
      reason: 'missing x-backburner-signature header',
    });
    const stale = { 'x-backburner-signature': leadFormSignature(raw, 'form-a', now / 1000 - 600) };
    expect(bind('lead-form', raw, stale, [client({})]).valid).toBe(false);
    const forged = { 'x-backburner-signature': leadFormSignature(raw, 'guess', now / 1000) };
    expect(bind('lead-form', raw, forged, [client({})]).valid).toBe(false);
  });
});

describe('sub-verify-signature', () => {
  const verify = (scheme: string) =>
    runCodeNode('sub-verify-signature', 'Verify signature', {
      json: {},
      nodes: {
        'When called by another workflow': { scheme, raw_body: '{}', headers: {}, url: '', client_id: '' },
      },
    });

  it.each(
    readWorkflows().flatMap((wf) =>
      wf.nodes
        .filter((n) => n.type === 'n8n-nodes-base.executeWorkflow')
        .filter((n) => n.parameters.workflowId?.value === 'sub-verify-signature')
        .map((n) => [`${wf.id} / ${n.name}`, (n.parameters.workflowInputs as SchemeInput).value.scheme]),
    ),
  )('answers %s within its input and output contracts', async (_, scheme) => {
    expect(SignatureScheme.safeParse(scheme).success).toBe(true);
    const out = await verify(scheme);
    expect(VerifySignatureOutput.safeParse(Array.isArray(out) ? out[0]?.json : out).success).toBe(true);
  });

  it('answers a signed lead form with the client it is bound to, in full and inside its contract', async () => {
    const raw = JSON.stringify({
      client_id: 'stringybark-plumbing',
      form_id: 'website-quote',
      phone: '0491570156',
    });
    const out = await runCodeNode('sub-verify-signature', 'Verify signature', {
      json: { ...client({}), tenant_kind: 'local' },
      nodes: {
        'When called by another workflow': {
          scheme: 'lead-form',
          raw_body: raw,
          headers: {
            'x-backburner-signature': leadFormSignature(raw, 'form-a', Math.floor(Date.now() / 1000)),
          },
          url: '',
          client_id: '',
        },
      },
    });
    const json = Array.isArray(out) ? out[0]?.json : out;
    const full = {
      scheme: 'lead-form',
      valid: true,
      reason: null,
      client_id: 'stringybark-plumbing',
      account: 'stringybark-plumbing',
    };
    expect(json).toEqual(full);
    expect(VerifySignatureOutput.parse(json)).toEqual(full);
  });

  it('has a contract in which a valid verdict always names its client', () => {
    const verdict = { scheme: 'lead-form', valid: true, reason: null };
    expect(VerifySignatureOutput.safeParse(verdict).success).toBe(false);
    expect(VerifySignatureOutput.safeParse({ ...verdict, client_id: null, account: null }).success).toBe(
      false,
    );
    const refused = {
      scheme: 'retell',
      valid: false,
      reason: 'signature does not match',
      account: 'agent-z',
    };
    expect(VerifySignatureOutput.safeParse({ ...refused, client_id: null }).success).toBe(true);
    expect(VerifySignatureOutput.safeParse({ ...refused, client_id: 'stringybark-plumbing' }).success).toBe(
      false,
    );
  });

  it('refuses a scheme it does not know instead of answering outside its contract', async () => {
    await expect(verify('nope')).rejects.toThrow('unknown signature scheme nope');
  });
});
