// Runtime configuration for the sandbox / console process, read once from the environment.
export type Role = 'all' | 'sandbox' | 'console';
export type LlmMode = 'replay' | 'hybrid' | 'live' | 'record';

function oneOf<T extends string>(
  name: string,
  value: string | undefined,
  allowed: readonly T[],
  fallback: T,
): T {
  const v = (value ?? '').trim();
  if (!v) return fallback;
  if ((allowed as readonly string[]).includes(v)) return v as T;
  throw new Error(`${name} must be one of ${allowed.join(', ')} (got "${v}")`);
}

/** An on/off environment flag: 1, true, yes or on (any case) is on; anything else, or unset, is off. */
export const flag = (value: string | undefined) =>
  ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());

/** The local defaults below are public; a hosted process refuses to start with any of them. */
export const LOCAL_OPS_TOKEN = 'ops-local-token';
export const LOCAL_GATEWAY_KEY = 'sandbox-gateway';

export const config = {
  port: Number(process.env.PORT ?? 3000),
  role: oneOf<Role>('ROLE', process.env.ROLE, ['all', 'sandbox', 'console'], 'all'),
  /**
   * Hosted mode (PUBLIC_DEMO=true): the process is part of the public demo. Secrets must be real, debug
   * routes are off, and vendor callbacks may only reach n8n's webhook paths. See assertHostedConfig().
   */
  hosted: flag(process.env.PUBLIC_DEMO),
  databaseUrl: process.env.DATABASE_URL ?? 'postgres://app:app-local@localhost:5432/app',
  n8nUrl: process.env.N8N_URL ?? 'http://localhost:5678',
  n8nPublicUrl: process.env.N8N_PUBLIC_URL ?? 'http://localhost:5678',
  mailpitUrl: process.env.MAILPIT_URL ?? 'http://localhost:8025',
  fixturesDir: process.env.FIXTURES_DIR ?? `${process.cwd()}/fixtures`,
  /** Shared by n8n, the sandbox and the console: gates the ops webhooks and every sandbox admin route. */
  opsToken: process.env.OPS_WEBHOOK_TOKEN ?? LOCAL_OPS_TOKEN,
  llm: {
    mode: oneOf<LlmMode>('LLM_MODE', process.env.LLM_MODE, ['replay', 'hybrid', 'live', 'record'], 'replay'),
    apiKey: process.env.ANTHROPIC_API_KEY ?? '',
    /** What n8n's Anthropic credential sends as x-api-key to the gateway (never the real key). */
    gatewayKey: process.env.LLM_GATEWAY_KEY ?? LOCAL_GATEWAY_KEY,
    upstream: process.env.ANTHROPIC_UPSTREAM_URL ?? 'https://api.anthropic.com',
    dailyUsdCap: Number(process.env.LLM_DAILY_USD_CAP ?? 2),
    timeoutMs: Number(process.env.LLM_TIMEOUT_MS ?? 30_000),
    maxTokensCap: Number(process.env.LLM_MAX_TOKENS_CAP ?? 1024),
  },
  sandbox: {
    /** Largest request body the vendor mocks and the LLM gateway accept (413 beyond it). */
    maxBodyBytes: Number(process.env.SANDBOX_MAX_BODY_BYTES ?? 4 * 1024 * 1024),
    /** A mock tenant with no requests for this long is evicted (the `local` tenant never is). */
    tenantIdleMs: Number(process.env.SANDBOX_TENANT_IDLE_MS ?? 3 * 60 * 60 * 1000),
  },
};

/** Problems that make a hosted process unsafe to run; empty when it may start. */
export function hostedConfigProblems(c: typeof config = config): string[] {
  if (!c.hosted) return [];
  const problems: string[] = [];
  if (c.opsToken === LOCAL_OPS_TOKEN || c.opsToken.length < 32)
    problems.push('OPS_WEBHOOK_TOKEN must be set to a fresh random value of at least 32 characters');
  if (c.role !== 'console' && (c.llm.gatewayKey === LOCAL_GATEWAY_KEY || c.llm.gatewayKey.length < 32))
    problems.push('LLM_GATEWAY_KEY must be set to a fresh random value of at least 32 characters');
  if (!c.databaseUrl || c.databaseUrl.includes('app-local'))
    problems.push('DATABASE_URL must point at the hosted database, not the local default');
  if (c.llm.mode === 'record') problems.push('LLM_MODE=record writes files and is for development only');
  return problems;
}

/** Throws when PUBLIC_DEMO=true and any hosted requirement is missing: the process does not start. */
export function assertHostedConfig(c: typeof config = config): void {
  const problems = hostedConfigProblems(c);
  if (problems.length) throw new Error(`PUBLIC_DEMO=true but: ${problems.join('; ')}`);
}
