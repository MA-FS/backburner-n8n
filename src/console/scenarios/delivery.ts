// Delivers vendor webhooks exactly as each vendor would, through the sandbox's `/vendors/_admin/deliver`.
//
// The sandbox owns the signing schemes and demo secrets (src/sandbox/vendors/signing.ts) and records what the
// vendor's platform knows when it sends the webhook (for example the GHL contact and conversation, or the
// Retell call for get-call). It signs over the public URL n8n advertises, appends the ServiceM8 callback
// token and posts to n8n on the private network. The console only ever sends the bytes it built.
import { TENANT_HEADER } from '../../../contracts/common.js';
import { settings } from '../settings.js';

export type WebhookVendor = 'ghl' | 'twilio' | 'servicem8' | 'retell' | 'web_form';

export class SignerUnavailable extends Error {}

export type Delivered = { status: number; body: string; raw: string };

/** What to send: exact bytes (a redelivery, free chat), or a payload / fixture the sandbox renders. */
export type DeliveryBody = { raw: string } | { payload: Record<string, unknown> } | { fixture: string };

/**
 * Signs and sends one webhook through the sandbox. Payloads and fixtures are rendered there, on the tenant's
 * demo clock ({{now}}, {{now-240s|ms}}, {{tenant_id}}, ...); the bytes actually sent come back as `raw`, so a
 * redelivery can resend them unchanged.
 */
export async function deliverWebhook(
  vendor: WebhookVendor,
  path: string,
  body: DeliveryBody,
  contentType: string,
  tenantId: string,
  timeoutMs = 30_000,
): Promise<Delivered> {
  const res = await fetch(`${settings.sandboxUrl}/vendors/_admin/deliver`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-backburner-ops-token': settings.opsToken,
      [TENANT_HEADER]: tenantId,
    },
    body: JSON.stringify({ tenant: tenantId, vendor, path, content_type: contentType, ...body }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const out = (await res.json().catch(() => ({}))) as {
    status?: number;
    body?: string;
    raw?: string;
    error?: string;
  };
  if (res.status === 404) throw new SignerUnavailable('the sandbox has no webhook delivery route');
  if (!res.ok || typeof out.status !== 'number')
    throw new Error(out.error ?? `sandbox delivery failed: HTTP ${res.status}`);
  return { status: out.status, body: out.body ?? '', raw: out.raw ?? '' };
}

/** Parses delivered bytes back into the payload (for the phone pane). */
export function decodeBody(raw: string, contentType: string): Record<string, unknown> {
  if (contentType === 'application/x-www-form-urlencoded')
    return Object.fromEntries(new URLSearchParams(raw));
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** Serialises a payload the way the vendor sends it. */
export function encodeBody(payload: Record<string, unknown>, contentType: string): string {
  if (contentType === 'application/x-www-form-urlencoded') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(payload))
      params.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    return params.toString();
  }
  return JSON.stringify(payload);
}
