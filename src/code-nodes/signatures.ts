// Webhook signature checks, one per vendor scheme. Every check runs over the raw request body exactly as
// received: re-serialised JSON changes whitespace and key order and would never match.
import { createHash, createHmac, createPublicKey, timingSafeEqual, verify } from 'node:crypto';

export type SignatureResult = { valid: boolean; reason: string | null };

const ok: SignatureResult = { valid: true, reason: null };
const fail = (reason: string): SignatureResult => ({ valid: false, reason });

/** Constant-time string comparison (length is not secret). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Header lookup that ignores case (n8n lower-cases them, test tools may not). */
export function headerValue(headers: Record<string, unknown>, name: string): string | null {
  const wanted = name.toLowerCase();
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (key.toLowerCase() === wanted) return Array.isArray(value) ? String(value[0]) : String(value);
  }
  return null;
}

// n8n's Code node sandbox has no URL or URLSearchParams globals, so form bodies and query strings are parsed here.
function decodeFormComponent(value: string): string {
  return decodeURIComponent(value.replace(/\+/g, ' '));
}

/** application/x-www-form-urlencoded body -> { name: value } (last value wins, as Twilio sends one per name). */
export function parseFormBody(raw: string): Record<string, string> {
  const params: Record<string, string> = {};
  for (const pair of raw.split('&')) {
    if (!pair) continue;
    const eq = pair.indexOf('=');
    const name = decodeFormComponent(eq < 0 ? pair : pair.slice(0, eq));
    params[name] = eq < 0 ? '' : decodeFormComponent(pair.slice(eq + 1));
  }
  return params;
}

/** One query-string parameter of a URL, or null. */
export function queryParam(url: string, name: string): string | null {
  const q = url.indexOf('?');
  if (q < 0) return null;
  const params = parseFormBody(url.slice(q + 1).split('#')[0] ?? '');
  return name in params ? (params[name] ?? null) : null;
}

/** GoHighLevel: Ed25519 over the raw body, base64 signature in X-GHL-Signature. */
export function verifyGhlEd25519(
  rawBody: string,
  signature: string | null,
  publicKeySpkiBase64: string,
): SignatureResult {
  if (!signature) return fail('missing X-GHL-Signature header');
  const key = createPublicKey({
    key: Buffer.from(publicKeySpkiBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  const valid = verify(null, Buffer.from(rawBody, 'utf8'), key, Buffer.from(signature, 'base64'));
  return valid ? ok : fail('signature does not match body');
}

/**
 * Twilio: HMAC-SHA1 with the auth token over the full URL followed by every POST parameter, sorted by name,
 * as name + value with no separators; base64, in X-Twilio-Signature. JSON bodies are signed over the URL
 * only, and the URL carries bodySHA256 = hex SHA-256 of the raw body.
 */
export function twilioSignature(url: string, params: Record<string, string>, authToken: string): string {
  const data = Object.keys(params)
    .sort()
    .reduce((acc, name) => acc + name + params[name], url);
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

export function verifyTwilio(
  url: string,
  rawBody: string,
  contentType: string | null,
  signature: string | null,
  authToken: string,
): SignatureResult {
  if (!signature) return fail('missing X-Twilio-Signature header');
  if ((contentType ?? '').includes('application/json')) {
    const expectedHash = queryParam(url, 'bodySHA256');
    if (!expectedHash) return fail('JSON webhook without bodySHA256');
    const actualHash = createHash('sha256').update(rawBody, 'utf8').digest('hex');
    if (!safeEqual(actualHash, expectedHash)) return fail('body hash does not match bodySHA256');
    return safeEqual(twilioSignature(url, {}, authToken), signature) ? ok : fail('signature does not match');
  }
  return safeEqual(twilioSignature(url, parseFormBody(rawBody), authToken), signature)
    ? ok
    : fail('signature does not match');
}

/** Percent-encodings HubSpot decodes in the request URI before signing (the query string's ? stays). */
const HUBSPOT_URI_DECODE: Record<string, string> = {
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

export function hubspotSignatureV3(
  method: string,
  uri: string,
  rawBody: string,
  timestamp: string,
  clientSecret: string,
): string {
  const decodedUri = uri.replace(
    /%(3A|2F|3F|40|21|24|27|28|29|2A|2C|3B)/gi,
    (m) => HUBSPOT_URI_DECODE[m.toUpperCase()] ?? m,
  );
  return createHmac('sha256', clientSecret)
    .update(Buffer.from(method.toUpperCase() + decodedUri + rawBody + timestamp, 'utf8'))
    .digest('base64');
}

/** HubSpot v3: base64 HMAC-SHA256 of method + URI + body + timestamp; requests older than 5 minutes fail. */
export function verifyHubspotV3(
  method: string,
  uri: string,
  rawBody: string,
  timestamp: string | null,
  signature: string | null,
  clientSecret: string,
  nowMs: number,
): SignatureResult {
  if (!signature) return fail('missing X-HubSpot-Signature-v3 header');
  if (!timestamp || !/^\d+$/.test(timestamp)) return fail('missing X-HubSpot-Request-Timestamp header');
  if (nowMs - Number(timestamp) > 5 * 60 * 1000) return fail('timestamp older than 5 minutes');
  const expected = hubspotSignatureV3(method, uri, rawBody, timestamp, clientSecret);
  return safeEqual(expected, signature) ? ok : fail('signature does not match');
}

export function retellSignature(rawBody: string, apiKey: string, timestampMs: number): string {
  const digest = createHmac('sha256', apiKey)
    .update(rawBody + String(timestampMs))
    .digest('hex');
  return `v=${timestampMs},d=${digest}`;
}

/** Retell: x-retell-signature is v=<unix ms>,d=<hex HMAC-SHA256 of raw body + timestamp>, within 5 minutes. */
export function verifyRetell(
  rawBody: string,
  signature: string | null,
  apiKey: string,
  nowMs: number,
): SignatureResult {
  if (!signature) return fail('missing x-retell-signature header');
  const match = /^v=(\d+),d=([0-9a-f]+)$/i.exec(signature.trim());
  if (!match) return fail('malformed x-retell-signature');
  const timestamp = Number(match[1]);
  if (Math.abs(nowMs - timestamp) > 5 * 60 * 1000) return fail('timestamp outside 5 minutes');
  const expected = createHmac('sha256', apiKey)
    .update(rawBody + String(timestamp))
    .digest('hex');
  return safeEqual(expected, String(match[2]).toLowerCase()) ? ok : fail('signature does not match');
}

/**
 * ServiceM8 does not sign webhook requests. Its notifications are thin (a record UUID and the changed field
 * names, no values), so the receiver re-fetches the record over the authenticated API before trusting
 * anything. To keep strangers from triggering those fetches, the callback URL is registered with a secret
 * `token` query parameter, checked here in constant time.
 */
export function verifyServicem8Token(url: string, secret: string): SignatureResult {
  const token = queryParam(url, 'token');
  if (!token) return fail('missing token query parameter');
  return safeEqual(token, secret) ? ok : fail('token does not match');
}

/** Lead form posts (a site the client controls): `x-backburner-signature: t=<unix s>,v1=<hex HMAC-SHA256>`
 *  over `<t>.<raw body>` with the client's form secret, within 5 minutes. */
export function leadFormSignature(rawBody: string, secret: string, timestampS: number): string {
  const digest = createHmac('sha256', secret).update(`${timestampS}.${rawBody}`).digest('hex');
  return `t=${timestampS},v1=${digest}`;
}

export function verifyLeadForm(
  rawBody: string,
  signature: string | null,
  secret: string,
  nowMs: number,
): SignatureResult {
  if (!signature) return fail('missing x-backburner-signature header');
  const match = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(signature.trim());
  if (!match) return fail('malformed x-backburner-signature');
  const t = Number(match[1]);
  if (Math.abs(nowMs - t * 1000) > 5 * 60 * 1000) return fail('timestamp outside 5 minutes');
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return safeEqual(expected, String(match[2]).toLowerCase()) ? ok : fail('signature does not match');
}

/** A client that may own a webhook: its credentials and the vendor account ids it is bound to. */
export type WebhookClient = {
  client_id: string;
  secrets: Record<string, string> | null;
  ghl_public_key: string | null;
  ghl_location_id: string | null;
  sms_number: string | null;
  twilio_account_sid: string | null;
  retell_agent_id: string | null;
  hubspot_portal_id: string | null;
  /** Sandbox clients (the demo) accept the committed fixture keys and the per-visitor tenant header. */
  sandbox: boolean;
};

export type WebhookBinding = SignatureResult & { client_id: string | null; account: string | null };

/** The fields bindWebhook reads to find the vendor account a payload names. */
type WebhookPayload = {
  locationId?: string;
  AccountSid?: string;
  To?: string;
  From?: string;
  portalId?: string | number;
  call?: { agent_id?: string };
  client_id?: string;
};

function parseJson(raw: string): WebhookPayload | null {
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

/**
 * Verifies a webhook and binds it to exactly one client. The vendor account named inside the signed payload
 * (GHL locationId, Twilio AccountSid and the client's own number, Retell agent_id, HubSpot portalId, the
 * ServiceM8 token, the lead form's client_id) picks the candidate, and only that client's credential may
 * verify it, so a valid signature for one client never authorises another. The fixture key is accepted only
 * for clients in sandbox mode. The tenant comes from a header the signature does not cover, so a client that
 * is not in sandbox mode is accepted only in the `local` (production) tenant.
 */
export function bindWebhook(input: {
  scheme: string;
  raw: string;
  headers: Record<string, unknown>;
  url: string;
  clients: WebhookClient[];
  tenantKind: string;
  nowMs: number;
  fixtureGhlKey: string;
}): WebhookBinding {
  const { raw, headers, url, clients } = input;
  const none = (reason: string, account: string | null = null): WebhookBinding => ({
    valid: false,
    reason,
    client_id: null,
    account,
  });
  const secret = (c: WebhookClient, name: string) => c.secrets?.[name] ?? null;
  let account: string | null = null;
  let candidates: WebhookClient[] = [];
  let check: (c: WebhookClient) => SignatureResult;
  switch (input.scheme) {
    case 'ghl-ed25519': {
      account = parseJson(raw)?.locationId ?? null;
      if (!account) return none('payload has no locationId');
      candidates = clients.filter((c) => c.ghl_location_id === account);
      const signature = headerValue(headers, 'x-ghl-signature');
      check = (c) => {
        const keys = [c.ghl_public_key, c.sandbox ? input.fixtureGhlKey : null].filter(Boolean) as string[];
        if (!keys.length) return fail('no GHL public key configured for this client');
        return (
          keys.map((k) => verifyGhlEd25519(raw, signature, k)).find((r) => r.valid) ??
          fail('signature does not match body')
        );
      };
      break;
    }
    case 'twilio-hmac-sha1': {
      const json = (headerValue(headers, 'content-type') ?? '').includes('application/json');
      const params = json ? (parseJson(raw) ?? {}) : parseFormBody(raw);
      const sid = String(params.AccountSid ?? '');
      account = sid || null;
      if (!sid) return none('payload has no AccountSid');
      // The client's own number is To on inbound messages and calls, From on delivery receipts.
      const numbers = [params.To, params.From].filter(Boolean).map(String);
      candidates = clients.filter(
        (c) => c.twilio_account_sid === sid && c.sms_number !== null && numbers.includes(c.sms_number),
      );
      check = (c) => {
        const token = secret(c, 'twilio_auth_token');
        if (!token) return fail('no twilio_auth_token configured for this client');
        return verifyTwilio(
          url,
          raw,
          headerValue(headers, 'content-type'),
          headerValue(headers, 'x-twilio-signature'),
          token,
        );
      };
      break;
    }
    case 'hubspot-v3': {
      const body = parseJson(raw);
      const first = Array.isArray(body) ? body[0] : body;
      account = first?.portalId !== undefined ? String(first.portalId) : null;
      if (!account) return none('payload has no portalId');
      candidates = clients.filter((c) => c.hubspot_portal_id === account);
      check = (c) => {
        const s = secret(c, 'hubspot_client_secret');
        if (!s) return fail('no hubspot_client_secret configured for this client');
        return verifyHubspotV3(
          'POST',
          url,
          raw,
          headerValue(headers, 'x-hubspot-request-timestamp'),
          headerValue(headers, 'x-hubspot-signature-v3'),
          s,
          input.nowMs,
        );
      };
      break;
    }
    case 'retell': {
      account = parseJson(raw)?.call?.agent_id ?? null;
      if (!account) return none('payload has no call.agent_id');
      candidates = clients.filter((c) => c.retell_agent_id === account);
      check = (c) => {
        const key = secret(c, 'retell_api_key');
        if (!key) return fail('no retell_api_key configured for this client');
        return verifyRetell(raw, headerValue(headers, 'x-retell-signature'), key, input.nowMs);
      };
      break;
    }
    case 'servicem8': {
      // The callback URL carries a per-client secret token: the token itself identifies the client.
      candidates = clients.filter((c) => Boolean(secret(c, 'servicem8_webhook_secret')));
      check = (c) => verifyServicem8Token(url, secret(c, 'servicem8_webhook_secret') as string);
      break;
    }
    case 'lead-form': {
      account = parseJson(raw)?.client_id ?? null;
      if (!account) return none('payload has no client_id');
      candidates = clients.filter((c) => c.client_id === account);
      check = (c) => {
        const s = secret(c, 'lead_form_secret');
        if (!s) return fail('no lead_form_secret configured for this client');
        return verifyLeadForm(raw, headerValue(headers, 'x-backburner-signature'), s, input.nowMs);
      };
      break;
    }
    default:
      // Only a workflow can name a scheme, so an unknown one is a build error: fail the execution (and raise
      // an incident) rather than answer a verdict for a scheme that does not exist.
      throw new Error(`unknown signature scheme ${input.scheme}`);
  }
  if (candidates.length === 0) return none('no client is configured for this vendor account', account);
  let last: SignatureResult = fail('signature does not match');
  for (const c of candidates) {
    last = check(c);
    if (!last.valid) continue;
    if (!c.sandbox && input.tenantKind !== 'local') {
      return none('tenant header is only honoured for sandbox clients', account);
    }
    return { valid: true, reason: null, client_id: c.client_id, account };
  }
  return { ...last, client_id: null, account };
}
