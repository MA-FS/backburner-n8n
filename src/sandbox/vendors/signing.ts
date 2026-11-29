// Webhook signing with the sandbox's demo keys, so fixtures reach n8n exactly as each vendor sends them.
// Each scheme also has a verifier, used by the contract tests and as a readable reference for the
// `sub-verify-signature` workflow. Demo secrets match `client_config.settings.webhook_secrets` in the seed.
//
//   ghl-ed25519       X-GHL-Signature: base64 Ed25519 over the raw body
//   twilio-hmac-sha1  X-Twilio-Signature: base64 HMAC-SHA1(auth token, URL + sorted form name/value pairs);
//                     JSON bodies add ?bodySHA256=<hex sha256(body)> to the signed URL
//   hubspot-v3        X-HubSpot-Signature-v3: base64 HMAC-SHA256(client secret, method + URI + body + timestamp),
//                     X-HubSpot-Request-Timestamp: epoch ms (reject older than 5 minutes)
//   retell            X-Retell-Signature: "v=<epoch ms>,d=<hex HMAC-SHA256(api key, body + timestamp)>"
//   servicem8         ServiceM8 does not sign webhooks; the callback URL carries a per-client secret
//                     (?token=<servicem8_webhook_secret>), compared in constant time
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  sign,
  timingSafeEqual,
  verify,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../lib/config.js';

export type SignatureScheme = 'ghl-ed25519' | 'twilio-hmac-sha1' | 'hubspot-v3' | 'retell' | 'servicem8';

/** Demo secrets (the same values the seed writes to client_config.settings.webhook_secrets). */
export const DEMO_SECRETS = {
  twilio_auth_token: process.env.TWILIO_AUTH_TOKEN ?? 'twilio-local-auth-token',
  hubspot_client_secret: process.env.HUBSPOT_CLIENT_SECRET ?? 'hubspot-local-client-secret',
  retell_api_key: process.env.RETELL_API_KEY ?? 'retell-local-api-key',
  servicem8_webhook_secret: process.env.SERVICEM8_WEBHOOK_SECRET ?? 'servicem8-local-webhook-secret',
};

let ghlKey: ReturnType<typeof createPrivateKey> | undefined;
function ghlPrivateKey() {
  if (!ghlKey) {
    const file = JSON.parse(readFileSync(join(config.fixturesDir, 'keys/ghl-webhook-ed25519.json'), 'utf8'));
    ghlKey = createPrivateKey({ key: file.jwk, format: 'jwk' });
  }
  return ghlKey;
}

const safeEqual = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

// ---- GoHighLevel --------------------------------------------------------------------------------------------

/** GHL: Ed25519 over the raw body, base64, sent as X-GHL-Signature. */
export function signGhl(rawBody: string): Record<string, string> {
  return { 'x-ghl-signature': sign(null, Buffer.from(rawBody, 'utf8'), ghlPrivateKey()).toString('base64') };
}

export function verifyGhl(
  rawBody: string,
  signature: string,
  publicKey = createPublicKey(ghlPrivateKey()),
): boolean {
  try {
    return verify(null, Buffer.from(rawBody, 'utf8'), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}

// ---- Twilio -------------------------------------------------------------------------------------------------

/** The string Twilio signs: the full URL, then each POST param name+value, sorted by name. */
function twilioSignedString(url: string, params: Record<string, string> | URLSearchParams = {}): string {
  const entries = params instanceof URLSearchParams ? [...params.entries()] : Object.entries(params);
  return (
    url +
    entries
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => k + v)
      .join('')
  );
}

export function twilioSignature(
  authToken: string,
  url: string,
  params: Record<string, string> | URLSearchParams = {},
): string {
  return createHmac('sha1', authToken).update(twilioSignedString(url, params), 'utf8').digest('base64');
}

/** Form-encoded webhook: sign URL + params. */
export function signTwilio(
  url: string,
  params: Record<string, string> | URLSearchParams,
  authToken = DEMO_SECRETS.twilio_auth_token,
) {
  return { 'x-twilio-signature': twilioSignature(authToken, url, params) };
}

/** JSON-bodied webhook: append bodySHA256 to the URL and sign the URL alone. Returns the URL to call. */
function signTwilioJson(url: string, rawBody: string, authToken = DEMO_SECRETS.twilio_auth_token) {
  const u = new URL(url);
  u.searchParams.set('bodySHA256', createHash('sha256').update(rawBody, 'utf8').digest('hex'));
  return { url: u.toString(), headers: { 'x-twilio-signature': twilioSignature(authToken, u.toString()) } };
}

export function verifyTwilio(
  authToken: string,
  url: string,
  params: Record<string, string> | URLSearchParams,
  signature: string,
): boolean {
  return safeEqual(twilioSignature(authToken, url, params), signature);
}

// ---- HubSpot v3 ---------------------------------------------------------------------------------------------

/** HubSpot decodes these percent-escapes in the URI before signing (the `?` and query string stay). */
const HUBSPOT_DECODE: Record<string, string> = {
  '%3A': ':',
  '%2F': '/',
  '%3F': '?',
  '%40': '@',
  '%21': '!',
  '%24': '$',
  '%27': "'",
  '%28': '(',
  '%29': ')',
  '%2A': '*',
  '%2C': ',',
  '%3B': ';',
};
export const hubspotUri = (uri: string) =>
  uri.replace(
    /%3A|%2F|%3F|%40|%21|%24|%27|%28|%29|%2A|%2C|%3B/gi,
    (m) => HUBSPOT_DECODE[m.toUpperCase()] ?? m,
  );

export function hubspotSignature(
  clientSecret: string,
  method: string,
  uri: string,
  body: string,
  timestampMs: number,
): string {
  return createHmac('sha256', clientSecret)
    .update(`${method.toUpperCase()}${hubspotUri(uri)}${body}${timestampMs}`, 'utf8')
    .digest('base64');
}

export function signHubspot(
  method: string,
  uri: string,
  body: string,
  timestampMs = Date.now(),
  clientSecret = DEMO_SECRETS.hubspot_client_secret,
) {
  return {
    'x-hubspot-signature-v3': hubspotSignature(clientSecret, method, uri, body, timestampMs),
    'x-hubspot-request-timestamp': String(timestampMs),
  };
}

export function verifyHubspot(
  clientSecret: string,
  req: { method: string; uri: string; body: string; signature: string; timestamp: string },
  nowMs = Date.now(),
): { valid: boolean; reason: string | null } {
  const ts = Number(req.timestamp);
  if (!Number.isFinite(ts)) return { valid: false, reason: 'missing timestamp' };
  if (nowMs - ts > 5 * 60_000) return { valid: false, reason: 'timestamp older than 5 minutes' };
  const ok = safeEqual(hubspotSignature(clientSecret, req.method, req.uri, req.body, ts), req.signature);
  return { valid: ok, reason: ok ? null : 'signature mismatch' };
}

// ---- Retell -------------------------------------------------------------------------------------------------

export function signRetell(rawBody: string, timestampMs = Date.now(), apiKey = DEMO_SECRETS.retell_api_key) {
  const digest = createHmac('sha256', apiKey)
    .update(rawBody + String(timestampMs), 'utf8')
    .digest('hex');
  return { 'x-retell-signature': `v=${timestampMs},d=${digest}` };
}

export function verifyRetell(
  apiKey: string,
  rawBody: string,
  signature: string,
  nowMs = Date.now(),
): { valid: boolean; reason: string | null } {
  const m = /v=(\d+),d=(.*)/.exec(signature);
  if (!m) return { valid: false, reason: 'malformed signature header' };
  const ts = Number(m[1]);
  if (Math.abs(nowMs - ts) > 5 * 60_000) return { valid: false, reason: 'timestamp outside 5 minutes' };
  const expected = createHmac('sha256', apiKey)
    .update(rawBody + m[1], 'utf8')
    .digest('hex');
  const ok = safeEqual(expected, m[2] ?? '');
  return { valid: ok, reason: ok ? null : 'signature mismatch' };
}

// ---- ServiceM8 ----------------------------------------------------------------------------------------------

/** ServiceM8 sends no signature; the registered callback URL carries the client's secret token. */
export function servicem8CallbackUrl(url: string, secret = DEMO_SECRETS.servicem8_webhook_secret): string {
  const u = new URL(url);
  u.searchParams.set('token', secret);
  return u.toString();
}

export function verifyServicem8(secret: string, url: string): boolean {
  return safeEqual(new URL(url).searchParams.get('token') ?? '', secret);
}

// ---- one entry point ----------------------------------------------------------------------------------------

export type SignInput = {
  scheme: SignatureScheme;
  /** The public URL the vendor calls (Twilio and HubSpot sign it; ServiceM8 carries the token in it). */
  url: string;
  method?: string;
  rawBody: string;
  contentType?: string;
  timestampMs?: number;
};

/** Signs a delivery. Returns the URL to call (it can change: bodySHA256, ServiceM8 token) and the headers. */
export function signDelivery(input: SignInput): { url: string; headers: Record<string, string> } {
  const { scheme, url, rawBody } = input;
  switch (scheme) {
    case 'ghl-ed25519':
      return { url, headers: signGhl(rawBody) };
    case 'twilio-hmac-sha1':
      if ((input.contentType ?? '').includes('application/json')) return signTwilioJson(url, rawBody);
      return { url, headers: signTwilio(url, new URLSearchParams(rawBody)) };
    case 'hubspot-v3': {
      const u = new URL(url);
      return { url, headers: signHubspot(input.method ?? 'POST', u.toString(), rawBody, input.timestampMs) };
    }
    case 'retell':
      return { url, headers: signRetell(rawBody, input.timestampMs) };
    case 'servicem8':
      return { url: servicem8CallbackUrl(url), headers: {} };
  }
}

export const SCHEME_BY_VENDOR: Record<string, SignatureScheme> = {
  ghl: 'ghl-ed25519',
  twilio: 'twilio-hmac-sha1',
  hubspot: 'hubspot-v3',
  retell: 'retell',
  servicem8: 'servicem8',
};
