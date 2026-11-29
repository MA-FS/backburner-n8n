// Shared-secret checks for the private routes (sandbox admin, LLM gateway). Constant time: both values are
// hashed first, so neither their contents nor their lengths leak through timing.
import { createHash, timingSafeEqual } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';

export const OPS_TOKEN_HEADER = 'x-backburner-ops-token';

const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

export function safeEqual(given: string | undefined | null, expected: string): boolean {
  if (!given || !expected) return false;
  return timingSafeEqual(digest(given), digest(expected));
}

/** Rejects any request whose header does not carry the expected secret (401, nothing else runs). */
export function requireSecret(header: string, expected: () => string, message: string): MiddlewareHandler {
  return async (c, next) => {
    if (!safeEqual(c.req.header(header), expected())) return c.json({ error: message }, 401);
    await next();
  };
}
