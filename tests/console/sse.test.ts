// The live feed: every event reaches the page once and in id order, including one that commits after an
// event with a higher id (while connected and across a reconnect); a long backlog is read a page at a time
// and only as fast as the browser takes it; a burst of notifications is one read; and a feed whose browser
// goes away gives back its slot and its subscription at once, even while it is still subscribing or reading.
// The feed's table is a stub in which a test decides which events have committed.
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ConsoleEvent } from '../../contracts/events.js';
import type { HubMessage } from '../../src/console/feed.js';

const feed = vi.hoisted(() => ({
  /** Committed events, any order. */
  committed: [] as ConsoleEvent[],
  listener: undefined as ((msg: HubMessage) => void) | undefined,
  unsubscribed: 0,
  /** Resolves when the hub is listening. */
  ready: Promise.resolve(),
  /** While set, every read waits for it. */
  hold: undefined as Promise<void> | undefined,
  reads: [] as { kind: 'after' | 'recent'; limit: number }[],
}));

vi.mock('../../src/console/feed.js', () => {
  const sorted = () => [...feed.committed].sort((a, b) => a.event_id - b.event_id);
  return {
    subscribe: (_tenant: string, listener: (msg: HubMessage) => void) => {
      feed.listener = listener;
      return { ready: feed.ready, unsubscribe: () => void feed.unsubscribed++ };
    },
    eventsFor: async (_tenant: string, after: number, limit: number) => {
      feed.reads.push({ kind: 'after', limit });
      await feed.hold;
      return sorted()
        .filter((e) => e.event_id > after)
        .slice(0, limit);
    },
    recentEvents: async (_tenant: string, atMost: number, _seconds: number, limit: number) => {
      feed.reads.push({ kind: 'recent', limit });
      await feed.hold;
      return sorted()
        .filter((e) => e.event_id <= atMost)
        .slice(-limit);
    },
  };
});

const sse = await import('../../src/console/sse.js');
const { eventStream, PAGE } = sse;
const { closeStreamsFor, openStreamCount } = await import('../../src/console/streams.js');
const { settings } = await import('../../src/console/settings.js');
const { traceSlot } = await import('../../src/console/views/client.js');

const tenant = 'v-ssefeedtests0001-1';
const session = {
  sid: 'ssefeedtests0001',
  tenantId: tenant,
  meta: { session: 'ssefeedtests0001', workspace: 1, kind: 'idle' as const },
  expiresAt: new Date(Date.now() + 3_600_000),
  createdAt: new Date(),
  chatUsed: 0,
};
const ev = (event_id: number): ConsoleEvent => ({
  event_id,
  tenant_id: tenant,
  client_id: 'stringybark-plumbing',
  type: 'sms.sent',
  summary: `event ${event_id}`,
  workflow_id: null,
  execution_id: null,
  node: null,
  conversation_id: null,
  contact_id: null,
  payload: {},
  created_at: new Date().toISOString(),
});
const commit = (...ids: number[]) => {
  feed.committed.push(...ids.map(ev));
  for (const id of ids) feed.listener?.({ kind: 'event', event_id: id });
};

const app = new Hono();
app.get('/events/stream', (c) => eventStream(c, session));

/** A browser tab on the feed: what it was sent, and the trace as the page shows it. */
async function tab(headers: Record<string, string> = {}, shown: number[] = []) {
  const res = await app.request(`/events/stream?w=${tenant}`, { headers });
  const reader = res.body?.getReader();
  if (!reader) throw new Error('no stream');
  const decoder = new TextDecoder();
  let text = '';
  const page = [...shown];
  const sent = () => [...text.matchAll(/event: trace\ndata: (.*)\nid: (\d+)\n/g)];
  /** The feed ended the response itself (not this tab giving up on it). */
  let ended = false;
  const read = async (until: () => boolean, ms = 2000) => {
    let gaveUp = false;
    const giveUp = setTimeout(() => {
      gaveUp = true;
      void reader.cancel();
    }, ms);
    try {
      while (!until()) {
        const { value, done } = await reader.read();
        if (done) {
          ended = !gaveUp;
          break;
        }
        text += decoder.decode(value, { stream: true });
      }
    } finally {
      clearTimeout(giveUp);
    }
  };
  return {
    /** Reads until `n` trace events have been sent in all. */
    upTo: (n: number) => read(() => sent().length >= n),
    upToEvent: (name: string) => read(() => text.includes(`event: ${name}\n`)),
    /** Reads until the response ends; true when it did within `ms`. */
    toEnd: async (ms = 1000) => {
      await read(() => false, ms);
      return ended;
    },
    /** The event ids the feed sent, in order. */
    sent: () => sent().map((m) => (JSON.parse(m[1] as string) as ConsoleEvent).event_id),
    /** The last SSE id (what the browser resumes from). */
    lastId: () => Number(sent().at(-1)?.[2] ?? 0),
    /** The trace rows in page order, placed as the page places them. */
    trace: () => {
      for (const id of sent()
        .map((m) => (JSON.parse(m[1] as string) as ConsoleEvent).event_id)
        .slice(page.length - shown.length)) {
        const slot = traceSlot(page, id);
        if (slot === 'drop') page.push(Number.NaN);
        else if (slot === 'end') page.push(id);
        else page.splice(page.indexOf(slot), 0, id);
      }
      return page.filter((x) => !Number.isNaN(x));
    },
    text: () => text,
    close: () => reader.cancel(),
  };
}

afterEach(() => {
  vi.useRealTimers();
  settings.streams.maxSeconds = 600;
  feed.committed = [];
  feed.unsubscribed = 0;
  feed.ready = Promise.resolve();
  feed.hold = undefined;
  feed.reads = [];
});

describe('live feed', () => {
  it('sends what was written after the cursor, once each, in order', async () => {
    commit(1, 2, 3);
    const t = await tab({ 'last-event-id': '1' }, [1]);
    await t.upTo(3); // 1 again (the recent window), then 2 and 3
    await t.close();
    expect(t.trace()).toEqual([1, 2, 3]);
  });

  it('delivers an event that commits after a newer one while the tab is connected', async () => {
    commit(5);
    const t = await tab({}, []);
    await t.upTo(1);
    commit(8); // 7 has its id but has not committed yet
    await t.upTo(2);
    commit(7);
    await t.upTo(3);
    await t.close();
    expect(t.sent()).toEqual([5, 8, 7]);
    expect(t.trace()).toEqual([5, 7, 8]);
  });

  it('delivers an event that commits after a newer one across a reconnect', async () => {
    commit(5, 6, 8);
    const first = await tab({ 'last-event-id': '5' }, [5]);
    await first.upTo(3);
    await first.close();
    const shown = first.trace();
    expect(shown).toEqual([5, 6, 8]);
    expect(first.lastId()).toBe(8);
    commit(7);
    const again = await tab({ 'last-event-id': String(first.lastId()) }, shown);
    await again.upTo(4);
    await again.close();
    expect(again.sent()).toContain(7);
    expect(again.trace()).toEqual([5, 6, 7, 8]);
  });

  it('reads a long backlog a page at a time, only as fast as the tab takes it', async () => {
    commit(...Array.from({ length: PAGE * 2 + 100 }, (_, i) => i + 1));
    const t = await tab();
    await t.upTo(5);
    await new Promise((r) => setTimeout(r, 100)); // the tab stops reading
    const afterReads = feed.reads.filter((r) => r.kind === 'after').length;
    expect(afterReads).toBe(1);
    await t.upTo(PAGE * 2 + 100);
    await t.close();
    expect(t.sent()).toEqual(Array.from({ length: PAGE * 2 + 100 }, (_, i) => i + 1));
    expect(feed.reads.every((r) => r.limit <= PAGE)).toBe(true);
    expect(feed.reads.filter((r) => r.kind === 'after').length).toBe(3);
  });

  it('reads once for a burst of notifications', async () => {
    commit(1);
    const t = await tab();
    await t.upTo(1);
    let release = () => {};
    feed.hold = new Promise<void>((r) => {
      release = r;
    });
    commit(2); // wakes the reader, which is now held in its read
    await vi.waitFor(() => expect(feed.reads.length).toBeGreaterThan(2));
    const before = feed.reads.length;
    for (let i = 3; i <= 50; i++) commit(i);
    feed.hold = undefined;
    release();
    await t.upTo(50);
    await t.close();
    expect(t.sent()).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
    // the held pass, then one more for the whole burst
    expect(feed.reads.length - before).toBeLessThanOrEqual(3);
  });

  it('replays at most the newest page of the recent window', async () => {
    commit(...Array.from({ length: PAGE + 50 }, (_, i) => i + 1));
    const t = await tab({ 'last-event-id': String(PAGE + 50) });
    await t.upTo(PAGE);
    await t.close();
    expect(t.sent()).toEqual(Array.from({ length: PAGE }, (_, i) => i + 51));
  });

  it('gives back its slot and its subscription at once when the tab leaves during the first read', async () => {
    let release = () => {};
    feed.hold = new Promise<void>((r) => {
      release = r;
    });
    const t = await tab();
    await t.upToEvent('hello');
    await vi.waitFor(() => expect(feed.reads.length).toBe(1));
    await t.close();
    await vi.waitFor(() => expect(feed.unsubscribed).toBe(1), { timeout: 200 });
    expect(openStreamCount(session.sid)).toBe(0);
    release();
  });

  it('gives back its slot and its subscription at once when the tab leaves while subscribing', async () => {
    feed.ready = new Promise<void>(() => {}); // the hub never starts listening
    const t = await tab();
    await t.upToEvent('hello');
    await t.close();
    await vi.waitFor(() => expect(feed.unsubscribed).toBe(1), { timeout: 200 });
    expect(openStreamCount(session.sid)).toBe(0);
    expect(feed.reads).toEqual([]);
  });
});

describe('live feed upkeep', () => {
  it('remembers only the sent ids a later read can return again', () => {
    const ids = sse.sentIds();
    for (let id = 1; id <= PAGE * 5; id++) expect(ids.add(id)).toBe(true);
    expect(ids.size()).toBeLessThanOrEqual(PAGE * 2);
    // The newest page, which the recent window can return, is still known as sent.
    for (let id = PAGE * 4 + 1; id <= PAGE * 5; id++) expect(ids.add(id)).toBe(false);
  });

  it('catches up on its heartbeat when a notification never came', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    commit(1);
    const t = await tab();
    await t.upTo(1);
    feed.committed.push(ev(2)); // committed, but the notification was lost
    await vi.advanceTimersByTimeAsync(sse.HEARTBEAT_MS);
    await t.upTo(2);
    await t.close();
    expect(t.sent()).toEqual([1, 2]);
  });

  it('ends the response at its maximum age while the hub is still connecting', async () => {
    settings.streams.maxSeconds = 0.05;
    feed.ready = new Promise<void>(() => {});
    const t = await tab();
    expect(await t.toEnd()).toBe(true);
    expect(openStreamCount(session.sid)).toBe(0);
  });

  it('ends the response when its session is swept during a read', async () => {
    feed.hold = new Promise<void>(() => {});
    const t = await tab();
    await vi.waitFor(() => expect(feed.reads.length).toBe(1));
    closeStreamsFor([tenant]);
    expect(await t.toEnd()).toBe(true);
    expect(t.text()).toContain('event: feed_closed');
  });
});

describe('trace placement on the page', () => {
  it('drops a row already shown and puts a late one before the first higher id', () => {
    expect(traceSlot([1, 2, 4], 2)).toBe('drop');
    expect(traceSlot([1, 2, 4], 3)).toBe(4);
    expect(traceSlot([1, 2, 4], 5)).toBe('end');
    expect(traceSlot([], 1)).toBe('end');
  });
});
