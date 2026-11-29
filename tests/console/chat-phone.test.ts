// Free chat's admission, without a database: the pool comes from the fixture's reserved numbers, a taken
// number is skipped, the session keeps its own number, and a refused message writes nothing. The database is
// a stub that answers the admission's queries and records every statement; the same rules under real
// concurrency are in tests/e2e/hosted-limits.test.ts.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import scenarios from '../../fixtures/scenarios.json' with { type: 'json' };

type Stored = {
  live: boolean;
  chatUsed: number;
  chatPhone: string | null;
  workspace: { tenant_id: string; meta: Record<string, unknown>; created_at: Date };
};
const db = vi.hoisted(() => ({
  session: undefined as unknown as Stored,
  /** Numbers other sessions hold. */
  held: [] as string[],
  /** Numbers the sessions of this session's client address hold. */
  clientHolds: 0,
  statements: [] as { sql: string; params: unknown[] }[],
}));

vi.mock('../../src/lib/db.js', () => {
  const query = async (sql: string, params: unknown[] = []) => {
    db.statements.push({ sql, params });
    if (sql.includes('SELECT ip_hash, expires_at, chat_used, chat_phone FROM visitor_sessions')) {
      const s = db.session;
      return {
        rows: s.live
          ? [
              {
                ip_hash: 'client-a',
                expires_at: new Date(Date.now() + 3_600_000),
                chat_used: s.chatUsed,
                chat_phone: s.chatPhone,
              },
            ]
          : [],
      };
    }
    if (sql.includes('FROM tenants') && sql.includes('ORDER BY')) return { rows: [db.session.workspace] };
    if (sql.includes('ip_hash = $1 AND chat_phone IS NOT NULL')) return { rows: [{ n: db.clientHolds }] };
    if (sql.startsWith('SELECT chat_phone AS phone')) {
      const candidates = params[0] as string[];
      return { rows: db.held.filter((p) => candidates.includes(p)).map((phone) => ({ phone })) };
    }
    if (sql.includes('RETURNING chat_used')) return { rows: [{ used: db.session.chatUsed + 1 }] };
    return { rows: [] };
  };
  return {
    pool: { query },
    withTransaction: async <T>(fn: (c: { query: typeof query }) => Promise<T>) => fn({ query }),
    deleteTenants: (c: { query: typeof query }, sql: string, params: unknown[]) => c.query(sql, params),
  };
});
vi.stubGlobal('fetch', async () => new Response('{}'));

const { admitChatMessage, chatPhonePool, chooseChatPhone, eligibleText, REFUSAL_TEXT } = await import(
  '../../src/console/chat.js'
);
const { CLIENT_JS } = await import('../../src/console/views/client.js');
const { chatFits } = await import('../../src/console/gsm7.js');
const { settings } = await import('../../src/console/settings.js');

const reserved = Object.entries(scenarios.phone_allocation)
  .filter(([k]) => /^seed_pool_\d+$/.test(k))
  .map(([, v]) => v);
const SID = 'sessionaaaaaaaaa';
const workspace = (kind: string, extra: Record<string, unknown> = {}) => ({
  tenant_id: `v-${SID}-1`,
  meta: { session: SID, workspace: 1, kind, ...extra },
  created_at: new Date(),
});
const writes = () =>
  db.statements.filter(
    (q) => /^\s*(UPDATE|INSERT|DELETE)/.test(q.sql) && !q.sql.includes('SET chat_phone = NULL'),
  );
const sessionUpdate = () => db.statements.find((q) => q.sql.includes('RETURNING chat_used'))?.params;

beforeEach(() => {
  db.session = { live: true, chatUsed: 0, chatPhone: null, workspace: workspace('idle') };
  db.held = [];
  db.clientHolds = 0;
  db.statements = [];
});

describe('free-chat phone pool', () => {
  it('is every reserved pool number in the scenario fixture, and no scenario customer uses one', () => {
    expect(reserved).toHaveLength(18);
    expect([...chatPhonePool()].sort()).toEqual([...reserved].sort());
    for (const s of scenarios.scenarios) expect(reserved).not.toContain(s.customer_phone);
  });

  it('gives a session without a number the first free one, on the session row, in a new chat workspace', async () => {
    const out = await admitChatMessage(SID, 'hi');
    expect(out).toMatchObject({ ok: true, phone: chatPhonePool()[0], replaced: `v-${SID}-1` });
    expect(sessionUpdate()).toEqual([SID, chatPhonePool()[0]]);
    const tenant = db.statements.find((q) => q.sql.startsWith('INSERT INTO tenants'));
    expect(JSON.parse(tenant?.params[2] as string)).toMatchObject({
      kind: 'chat',
      chat_phone: chatPhonePool()[0],
    });
  });

  it('skips a number another session holds', async () => {
    const [first, second] = chatPhonePool();
    db.held = [first as string];
    expect(await admitChatMessage(SID, 'hi')).toMatchObject({ ok: true, phone: second });
  });

  it('keeps the session’s number and its chat workspace without looking at the pool', async () => {
    const own = chatPhonePool()[5] as string;
    db.session.chatPhone = own;
    db.session.workspace = workspace('chat', { chat_phone: own });
    const out = await admitChatMessage(SID, 'hi');
    expect(out).toMatchObject({ ok: true, phone: own });
    expect(out.ok && out.replaced).toBeFalsy();
    expect(db.statements.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(false);
  });

  it('replaces a chat workspace made for another number', async () => {
    const own = chatPhonePool()[5] as string;
    db.session.chatPhone = own;
    db.session.workspace = workspace('chat', { chat_phone: chatPhonePool()[0] });
    expect(await admitChatMessage(SID, 'hi')).toMatchObject({ ok: true, phone: own, replaced: `v-${SID}-1` });
  });

  it('refuses when every number is taken, and writes nothing', async () => {
    db.held = [...reserved];
    expect(await admitChatMessage(SID, 'hi')).toEqual({ ok: false, reason: 'numbers_in_use' });
    expect(writes()).toEqual([]);
  });

  it('refuses a new number once the sessions of the client address hold their share, and writes nothing', async () => {
    db.clientHolds = settings.freeChat.numbersPerClient;
    expect(await admitChatMessage(SID, 'hi')).toEqual({ ok: false, reason: 'client_numbers' });
    expect(writes()).toEqual([]);
    db.clientHolds = settings.freeChat.numbersPerClient - 1;
    expect(await admitChatMessage(SID, 'hi')).toMatchObject({ ok: true });
  });

  it('refuses a session whose allowance is used up before reserving anything', async () => {
    db.session.chatUsed = settings.freeChat.messagesPerSession;
    expect(await admitChatMessage(SID, 'hi')).toEqual({ ok: false, reason: 'session_limit' });
    expect(db.statements.some((q) => q.sql.includes('pg_advisory_xact_lock'))).toBe(false);
    expect(writes()).toEqual([]);
  });

  it('refuses a session that is no longer live', async () => {
    db.session.live = false;
    expect(await admitChatMessage(SID, 'hi')).toEqual({ ok: false, reason: 'session_ended' });
    expect(writes()).toEqual([]);
  });

  it('chooses from the pool only', () => {
    expect(chooseChatPhone(['+61491570001', '+61491570002'], new Set(['+61491570001']))).toBe('+61491570002');
    expect(chooseChatPhone([], new Set())).toBeNull();
  });
});

describe('free-chat text length', () => {
  it('counts SMS segments on the text as sent, as the composer does', async () => {
    settings.freeChat.enabled = true;
    try {
      // 150 UTF-16 units outside GSM-7: three UCS-2 segments, though far under the character limit.
      expect(await eligibleText('ž'.repeat(150))).toEqual({ ok: false, reason: 'too_long' });
      expect(await eligibleText('ž'.repeat(134))).toMatchObject({ ok: true });
      // Whitespace collapses before counting: 306 septets once the runs are single spaces.
      const spaced = `  ${'a'.repeat(300)}\n\n   ${'b'.repeat(5)}  `;
      expect(await eligibleText(spaced)).toEqual({ ok: true, text: `${'a'.repeat(300)} ${'b'.repeat(5)}` });
      expect(await eligibleText(`${'a'.repeat(300)} ${'b'.repeat(6)}`)).toEqual({
        ok: false,
        reason: 'too_long',
      });
    } finally {
      settings.freeChat.enabled = false;
    }
    // The composer runs the same rule in the browser, and the refusal names both limits.
    expect(CLIENT_JS).toContain(chatFits.toString());
    expect(REFUSAL_TEXT.too_long).toMatch(/306 .*134/);
  });
});
