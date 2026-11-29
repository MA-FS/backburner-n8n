// Fills the placeholders that scenario payloads may contain:
//   {{tenant_id}}       the visitor's workspace tenant (makes vendor ids unique per run)
//   {{now}}             the run's clock as an ISO timestamp
//   {{now+<n>s}}        the clock plus (or minus, with -) n seconds
const TOKEN = /\{\{\s*(tenant_id|now(?:[+-]\d+s)?)\s*\}\}/g;

export type FillContext = { tenantId: string; now: () => Date };

function fillString(s: string, ctx: FillContext): string {
  return s.replace(TOKEN, (_m, name: string) => {
    if (name === 'tenant_id') return ctx.tenantId;
    const offset = name.length > 3 ? Number(name.slice(3, -1)) : 0;
    return new Date(ctx.now().getTime() + offset * 1000).toISOString();
  });
}

export function fill<T>(value: T, ctx: FillContext): T {
  if (typeof value === 'string') return fillString(value, ctx) as T;
  if (Array.isArray(value)) return value.map((v) => fill(v, ctx)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fill(v, ctx)])) as T;
  }
  return value;
}

/** True when a string still contains an unknown placeholder after filling (a fixture typo). */
export const hasPlaceholder = (s: string) => /\{\{[^}]*\}\}/.test(s);
