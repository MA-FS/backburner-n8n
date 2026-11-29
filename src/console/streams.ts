// Bookkeeping for open live feeds (SSE). Each feed belongs to a session and a workspace tenant. A session may
// hold a few at once (two tabs, a reconnect racing the old socket); opening one more closes the oldest. The
// process refuses new feeds past a total, and every feed closes after a maximum age, after which the
// browser reconnects and resumes from its last event id. Sweeping a tenant closes its feeds.
//
// A feed closed because a newer one replaced it, or because its session ended, is told so first
// (`superseded` / `ended`), so the tab stops instead of reconnecting and pushing another feed out.
export type CloseReason = 'superseded' | 'ended';
type Stream = {
  sid: string;
  tenantId: string;
  openedAt: number;
  close: (reason: CloseReason) => void;
  /** Told to close and not yet released: still open, so it still counts towards the total. */
  closing?: boolean;
};

const open = new Set<Stream>();

export type StreamLimits = { perSession: number; total: number };

/**
 * Registers a feed. Returns undefined when the process is at its total (the caller answers 503), otherwise
 * a release function to call when the feed ends.
 */
export function openStream(
  sid: string,
  tenantId: string,
  close: (reason: CloseReason) => void,
  limits: StreamLimits,
): (() => void) | undefined {
  const mine = [...open].filter((s) => s.sid === sid && !s.closing).sort((a, b) => a.openedAt - b.openedAt);
  while (mine.length >= Math.max(1, limits.perSession)) {
    const oldest = mine.shift();
    if (!oldest) break;
    shut(oldest, 'superseded');
  }
  if (open.size >= limits.total) return undefined;
  const s: Stream = { sid, tenantId, openedAt: Date.now(), close };
  open.add(s);
  return () => {
    open.delete(s);
  };
}

/** Closes every feed of these tenants (they were swept or replaced). */
export function closeStreamsFor(tenantIds: Iterable<string>): number {
  const ids = new Set(tenantIds);
  let n = 0;
  for (const s of [...open]) {
    if (!ids.has(s.tenantId) || s.closing) continue;
    shut(s, 'ended');
    n++;
  }
  return n;
}

/** Tells a feed to close. It stays registered (and counted) until its own release runs once it has closed;
 *  a feed that never reports back is dropped after CLOSE_GRACE_MS. */
const CLOSE_GRACE_MS = 10_000;
function shut(s: Stream, reason: CloseReason): void {
  s.closing = true;
  setTimeout(() => open.delete(s), CLOSE_GRACE_MS).unref?.();
  s.close(reason);
}

/** Open feeds (for a session: the ones still live; overall: every one not yet closed, closing included). */
export const openStreamCount = (sid?: string): number =>
  sid ? [...open].filter((s) => s.sid === sid && !s.closing).length : open.size;

/** Tenants with a live feed (a feed that is closing no longer holds its tenant). */
export const streamTenants = (): string[] => [
  ...new Set([...open].filter((s) => !s.closing).map((s) => s.tenantId)),
];
