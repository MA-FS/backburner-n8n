import { createHash, createHmac, createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  headerValue,
  hubspotSignatureV3,
  parseFormBody,
  queryParam,
  retellSignature,
  twilioSignature,
  verifyGhlEd25519,
  verifyHubspotV3,
  verifyRetell,
  verifyServicem8Token,
  verifyTwilio,
} from '../../src/code-nodes/signatures.js';

const key = JSON.parse(
  readFileSync(join(import.meta.dirname, '../../fixtures/keys/ghl-webhook-ed25519.json'), 'utf8'),
);

describe('GHL Ed25519', () => {
  const body = '{"type":"InboundMessage","messageId":"m1","body":"hi"}';
  const signature = sign(null, Buffer.from(body), createPrivateKey({ key: key.jwk, format: 'jwk' })).toString(
    'base64',
  );

  it('accepts the exact signed bytes and rejects any change', () => {
    expect(verifyGhlEd25519(body, signature, key.spki_der_base64).valid).toBe(true);
    expect(verifyGhlEd25519(body.replace('hi', 'hI'), signature, key.spki_der_base64)).toEqual({
      valid: false,
      reason: 'signature does not match body',
    });
    expect(verifyGhlEd25519(body, null, key.spki_der_base64).reason).toMatch(/missing/);
  });
});

describe('Twilio HMAC-SHA1', () => {
  it("matches the worked example in Twilio's security docs", () => {
    const params = {
      CallSid: 'CA1234567890ABCDE',
      Caller: '+12349013030',
      Digits: '1234',
      From: '+12349013030',
      To: '+18005551212',
    };
    expect(twilioSignature('https://mycompany.com/myapp.php?foo=1&bar=2', params, '12345')).toBe(
      '0/KCTR6DLpKmkAf8muzZqo1nDgQ=',
    );
  });

  it('verifies a form post from its raw body', () => {
    const url = 'https://n8n.example/webhook/twilio/inbound-sms';
    const raw = 'To=%2B61491570110&From=%2B61491570156&Body=Hi+there&MessageSid=SM1';
    const sig = twilioSignature(
      url,
      { To: '+61491570110', From: '+61491570156', Body: 'Hi there', MessageSid: 'SM1' },
      'tok',
    );
    expect(verifyTwilio(url, raw, 'application/x-www-form-urlencoded', sig, 'tok').valid).toBe(true);
    expect(
      verifyTwilio(url, raw.replace('Hi', 'Yo'), 'application/x-www-form-urlencoded', sig, 'tok').valid,
    ).toBe(false);
    expect(verifyTwilio(url, raw, 'application/x-www-form-urlencoded', sig, 'other').valid).toBe(false);
  });

  it('verifies JSON bodies through bodySHA256', () => {
    const raw = '{"a":1}';
    const hash = createHash('sha256').update(raw).digest('hex');
    const url = `https://n8n.example/webhook/x?bodySHA256=${hash}`;
    const sig = twilioSignature(url, {}, 'tok');
    expect(verifyTwilio(url, raw, 'application/json', sig, 'tok').valid).toBe(true);
    expect(verifyTwilio(url, '{"a":2}', 'application/json', sig, 'tok').reason).toBe(
      'body hash does not match bodySHA256',
    );
  });
});

describe('HubSpot v3', () => {
  const secret = 'hubspot-local-client-secret';
  const body = '[{"eventId":1,"subscriptionType":"contact.creation"}]';
  const now = 1_764_000_000_000;

  it('signs method + decoded URI + body + timestamp', () => {
    const ts = String(now - 1000);
    const expected = createHmac('sha256', secret)
      .update(`POST${'https://n8n.example/webhook/hubspot?x=a:b'}${body}${ts}`)
      .digest('base64');
    expect(hubspotSignatureV3('POST', 'https://n8n.example/webhook/hubspot?x=a%3Ab', body, ts, secret)).toBe(
      expected,
    );
    expect(
      verifyHubspotV3('POST', 'https://n8n.example/webhook/hubspot?x=a%3Ab', body, ts, expected, secret, now)
        .valid,
    ).toBe(true);
  });

  it('rejects stale timestamps and tampered bodies', () => {
    const old = String(now - 6 * 60 * 1000);
    const sig = hubspotSignatureV3('POST', 'https://h/x', body, old, secret);
    expect(verifyHubspotV3('POST', 'https://h/x', body, old, sig, secret, now).reason).toBe(
      'timestamp older than 5 minutes',
    );
    const ts = String(now);
    const good = hubspotSignatureV3('POST', 'https://h/x', body, ts, secret);
    expect(verifyHubspotV3('POST', 'https://h/x', `${body} `, ts, good, secret, now).valid).toBe(false);
  });
});

describe('Retell', () => {
  const apiKey = 'retell-local-api-key';
  const body = '{"event":"call_analyzed","call":{"call_id":"c1"}}';
  const now = 1_764_000_000_000;

  it('round-trips the v=<ms>,d=<hex> format', () => {
    expect(verifyRetell(body, retellSignature(body, apiKey, now - 1000), apiKey, now).valid).toBe(true);
  });

  it('rejects old, future, malformed and tampered signatures', () => {
    expect(verifyRetell(body, retellSignature(body, apiKey, now - 301_000), apiKey, now).valid).toBe(false);
    expect(verifyRetell(body, retellSignature(body, apiKey, now + 301_000), apiKey, now).valid).toBe(false);
    expect(verifyRetell(body, 'sha256=abc', apiKey, now).reason).toBe('malformed x-retell-signature');
    expect(verifyRetell(`${body} `, retellSignature(body, apiKey, now), apiKey, now).valid).toBe(false);
  });
});

describe('ServiceM8 callback token', () => {
  it('checks the token query parameter of the registered callback URL', () => {
    expect(
      verifyServicem8Token('https://n8n.example/webhook/servicem8/job-updated?token=s3cret', 's3cret').valid,
    ).toBe(true);
    expect(
      verifyServicem8Token('https://n8n.example/webhook/servicem8/job-updated?token=nope', 's3cret').valid,
    ).toBe(false);
    expect(verifyServicem8Token('https://n8n.example/webhook/servicem8/job-updated', 's3cret').reason).toBe(
      'missing token query parameter',
    );
  });
});

describe('headerValue', () => {
  it('ignores header case', () => {
    expect(headerValue({ 'X-Twilio-Signature': 'abc' }, 'x-twilio-signature')).toBe('abc');
    expect(headerValue({}, 'x')).toBeNull();
  });
});

describe('form and query parsing (no URL globals in Code nodes)', () => {
  it('decodes form bodies like Twilio sends them', () => {
    expect(parseFormBody('To=%2B61491570110&Body=Hi+there%21&Empty=&Flag')).toEqual({
      To: '+61491570110',
      Body: 'Hi there!',
      Empty: '',
      Flag: '',
    });
  });

  it('reads one query parameter', () => {
    expect(queryParam('https://h/x?token=a%2Fb&y=1#frag', 'token')).toBe('a/b');
    expect(queryParam('https://h/x?y=1', 'token')).toBeNull();
    expect(queryParam('https://h/x', 'token')).toBeNull();
  });
});
