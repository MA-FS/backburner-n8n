// What every inbound webhook runs first: sub-verify-signature for each vendor's scheme (valid, tampered, bound
// to the client that owns the account) and sub-load-client-config's lookups.
import { createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import {
  hubspotSignatureV3,
  leadFormSignature,
  retellSignature,
  twilioSignature,
} from '../../src/code-nodes/signatures.js';
import { type Checks, call, check } from './harness.js';

const root = join(import.meta.dirname, '../..');

export const inboundChecks: Checks = {
  async 'verify: every signature scheme, valid and tampered'(tenant) {
    const key = JSON.parse(readFileSync(join(root, 'fixtures/keys/ghl-webhook-ed25519.json'), 'utf8'));
    const v = async (scheme: string, raw: string, headers: Record<string, string>, url = '') =>
      (
        await call('sub-verify-signature', {
          scheme,
          raw_body: raw,
          headers,
          url,
          tenant_id: tenant,
          client_id: '',
        })
      ).out;
    const ghlBody = '{"type":"InboundMessage","locationId":"loc-stringybark-demo","messageId":"m-1"}';
    const ghlSig = sign(
      null,
      Buffer.from(ghlBody),
      createPrivateKey({ key: key.jwk, format: 'jwk' }),
    ).toString('base64');
    check('ghl valid', (await v('ghl-ed25519', ghlBody, { 'x-ghl-signature': ghlSig }))?.valid === true);
    check(
      'ghl tampered',
      (await v('ghl-ed25519', ghlBody.replace('m-1', 'm-2'), { 'x-ghl-signature': ghlSig }))?.valid === false,
    );
    check(
      'ghl bound to the client that owns the location',
      (await v('ghl-ed25519', ghlBody, { 'x-ghl-signature': ghlSig }))?.client_id === 'stringybark-plumbing',
    );
    const otherLoc = ghlBody.replace('loc-stringybark-demo', 'loc-someone-else');
    const otherSig = sign(
      null,
      Buffer.from(otherLoc),
      createPrivateKey({ key: key.jwk, format: 'jwk' }),
    ).toString('base64');
    check(
      'ghl location no client owns',
      (await v('ghl-ed25519', otherLoc, { 'x-ghl-signature': otherSig }))?.valid === false,
    );

    const url = 'http://localhost:5678/webhook/twilio/inbound-sms';
    const params = {
      To: '+61491570110',
      From: '+61491570159',
      Body: 'Hi',
      MessageSid: 'SM1',
      AccountSid: 'AC00000000000000000000000000000000',
    };
    const raw = new URLSearchParams(params).toString();
    const tw = twilioSignature(url, params, 'twilio-local-auth-token');
    const form = { 'content-type': 'application/x-www-form-urlencoded' };
    check(
      'twilio valid',
      (await v('twilio-hmac-sha1', raw, { ...form, 'X-Twilio-Signature': tw }, url))?.valid === true,
    );
    const wrongNumber = { ...params, To: '+61491570006' };
    check(
      'twilio signed for a number this account does not own',
      (
        await v(
          'twilio-hmac-sha1',
          new URLSearchParams(wrongNumber).toString(),
          { ...form, 'X-Twilio-Signature': twilioSignature(url, wrongNumber, 'twilio-local-auth-token') },
          url,
        )
      )?.valid === false,
    );
    check(
      'twilio wrong url',
      (await v('twilio-hmac-sha1', raw, { ...form, 'X-Twilio-Signature': tw }, `${url}x`))?.valid === false,
    );

    const hsBody = '[{"eventId":1,"portalId":50000001}]';
    const ts = String(Date.now());
    const hsUrl = 'http://localhost:5678/webhook/hubspot/events';
    const hs = hubspotSignatureV3('POST', hsUrl, hsBody, ts, 'hubspot-local-client-secret');
    check(
      'hubspot valid',
      (
        await v(
          'hubspot-v3',
          hsBody,
          { 'x-hubspot-signature-v3': hs, 'x-hubspot-request-timestamp': ts },
          hsUrl,
        )
      )?.valid === true,
    );
    const old = String(Date.now() - 10 * 60 * 1000);
    const hsOld = hubspotSignatureV3('POST', hsUrl, hsBody, old, 'hubspot-local-client-secret');
    check(
      'hubspot stale',
      (
        await v(
          'hubspot-v3',
          hsBody,
          { 'x-hubspot-signature-v3': hsOld, 'x-hubspot-request-timestamp': old },
          hsUrl,
        )
      )?.reason === 'timestamp older than 5 minutes',
    );

    const rBody =
      '{"event":"call_analyzed","call":{"call_id":"c1","agent_id":"agent_stringybark_after_hours"}}';
    check(
      'retell valid',
      (
        await v('retell', rBody, {
          'x-retell-signature': retellSignature(rBody, 'retell-local-api-key', Date.now()),
        })
      )?.valid === true,
    );
    check(
      'retell wrong key',
      (await v('retell', rBody, { 'x-retell-signature': retellSignature(rBody, 'nope', Date.now()) }))
        ?.valid === false,
    );

    const sm8 = 'http://localhost:5678/webhook/servicem8/job-updated';
    check(
      'servicem8 token valid',
      (await v('servicem8', '{}', {}, `${sm8}?token=servicem8-local-webhook-secret`))?.valid === true,
    );
    check('servicem8 token missing', (await v('servicem8', '{}', {}, sm8))?.valid === false);

    // A website lead form names its client in the signed body; only that client's secret verifies it.
    const formBody = '{"client_id":"stringybark-plumbing","form_id":"website-quote","phone":"0491570156"}';
    const formSig = (body: string, secret = 'lead-form-local-secret') => ({
      'x-backburner-signature': leadFormSignature(body, secret, Math.floor(Date.now() / 1000)),
    });
    const lead = await v('lead-form', formBody, formSig(formBody));
    check(
      'lead form valid, bound to the client it names',
      isDeepStrictEqual(lead, {
        scheme: 'lead-form',
        valid: true,
        reason: null,
        client_id: 'stringybark-plumbing',
        account: 'stringybark-plumbing',
      }),
      lead,
    );
    check(
      'lead form tampered',
      (await v('lead-form', formBody.replace('0491570156', '0491570157'), formSig(formBody)))?.valid ===
        false,
    );
    check(
      'lead form wrong secret',
      (await v('lead-form', formBody, formSig(formBody, 'nope')))?.valid === false,
    );
    check('lead form unsigned', (await v('lead-form', formBody, {}))?.valid === false);
    const unknown = await call('sub-verify-signature', {
      scheme: 'nope',
      raw_body: '{}',
      headers: {},
      url: '',
      tenant_id: tenant,
      client_id: '',
    });
    check('unknown scheme fails the execution', unknown.status >= 500, unknown);
  },

  async 'config: lookup by id, GHL location and any number format'(tenant) {
    const look = async (inputs: Record<string, string>) =>
      (
        await call('sub-load-client-config', {
          tenant_id: tenant,
          client_id: '',
          ghl_location_id: '',
          sms_number: '',
          ...inputs,
        })
      ).out;
    check(
      'by client id',
      (await look({ client_id: 'quandong-street-dental' }))?.config?.client_id === 'quandong-street-dental',
    );
    check(
      'by GHL location',
      (await look({ ghl_location_id: 'loc-stringybark-demo' }))?.config?.client_id === 'stringybark-plumbing',
    );
    check(
      'by local number format',
      (await look({ sms_number: '0491 570 110' }))?.config?.client_id === 'quandong-street-dental',
    );
    const missing = await look({ client_id: 'nobody' });
    check('unknown client', missing?.found === false && missing.config === null, missing);
  },
};
