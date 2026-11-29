// After a free-chat text the console watches for Sam's reply. The watch always ends, with the reply, with the
// reason when the turn deliberately sent nothing, or with a fallback the phone shows: a look that fails is tried again, a look that never answers cannot hold the watch
// open past its timeout, and the phone shows the fallback even when storing it fails. A newer message's
// watch replaces an older one, and the older one's late outcome changes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({
  /** Looks still to fail before one answers. */
  failLooks: 0,
  /** Looks still to hang (never answer) before one answers. */
  hangLooks: 0,
  replied: false,
  /** When Sam's reply was stored (epoch ms); a look finds it only when it looks back that far. */
  repliedAt: null as number | null,
  /** What the look reports as a deliberate no-reply (opted_out, suppressed, no_reply_needed), if any. */
  noReply: null as string | null,
  failWrites: false,
  /** Outcome writes, as [tenant, outcome, message number]. */
  outcomeWrites: [] as unknown[][],
}));
vi.mock('../../src/lib/db.js', () => ({
  pool: {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('AS replied')) {
        if (db.hangLooks > 0) {
          db.hangLooks--;
          return new Promise(() => {});
        }
        if (db.failLooks > 0) {
          db.failLooks--;
          throw new Error('connection terminated unexpectedly');
        }
        const since = (params[2] as Date).getTime();
        const replied = db.replied || (db.repliedAt !== null && db.repliedAt >= since);
        return { rows: [{ replied, no_reply: db.noReply, incident: false }] };
      }
      if (sql.includes('chat_fallback')) {
        db.outcomeWrites.push(params);
        if (db.failWrites) throw new Error('connection terminated unexpectedly');
        return { rows: [] };
      }
      if (sql.includes('llm_calls')) return { rows: [{ usd: 0 }] };
      return { rows: [] };
    },
  },
  withTransaction: async () => undefined,
}));

const { cancelAwait, deliverChat, isAwaitingReply, watchForReply } = await import(
  '../../src/console/chat.js'
);
const { phoneView } = await import('../../src/console/workspace-view.js');
const { settings } = await import('../../src/console/settings.js');
const tenant = 'v-chatreplytests01-1';
const PHONE = '+61491579455';
const TIMEOUT = settings.freeChat.replyTimeoutMs;
const session = {
  sid: 'chatreplytests01',
  tenantId: tenant,
  meta: { session: 'chatreplytests01', workspace: 1, kind: 'chat' as const, chat_phone: PHONE },
  expiresAt: new Date(Date.now() + 3_600_000),
  createdAt: new Date(),
  chatUsed: 1,
};
/** What the phone pane shows as the chat's fallback. */
const shown = async () => (await phoneView(session)).chat.fallback;

beforeEach(() => {
  vi.useFakeTimers();
  Object.assign(db, {
    failLooks: 0,
    hangLooks: 0,
    replied: false,
    repliedAt: null,
    noReply: null,
    failWrites: false,
    outcomeWrites: [],
  });
});
afterEach(() => {
  cancelAwait(tenant);
  vi.useRealTimers();
});

describe('waiting for Sam’s reply', () => {
  it('looks again after a failed look and ends when the reply is there', async () => {
    db.failLooks = 2;
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(isAwaitingReply(tenant)).toBe(true);
    db.replied = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isAwaitingReply(tenant)).toBe(false);
    expect(db.outcomeWrites).toEqual([]);
    expect(await shown()).toBeUndefined();
  });

  it('records the no-reply fallback at the deadline even when every look failed', async () => {
    db.failLooks = Number.POSITIVE_INFINITY;
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(TIMEOUT + 3_000);
    expect(isAwaitingReply(tenant)).toBe(false);
    expect(db.outcomeWrites).toEqual([[tenant, 'no_reply', '1']]);
  });

  it('ends at its timeout while a look never answers', async () => {
    db.hangLooks = Number.POSITIVE_INFINITY;
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(TIMEOUT + 3_000);
    expect(isAwaitingReply(tenant)).toBe(false);
    expect(await shown()).toBe('no_reply');
  });

  it('keeps looking after a look that never answered', async () => {
    db.hangLooks = 1;
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(isAwaitingReply(tenant)).toBe(true);
    db.replied = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isAwaitingReply(tenant)).toBe(false);
  });

  it('shows the fallback on the phone when storing it fails', async () => {
    db.failWrites = true;
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(TIMEOUT + 3_000);
    expect(db.outcomeWrites).toHaveLength(1);
    expect(isAwaitingReply(tenant)).toBe(false);
    expect(await shown()).toBe('no_reply');
  });

  it('a newer message replaces the watch while a look is out, and the older one changes nothing', async () => {
    db.hangLooks = 1;
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(2_000); // message 1's look is out and never answers
    watchForReply(tenant, PHONE, 2);
    watchForReply(tenant, PHONE, 1); // a late start for the older message is ignored
    await vi.advanceTimersByTimeAsync(TIMEOUT - 1_000); // past message 1's timeout, not message 2's
    expect(isAwaitingReply(tenant)).toBe(true);
    expect(db.outcomeWrites).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(isAwaitingReply(tenant)).toBe(false);
    // Stored only while message 2 is still the workspace's latest.
    expect(db.outcomeWrites).toEqual([[tenant, 'no_reply', '2']]);
  });

  it('shows Sam typing, not the last message’s fallback, while a new message is being delivered', async () => {
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(TIMEOUT + 3_000);
    expect(await shown()).toBe('no_reply');
    let deliver = (_: Response) => {};
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (deliver = resolve)));
    const sent = deliverChat(
      { ok: true, session: { ...session, chatUsed: 2 }, phone: PHONE, message: 2 },
      'hi',
    );
    await vi.advanceTimersByTimeAsync(100);
    expect(isAwaitingReply(tenant)).toBe(true);
    expect(await shown()).toBeUndefined();
    deliver(Response.json({ status: 200, body: '', raw: '{}' }));
    expect(await sent).toEqual({ ok: true });
    vi.unstubAllGlobals();
  });

  it('sees a reply stored before delivery was acknowledged', async () => {
    let acknowledge = (_: Response) => {};
    vi.stubGlobal('fetch', () => new Promise<Response>((resolve) => (acknowledge = resolve)));
    const sent = deliverChat({ ok: true, session, phone: PHONE, message: 1 }, 'hi');
    await vi.advanceTimersByTimeAsync(4_500);
    db.repliedAt = Date.now(); // Sam answered while the webhook call was still open
    await vi.advanceTimersByTimeAsync(1_000);
    acknowledge(Response.json({ status: 200, body: '', raw: '{}' }));
    expect(await sent).toEqual({ ok: true });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(isAwaitingReply(tenant)).toBe(false);
    expect(db.outcomeWrites).toEqual([]);
    expect(await shown()).toBeUndefined();
    vi.unstubAllGlobals();
  });

  it('ends at once when the visitor opted out, and says so instead of blaming a limit', async () => {
    watchForReply(tenant, PHONE, 1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isAwaitingReply(tenant)).toBe(true);
    db.noReply = 'opted_out';
    await vi.advanceTimersByTimeAsync(2_000);
    expect(isAwaitingReply(tenant)).toBe(false);
    expect(await shown()).toBe('opted_out');
    expect(db.outcomeWrites).toEqual([[tenant, 'opted_out', '1']]);
  });

  it.each(['no_reply_needed', 'suppressed'])(
    'ends at once when the turn ended without a text (%s)',
    async (why) => {
      db.noReply = why;
      watchForReply(tenant, PHONE, 1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(isAwaitingReply(tenant)).toBe(false);
      expect(db.outcomeWrites).toEqual([[tenant, why, '1']]);
    },
  );

  it('looks for every turn that ends without a text', async () => {
    const { NO_REPLY_EVENTS } = await import('../../src/console/chat.js');
    expect([...NO_REPLY_EVENTS].sort()).toEqual([
      'agent.turn_skipped',
      'guard.autoresponder',
      'guard.suppressed',
      'optout.recorded',
    ]);
  });
});
