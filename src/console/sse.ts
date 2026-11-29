// The live feed for one session (GET /events/stream). `trace` carries the ConsoleEvent JSON (the contract in
// contracts/events.ts); `trace_html`, `run_html` and `phone` drive the htmx swaps on the page.
//
// One reader per feed. It reads the tenant's events from the table in id order, a page at a time, and writes
// each page before it reads the next, so a slow browser slows the reader and nothing piles up in memory.
// Notifications only wake it (a burst of them is one wake), and so does the heartbeat, so a notification lost
// while the hub's LISTEN connection was down delays an event by one heartbeat at most. The console's own
// refreshes (the run card, the phone) are a set, so they too never pile up.
//
// Delivery guarantee. Event ids come from a sequence, so an event can commit after one with a higher id has
// been read. Every read therefore also looks again at the tenant's events written in the last
// REPLAY_SECONDS below the cursor and sends those this feed has not sent. A browser that reconnects
// (Last-Event-ID or `?after=`, the highest id it was sent) gets that same recent window again, and the page
// drops a row it already shows and places a late one in id order (views/client.ts). So every event that
// commits within REPLAY_SECONDS of being written, while fewer than PAGE newer events of the workspace have been
// written, reaches the page once, in id order on the page. (The replay is the newest PAGE events of the
// window; no scenario writes that many in REPLAY_SECONDS.) Only the ids that window can return again are
// remembered as sent (sentIds), so what a feed holds stays bounded however long it runs.
//
// `?w=` names the workspace the page shows: a feed for a workspace the session has left only says so. Feeds
// are bounded per session and in total (streams.ts) and end at a maximum age. A feed that ends, because its
// browser went away, it reached its maximum age or it was told to stop, gives back its slot and its
// subscription and ends the response at once, whatever it is waiting for.
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { ConsoleEvent } from '../../contracts/events.js';
import { eventsFor, type HubMessage, recentEvents, subscribe } from './feed.js';
import { runFor } from './scenarios/runner.js';
import type { Session } from './sessions.js';
import { settings } from './settings.js';
import { type CloseReason, openStream, openStreamCount } from './streams.js';
import { runCard } from './views/run-card.js';
import { traceRow } from './views/trace.js';
import { baseMs } from './workspace-view.js';

export const PAGE = 300;
/** How long after it was written an event that commits late is still found (see the header). */
export const REPLAY_SECONDS = 30;
/** The comment line that keeps proxies from closing an idle feed; each one also wakes the reader. */
export const HEARTBEAT_MS = 15_000;

/**
 * The ids a feed has sent that a later read may return again. The recent window is at most the newest PAGE
 * events at or below the cursor, so any id with PAGE sent ids above it can never come back; this keeps at most
 * the newest 2 * PAGE. `add` is false for an id already sent.
 */
export function sentIds(limit = PAGE) {
  let ids = new Set<number>();
  return {
    add(id: number): boolean {
      if (ids.has(id)) return false;
      ids.add(id);
      if (ids.size >= 2 * limit) ids = new Set([...ids].sort((a, b) => a - b).slice(-limit));
      return true;
    },
    size: () => ids.size,
  };
}

type Refresh = Extract<HubMessage, { kind: 'refresh' }>['target'];

export function eventStream(c: Context, session: Session): Response | Promise<Response> {
  const wanted = c.req.query('w');
  const lastHeader = Number(c.req.header('last-event-id') ?? 0);
  const afterQuery = Number(c.req.query('after') ?? 0);
  let cursor = Math.max(
    Number.isSafeInteger(lastHeader) ? lastHeader : 0,
    Number.isSafeInteger(afterQuery) ? afterQuery : 0,
  );
  const base = baseMs(session);
  if (openStreamCount() >= settings.streams.total) {
    c.header('retry-after', '30');
    return c.text('Too many live feeds open right now.', 503);
  }
  return streamSSE(c, async (stream) => {
    if (wanted && wanted !== session.tenantId) {
      await stream.writeSSE({ event: 'workspace_changed', data: '<span></span>' });
      return;
    }
    // Wake-ups: set by notifications, refreshes, the heartbeat and closing; the reader clears it before each
    // read, so anything that arrives during a read causes one more.
    let pending = true;
    let wakeUp: (() => void) | undefined;
    const wake = () => {
      pending = true;
      wakeUp?.();
    };
    const nextWake = () =>
      pending
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            wakeUp = resolve;
          });
    const refreshes = new Set<Refresh>();

    let closed = false;
    let release: (() => void) | undefined;
    let unsubscribe: (() => void) | undefined;
    let ping: ReturnType<typeof setInterval> | undefined;
    let maxAge: ReturnType<typeof setTimeout> | undefined;
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(ping);
      clearTimeout(maxAge);
      release?.();
      unsubscribe?.();
      wake();
      // Ends the response now, even while the reader still waits for the hub or a read.
      void stream.close();
    };
    stream.onAbort(close);
    // At its maximum age a feed just ends: the browser reconnects (after `retry` ms) and resumes from its
    // Last-Event-ID. Replaced by a newer feed of the session, or swept with the session, it first tells the
    // tab to stop, so the tab does not reconnect and push another feed out.
    const stop = (reason: CloseReason) => {
      const text =
        reason === 'superseded'
          ? 'Live updates moved to your newer tab. Reload to follow them here.'
          : 'This demo session has ended. Reload for a fresh one.';
      void stream
        .writeSSE({ event: 'feed_closed', data: text })
        .catch(() => {})
        .finally(close);
    };
    release = openStream(session.sid, session.tenantId, stop, settings.streams);
    if (!release) return;
    const sub = subscribe(session.tenantId, (msg) => {
      if (msg.kind === 'refresh') refreshes.add(msg.target);
      wake();
    });
    unsubscribe = sub.unsubscribe;
    maxAge = setTimeout(close, settings.streams.maxSeconds * 1000);

    const sent = sentIds();
    const send = async (e: ConsoleEvent) => {
      if (!sent.add(e.event_id)) return;
      cursor = Math.max(cursor, e.event_id);
      await stream.writeSSE({ event: 'trace', id: String(cursor), data: JSON.stringify(e) });
      await stream.writeSSE({
        event: 'trace_html',
        data: traceRow(e, runFor(session.tenantId)?.startedAt ?? base).value,
      });
    };
    /** One pass: the recent window below the cursor, then every page after it. False once the feed closed. */
    const readAndSend = async (): Promise<boolean> => {
      const recent = await recentEvents(session.tenantId, cursor, REPLAY_SECONDS, PAGE);
      if (closed) return false;
      for (const e of recent) if (!closed) await send(e);
      for (;;) {
        if (closed) return false;
        const page = await eventsFor(session.tenantId, cursor, PAGE);
        if (closed) return false;
        for (const e of page) if (!closed) await send(e);
        if (page.length < PAGE) return true;
      }
    };

    try {
      await stream.writeSSE({ event: 'hello', data: ' ', retry: 3000 });
      await sub.ready;
      ping = setInterval(() => {
        void stream.write(': ping\n\n');
        wake();
      }, HEARTBEAT_MS);
      while (!closed) {
        await nextWake();
        pending = false;
        if (closed || !(await readAndSend())) break;
        for (const target of [...refreshes]) {
          refreshes.delete(target);
          if (closed) break;
          if (target === 'run')
            await stream.writeSSE({
              event: 'run_html',
              data: String(runCard(runFor(session.tenantId))) || ' ',
            });
          else await stream.writeSSE({ event: 'phone', data: ' ' });
        }
      }
    } finally {
      close();
    }
  });
}
