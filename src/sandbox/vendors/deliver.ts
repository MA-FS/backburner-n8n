// Delivering vendor webhooks to n8n the way the vendor would: render the fixture, sign it, apply the
// vendor-side effects (GHL already knows the contact who texted, Twilio records a STOP), then POST it.
//
// URLs: vendors sign the public URL they call. Locally that is N8N_PUBLIC_URL (what n8n's
// N8N_WEBHOOK_URL advertises); the sandbox actually connects to N8N_URL on the compose network and sends
// X-Forwarded-Host / X-Forwarded-Proto, exactly like a reverse proxy in front of n8n would.
//
// Targets: every outbound POST from the sandbox (webhook deliveries, ServiceM8 thin webhooks, Twilio status
// callbacks) goes through postSigned(), which only sends to n8n's production webhook paths when the process
// is hosted. A callback URL registered through a mock (ServiceM8 webhook_subscriptions, Twilio
// StatusCallback) therefore cannot make the sandbox call anything else on the private network.
import { randomBytes, randomUUID } from 'node:crypto';
import { config } from '../../lib/config.js';
import { nowFor, type TenantState } from './core.js';
import { SCHEME_BY_VENDOR, type SignatureScheme, signDelivery } from './signing.js';
import { rfc2822, sqlStamp } from './time.js';

// ---- templates ----------------------------------------------------------------------------------------------

const UNITS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };

/**
 * Fills fixture placeholders. Time tokens use the tenant's demo clock:
 *   {{now}} {{now+90s}} {{now-14d}}              ISO 8601 UTC
 *   {{now|ms}} {{now-2h|ms}}                      epoch milliseconds; a JSON string that is only this token
 *                                                 becomes a number (Retell timestamps)
 *   {{now|utc}}                                   "YYYY-MM-DD HH:MM:SS" UTC (ServiceM8 webhook time)
 *   {{now-30d|local}} {{now+1d|date}}             account-local timestamp / date (Australia/Melbourne)
 *   {{now|rfc2822}}                               "Tue, 01 Dec 2026 10:00:00 +0000" (Twilio)
 *   {{sid}} {{uuid}}                              32 random hex chars / a UUID, the same within one render
 * Any other {{name}} comes from `vars` (tenant_id is always set). Unknown names are left in place.
 */
const TOKEN = /\{\{\s*([a-z_][a-z0-9_.]*)([+-]\d+[smhd])?(?:\|(ms|utc|local|date|iso|rfc2822))?\s*\}\}/gi;

export function renderTemplate(
  text: string,
  t: TenantState,
  vars: Record<string, string> = {},
  timeZone = 'Australia/Melbourne',
): string {
  const all: Record<string, string> = {
    tenant_id: t.id,
    sid: randomBytes(16).toString('hex'),
    uuid: randomUUID(),
    ...vars,
  };
  return text.replace(TOKEN, (whole, name: string, delta?: string, fmt?: string) => {
    if (name === 'now') {
      let at = nowFor(t).getTime();
      if (delta) at += Number(delta.slice(0, -1)) * (UNITS[delta.slice(-1)] ?? 0);
      const d = new Date(at);
      switch (fmt) {
        case 'ms':
          return String(at);
        case 'utc':
          return sqlStamp(d, 'UTC');
        case 'local':
          return sqlStamp(d, timeZone);
        case 'date':
          return sqlStamp(d, timeZone).slice(0, 10);
        case 'rfc2822':
          return rfc2822(d);
        default:
          return d.toISOString();
      }
    }
    return all[name] ?? whole;
  });
}

/** Renders every string in a JSON value (one shared {{sid}}/{{uuid}} per call). */
export function renderJson<T>(value: T, t: TenantState, vars: Record<string, string> = {}): T {
  const fixed = { sid: randomBytes(16).toString('hex'), uuid: randomUUID(), ...vars };
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') {
      if (/^\{\{\s*now([+-]\d+[smhd])?\|ms\s*\}\}$/.test(v)) return Number(renderTemplate(v, t, fixed));
      return renderTemplate(v, t, fixed);
    }
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object')
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(value) as T;
}

// ---- delivery ------------------------------------------------------------------------------------------------

export type DeliverInput = {
  vendor: 'ghl' | 'twilio' | 'servicem8' | 'retell' | 'hubspot' | 'web_form';
  /** Webhook path below <n8n>/webhook/. */
  path: string;
  /** JSON payload, or form fields when content_type is form-encoded. */
  payload?: Record<string, unknown>;
  /** Exact bytes to send (wins over payload; used for byte-for-byte redelivery). */
  raw?: string;
  content_type?: 'application/json' | 'application/x-www-form-urlencoded';
  vars?: Record<string, string>;
  /** Sign with a different scheme or not at all (tests of rejection paths). */
  scheme?: SignatureScheme | 'none';
  /** Change the body after signing (to show the signature being rejected). */
  tamper?: boolean;
};

export type DeliverResult = {
  status: number;
  body: string;
  url: string;
  signed_url: string;
  raw: string;
  headers: Record<string, string>;
};

type SideEffect = (t: TenantState, input: DeliverInput, body: Record<string, unknown>) => void;
const sideEffects = new Map<string, SideEffect[]>();

/** Vendors register what their platform records when it sends this webhook (e.g. Twilio opt-outs). */
export function onDeliver(vendor: string, fn: SideEffect): void {
  sideEffects.set(vendor, [...(sideEffects.get(vendor) ?? []), fn]);
}

/** A webhook path below /webhook/: lower-case segments, no dot segments, no encoded characters. */
export const WEBHOOK_PATH = /^[a-z0-9][a-z0-9_-]*(?:\/[a-z0-9][a-z0-9_-]*){0,5}$/;

export class TargetRefused extends Error {}

/**
 * Hosted: refuses any URL that is not one of n8n's production webhook paths (same origin as N8N_PUBLIC_URL or
 * N8N_URL, path /webhook/<WEBHOOK_PATH>, an optional plain query). Local runs accept any http(s) URL, so the
 * tests' stand-in receivers work.
 */
export function assertWebhookTarget(url: string, hosted = config.hosted): URL {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new TargetRefused('callback URL is not a valid URL');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:')
    throw new TargetRefused('callback URL must be http(s)');
  if (!hosted) return u;
  const origins = [config.n8nPublicUrl, config.n8nUrl].map((o) => new URL(o).origin);
  const path = u.pathname.startsWith('/webhook/') ? u.pathname.slice('/webhook/'.length) : '';
  if (
    !origins.includes(u.origin) ||
    u.username ||
    u.password ||
    !WEBHOOK_PATH.test(path) ||
    !/^(?:\?[A-Za-z0-9_.=&-]*)?$/.test(u.search)
  ) {
    throw new TargetRefused('callbacks may only go to n8n webhook paths');
  }
  return u;
}

const publicWebhookUrl = (path: string) =>
  `${config.n8nPublicUrl.replace(/\/$/, '')}/webhook/${path.replace(/^\//, '')}`;

/** The URL the sandbox connects to for a public n8n URL (same path and query, compose-network host). */
function internalUrl(url: string): string {
  const pub = new URL(config.n8nPublicUrl);
  const u = new URL(url);
  if (u.host !== pub.host) return url;
  const inner = new URL(config.n8nUrl);
  u.protocol = inner.protocol;
  u.host = inner.host;
  return u.toString();
}

export async function postSigned(
  url: string,
  raw: string,
  contentType: string,
  headers: Record<string, string>,
  tenant: string,
): Promise<{ status: number; body: string }> {
  const pub = assertWebhookTarget(url);
  const res = await fetch(internalUrl(url), {
    method: 'POST',
    headers: {
      'content-type': contentType,
      'x-backburner-tenant': tenant,
      'x-forwarded-host': pub.host,
      'x-forwarded-proto': pub.protocol.replace(':', ''),
      ...headers,
    },
    body: raw,
    redirect: 'manual',
    signal: AbortSignal.timeout(30_000),
  });
  return { status: res.status, body: await res.text() };
}

export function prepareDelivery(t: TenantState, input: DeliverInput) {
  if (!WEBHOOK_PATH.test(input.path)) throw new TargetRefused('path must be plain segments below /webhook/');
  const contentType =
    input.content_type ??
    (input.vendor === 'twilio' ? 'application/x-www-form-urlencoded' : 'application/json');
  let raw: string;
  let parsed: Record<string, unknown>;
  if (input.raw !== undefined) {
    raw = input.raw;
    parsed = contentType.includes('form') ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw);
  } else {
    parsed = renderJson(input.payload ?? {}, t, input.vars);
    raw = contentType.includes('form')
      ? new URLSearchParams(
          Object.entries(parsed).map(([k, v]): [string, string] => [k, String(v)]),
        ).toString()
      : JSON.stringify(parsed);
  }
  const url = publicWebhookUrl(input.path);
  const scheme = input.scheme ?? SCHEME_BY_VENDOR[input.vendor];
  const signed =
    scheme && scheme !== 'none'
      ? signDelivery({ scheme, url, rawBody: raw, contentType })
      : { url, headers: {} };
  const sent = input.tamper
    ? contentType.includes('form')
      ? `${raw}&Tampered=1`
      : raw.replace(/}\s*$/, ',"tampered":true}')
    : raw;
  return { contentType, raw: sent, parsed, url, signed };
}

/** What the vendor's platform records when it sends this webhook (exported for tests and the console). */
export function applySideEffects(t: TenantState, input: DeliverInput, parsed: Record<string, unknown>): void {
  for (const fx of sideEffects.get(input.vendor) ?? []) fx(t, input, parsed);
}

export async function deliver(t: TenantState, input: DeliverInput): Promise<DeliverResult> {
  const { contentType, raw, parsed, url, signed } = prepareDelivery(t, input);
  applySideEffects(t, input, parsed);
  const res = await postSigned(signed.url, raw, contentType, signed.headers, t.id);
  return { ...res, url, signed_url: signed.url, raw, headers: signed.headers };
}
