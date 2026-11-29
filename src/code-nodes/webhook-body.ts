// Reading a vendor webhook's body. Vendors sign the exact bytes they posted, so each inbound workflow takes the
// raw body from the Webhook node (option "Raw Body") and passes it, untouched, to sub-verify-signature and to
// the inbox digest. The parsed body is only for routing. These are the pure steps of those readers (form
// bodies parse with parseFormBody in signatures.ts); reading the binary, and the header and URL envelope, stay
// visible in each workflow's node.
import { createHash } from 'node:crypto';

/** SHA-256 of the raw body, hex. The inbox stores it next to the vendor's event id. */
export function bodyDigest(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

/**
 * The body of a JSON webhook (GHL, Retell). n8n's parsed body is used when it is a non-empty object; otherwise
 * the raw bytes are parsed, and a body that is not JSON reads as {}.
 */
export function jsonWebhookBody(parsed: unknown, raw: string): unknown {
  if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) return parsed;
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

/** Fields as application/x-www-form-urlencoded, in their own order: a body or query string n8n has already
 *  parsed, written back the way it was posted. */
export function formEncode(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
}
