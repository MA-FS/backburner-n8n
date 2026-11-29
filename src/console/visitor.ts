// How a request becomes a visitor session: the signed session cookie, and for admitting a new visitor, the
// client address the per-client creation rate counts (kept only as a keyed hash). Sessions themselves, their
// workspaces and admission live in sessions.ts.
import { createHmac } from 'node:crypto';
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context } from 'hono';
import { getSignedCookie, setSignedCookie } from 'hono/cookie';
import { type Admission, admitSession, visitSession } from './sessions.js';
import { settings } from './settings.js';

const COOKIE = 'bb_session';
const SID = /^[a-z0-9]{16}$/;

/**
 * The client address for rate limiting. Hosted, it is the header the edge proxy sets (Fly-Client-IP by
 * default; the proxy overwrites whatever the client sent). Locally it is the socket peer. IPv6 addresses
 * are cut to their /64, the block one subscriber controls.
 */
export function clientAddress(c: Context): string | null {
  let ip: string | undefined;
  if (settings.clientIpHeader) ip = c.req.header(settings.clientIpHeader)?.trim();
  else {
    try {
      ip = getConnInfo(c).remote.address;
    } catch {
      ip = undefined;
    }
  }
  if (!ip) return null;
  ip = ip.replace(/^::ffff:/, '');
  if (ip.includes(':')) {
    const parts = ip.split('::')[0]?.split(':') ?? [];
    const full = ip.includes('::') ? [...parts, ...Array(8 - parts.length).fill('0')] : ip.split(':');
    ip = `${full.slice(0, 4).join(':')}::/64`;
  }
  return ip;
}

export const hashAddress = (ip: string | null): string | null =>
  ip ? createHmac('sha256', settings.sessionSecret).update(ip).digest('hex').slice(0, 32) : null;

/** Resolves the visitor's session from the signed cookie, or admits a new one and sets its cookie. */
export async function resolveSession(c: Context): Promise<Admission> {
  const cookie = await getSignedCookie(c, settings.sessionSecret, COOKIE);
  const sid = typeof cookie === 'string' && SID.test(cookie) ? cookie : undefined;
  const session = sid ? await visitSession(sid) : undefined;
  if (session) return { ok: true, session };
  const admitted = await admitSession('visitor', hashAddress(clientAddress(c)));
  if (!admitted.ok) return admitted;
  await setSignedCookie(c, COOKIE, admitted.session.sid, settings.sessionSecret, {
    path: '/',
    httpOnly: true,
    sameSite: 'Lax',
    secure: settings.cookieSecure,
    maxAge: settings.session.ttlMinutes * 60,
  });
  return admitted;
}
