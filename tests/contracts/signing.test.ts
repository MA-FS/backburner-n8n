import { describe, expect, it } from 'vitest';
import {
  hubspotSignature,
  hubspotUri,
  servicem8CallbackUrl,
  signDelivery,
  signGhl,
  signHubspot,
  signRetell,
  twilioSignature,
  verifyGhl,
  verifyHubspot,
  verifyRetell,
  verifyServicem8,
  verifyTwilio,
} from '../../src/sandbox/vendors/signing.js';

describe('Twilio X-Twilio-Signature (HMAC-SHA1, https://www.twilio.com/docs/usage/security)', () => {
  it('matches the documented test vector', () => {
    const params = {
      CallSid: 'CA1234567890ABCDE',
      Caller: '+14158675310',
      Digits: '1234',
      From: '+14158675310',
      To: '+18005551212',
    };
    expect(twilioSignature('12345', 'https://example.com/myapp.php?foo=1&bar=2', params)).toBe(
      'L/OH5YylLD5NRKLltdqwSvS0BnU=',
    );
  });

  it('sorts params by name and rejects a changed value', () => {
    const url = 'http://localhost:5678/webhook/twilio/inbound-sms';
    const sig = twilioSignature('t', url, { To: '+61491570110', Body: 'hi', From: '+61491572665' });
    expect(verifyTwilio('t', url, { Body: 'hi', From: '+61491572665', To: '+61491570110' }, sig)).toBe(true);
    expect(verifyTwilio('t', url, { Body: 'hi!', From: '+61491572665', To: '+61491570110' }, sig)).toBe(
      false,
    );
  });

  it('signs JSON bodies via the bodySHA256 query parameter', () => {
    const signed = signDelivery({
      scheme: 'twilio-hmac-sha1',
      url: 'https://example.com/hook',
      rawBody: '{"a":1}',
      contentType: 'application/json',
    });
    const u = new URL(signed.url);
    expect(u.searchParams.get('bodySHA256')).toMatch(/^[0-9a-f]{64}$/);
    expect(signed.headers['x-twilio-signature']).toBe(twilioSignature('twilio-local-auth-token', signed.url));
  });
});

describe('GoHighLevel X-GHL-Signature (Ed25519)', () => {
  it('verifies over the exact raw bytes only', () => {
    const raw = '{"type":"InboundMessage","body":"hi"}';
    const { 'x-ghl-signature': sig } = signGhl(raw);
    expect(verifyGhl(raw, sig as string)).toBe(true);
    expect(verifyGhl('{"type": "InboundMessage","body":"hi"}', sig as string)).toBe(false);
  });
});

describe('HubSpot X-HubSpot-Signature-v3 (HMAC-SHA256, base64)', () => {
  const uri = 'https://example.com/webhook/hubspot?portal=50000001';
  const body = '[{"eventId":1}]';

  it('signs method + URI + body + timestamp and enforces the 5-minute window', () => {
    const ts = 1_765_000_000_000;
    const h = signHubspot('POST', uri, body, ts, 'secret');
    expect(h['x-hubspot-signature-v3']).toBe(hubspotSignature('secret', 'POST', uri, body, ts));
    const req = {
      method: 'POST',
      uri,
      body,
      signature: h['x-hubspot-signature-v3'],
      timestamp: h['x-hubspot-request-timestamp'],
    };
    expect(verifyHubspot('secret', req, ts + 60_000)).toEqual({ valid: true, reason: null });
    expect(verifyHubspot('secret', req, ts + 6 * 60_000).valid).toBe(false);
    expect(verifyHubspot('secret', { ...req, body: '[]' }, ts).valid).toBe(false);
  });

  it('decodes the documented percent-escapes in the URI before signing', () => {
    expect(hubspotUri('https://x.test/a%3Ab%2Fc?d=%40e%2Cf')).toBe('https://x.test/a:b/c?d=@e,f');
    expect(hubspotSignature('s', 'POST', 'https://x.test/a%3Ab', '', 1)).toBe(
      hubspotSignature('s', 'POST', 'https://x.test/a:b', '', 1),
    );
  });
});

describe('Retell X-Retell-Signature (v=<ms>,d=<hex HMAC-SHA256(body + timestamp)>)', () => {
  it('produces the documented header format and verifies', () => {
    const raw = '{"event":"call_analyzed","call":{"call_id":"c1"}}';
    const now = Date.now();
    const { 'x-retell-signature': sig } = signRetell(raw, now, 'key');
    expect(sig).toMatch(/^v=\d{13},d=[0-9a-f]{64}$/);
    expect(verifyRetell('key', raw, sig as string, now)).toEqual({ valid: true, reason: null });
    expect(verifyRetell('key', `${raw} `, sig as string, now).valid).toBe(false);
    expect(verifyRetell('key', raw, sig as string, now + 10 * 60_000).valid).toBe(false);
  });
});

describe('ServiceM8 (unsigned): secret token in the callback URL', () => {
  it('adds and checks the token', () => {
    const url = servicem8CallbackUrl('http://localhost:5678/webhook/servicem8/job-updated', 'abc');
    expect(url).toBe('http://localhost:5678/webhook/servicem8/job-updated?token=abc');
    expect(verifyServicem8('abc', url)).toBe(true);
    expect(verifyServicem8('abd', url)).toBe(false);
  });
});
