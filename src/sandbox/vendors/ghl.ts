// GoHighLevel API v2 mock (https://services.leadconnectorhq.com), mounted at /vendors/ghl.
// Shapes follow the official OpenAPI specs (github.com/GoHighLevel/highlevel-api-docs, apps/*.json) and the
// marketplace docs, checked 2026-11-28. Known differences are listed in docs/INTEGRATIONS.md.
//
// Route families live in ghl/: contacts and conversations, opportunities, calendars. This module adds the
// OAuth token endpoint, authentication, the Version header check and the documented rate limits.
import { ids } from './core.js';
import { doc, GHL_BASE, GHL_BASELINE } from './ghl/account.js';
import { calendarRoutes } from './ghl/calendars.js';
import { contactRoutes, conversationRoutes } from './ghl/contacts.js';
import { opportunityRoutes } from './ghl/opportunities.js';
import type { RouteDef, VendorDef } from './mount.js';

export { GHL_BASELINE };

const DOCS = 'https://marketplace.gohighlevel.com/docs/';

/** Version header documented per API family (contacts/opportunities vs conversations/calendars). */
const GHL_VERSIONS = {
  contacts: '2021-07-28',
  opportunities: '2021-07-28',
  conversations: '2021-04-15',
  calendars: '2021-04-15',
} as const;
const KNOWN_VERSIONS = new Set(['2021-04-15', '2021-07-28']);

const GHL_TOKEN = process.env.GHL_TOKEN ?? 'ghl-local-private-integration-token';
const GHL_OAUTH_CLIENT = {
  client_id: process.env.GHL_CLIENT_ID ?? 'ghl-local-client-id',
  client_secret: process.env.GHL_CLIENT_SECRET ?? 'ghl-local-client-secret',
};

const oauthToken: RouteDef = {
  method: 'POST',
  path: '/oauth/token',
  summary: 'Exchange or refresh an OAuth access token (refresh tokens rotate on use)',
  doc: doc('oauth', 'get-access-token'),
  public: true,
  handler: (x) => {
    const b = x.body;
    if (b.client_id !== GHL_OAUTH_CLIENT.client_id || b.client_secret !== GHL_OAUTH_CLIENT.client_secret) {
      return x.c.json({ statusCode: 401, message: 'Invalid client credentials', error: 'Unauthorized' }, 401);
    }
    x.tenant.meta['ghl:refresh'] ??= new Map();
    const refresh = x.tenant.meta['ghl:refresh'];
    if (b.grant_type === 'refresh_token') {
      const token = String(b.refresh_token ?? '');
      // Seeded refresh token for the demo app install; any token issued earlier works exactly once.
      const valid = token === 'ghl-local-refresh-token' ? !refresh.has(token) : refresh.get(token) === true;
      if (!valid)
        return x.c.json({ statusCode: 400, message: 'Invalid refresh token', error: 'Bad Request' }, 400);
      refresh.set(token, false);
    } else if (b.grant_type !== 'authorization_code' && b.grant_type !== 'client_credentials') {
      return x.c.json(
        {
          statusCode: 422,
          message: ['grant_type must be one of authorization_code, refresh_token, client_credentials'],
          error: 'Unprocessable Entity',
        },
        422,
      );
    }
    const access = `ghl-at-${ids.ghl()}`;
    const next = `ghl-rt-${ids.ghl()}`;
    refresh.set(next, true);
    x.tenant.meta['ghl:access'] ??= new Map();
    x.tenant.meta['ghl:access'].set(access, Date.now() + 86_399_000);
    return x.c.json({
      access_token: access,
      token_type: 'Bearer',
      expires_in: 86399,
      refresh_token: next,
      scope:
        'contacts.write opportunities.write conversations/message.write calendars.readonly calendars/events.write',
      userType: b.user_type ?? 'Location',
      locationId: GHL_BASELINE.location.id,
      companyId: 'cmp-backburner-demo',
      userId: GHL_BASELINE.users[1]?.id,
    });
  },
};

function versionFamily(path: string): keyof typeof GHL_VERSIONS | undefined {
  const seg = path.split('/')[1];
  return seg && seg in GHL_VERSIONS ? (seg as keyof typeof GHL_VERSIONS) : undefined;
}

const ghlRateHeaders =
  (name: 'burst' | 'daily') =>
  (max: number, remaining: number, resetMs: number): Record<string, string> =>
    name === 'burst'
      ? {
          'x-ratelimit-max': String(max),
          'x-ratelimit-remaining': String(Math.max(remaining, 0)),
          'x-ratelimit-interval-milliseconds': '10000',
        }
      : {
          'x-ratelimit-limit-daily': String(max),
          'x-ratelimit-daily-remaining': String(Math.max(remaining, 0)),
          'x-ratelimit-daily-reset': String(Math.max(resetMs, 0)),
        };

export const ghl: VendorDef = {
  id: 'ghl',
  title: 'GoHighLevel (LeadConnector) API v2',
  baseUrl: GHL_BASE,
  docs: DOCS,
  errorBody: (status, message, extra) => {
    if (status === 401)
      return {
        statusCode: 401,
        message: message === 'Unauthorized' ? 'Invalid token: access token is invalid' : message,
        error: 'Unauthorized',
      };
    if (status === 429) return { statusCode: 429, message: 'Too Many Requests' };
    const body: Record<string, unknown> = { statusCode: status, message };
    if (extra?.existingId) body.meta = { existingId: extra.existingId };
    return body;
  },
  auth: (x) => {
    const header = x.c.req.header('authorization') ?? '';
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1]?.trim();
    const issued = x.tenant.meta['ghl:access']?.get(token ?? '');
    if (token && (token === GHL_TOKEN || (issued !== undefined && issued > Date.now()))) return { token };
    return x.c.json(
      { statusCode: 401, message: 'Invalid token: access token is invalid', error: 'Unauthorized' },
      401,
    );
  },
  preflight: (x) => {
    if (x.route.public) return undefined;
    const sent = x.c.req.header('version');
    if (!sent) return x.c.json({ statusCode: 400, message: 'Version header is required' }, 400);
    if (!KNOWN_VERSIONS.has(sent))
      return x.c.json({ statusCode: 400, message: `Unsupported Version ${sent}` }, 400);
    const family = versionFamily(x.route.path);
    const documented = family ? GHL_VERSIONS[family] : undefined;
    if (documented && sent !== documented) {
      if (process.env.SANDBOX_STRICT_GHL_VERSION === '1') {
        return x.c.json(
          {
            statusCode: 400,
            message: `Version ${sent} is not supported for this endpoint; use ${documented}`,
          },
          400,
        );
      }
      x.c.header('x-sandbox-warning', `Version ${sent} sent; this endpoint documents ${documented}`);
    }
    return undefined;
  },
  rateLimits: [
    { name: 'burst', max: 100, intervalMs: 10_000, headers: ghlRateHeaders('burst') },
    { name: 'daily', max: 200_000, intervalMs: 86_400_000, headers: ghlRateHeaders('daily') },
  ],
  routes: [oauthToken, ...contactRoutes, ...opportunityRoutes, ...conversationRoutes, ...calendarRoutes],
};
