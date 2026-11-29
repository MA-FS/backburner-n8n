// Live event feed. One LISTEN connection per process receives `events` NOTIFYs ({tenant_id, event_id}) and
// tells the SSE subscribers of that tenant only that it has new events; a feed then reads them from the
// table itself (sse.ts), so a notification carries no row and nothing is fetched per notification. The
// console's own notices (scenario progress, free-chat fallbacks) go through the same hub without touching
// Postgres.
import pg from 'pg';
import type { ConsoleEvent } from '../../contracts/events.js';
import { config } from '../lib/config.js';
import { pool } from '../lib/db.js';

export type HubMessage = { kind: 'event'; event_id: number } | { kind: 'refresh'; target: 'run' | 'phone' };

type Listener = (msg: HubMessage) => void;

const listeners = new Map<string, Set<Listener>>();
let connecting: Promise<void> | undefined;

const EVENT_COLUMNS = `event_id::int AS event_id, tenant_id, client_id, type, summary, workflow_id, execution_id,
  node, conversation_id, contact_id, payload, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at`;

export async function eventsFor(tenantId: string, afterId = 0, limit = 300): Promise<ConsoleEvent[]> {
  const { rows } = await pool.query<ConsoleEvent>(
    `SELECT ${EVENT_COLUMNS} FROM events WHERE tenant_id = $1 AND event_id > $2 ORDER BY event_id LIMIT $3`,
    [tenantId, afterId, limit],
  );
  return rows;
}

/**
 * The tenant's events at or below `atMostId` written in the last `seconds`, newest `limit` of them, in id
 * order: where an event that committed after a higher id was read can still be found.
 */
export async function recentEvents(
  tenantId: string,
  atMostId: number,
  seconds: number,
  limit: number,
): Promise<ConsoleEvent[]> {
  const { rows } = await pool.query<ConsoleEvent>(
    `SELECT * FROM (
       SELECT ${EVENT_COLUMNS} FROM events
        WHERE tenant_id = $1 AND event_id <= $2 AND created_at > now() - make_interval(secs => $3)
        ORDER BY event_id DESC LIMIT $4) recent
      ORDER BY event_id`,
    [tenantId, atMostId, seconds, limit],
  );
  return rows;
}

function connect(): Promise<void> {
  if (connecting) return connecting;
  connecting = (async () => {
    const c = new pg.Client({ connectionString: config.databaseUrl });
    c.on('notification', (n) => {
      if (n.channel !== 'events' || !n.payload) return;
      let note: { tenant_id?: string; event_id?: number };
      try {
        note = JSON.parse(n.payload);
      } catch {
        return;
      }
      if (typeof note.tenant_id !== 'string' || !Number.isSafeInteger(note.event_id)) return;
      publish(note.tenant_id, { kind: 'event', event_id: note.event_id as number });
    });
    c.on('error', (err) => {
      console.error(`[console] events listener lost: ${err.message}; reconnecting`);
      connecting = undefined;
      setTimeout(() => void connect().catch(() => {}), 2000);
    });
    await c.connect();
    await c.query('LISTEN events');
  })().catch((err) => {
    connecting = undefined;
    throw err;
  });
  return connecting;
}

export function publish(tenantId: string, msg: HubMessage): void {
  for (const l of listeners.get(tenantId) ?? []) {
    try {
      l(msg);
    } catch {
      // one broken stream never affects the others
    }
  }
}

/**
 * Registers a listener for the tenant at once. `ready` resolves once this process is listening for
 * notifications; `unsubscribe` may be called at any time, before `ready` too.
 */
export function subscribe(
  tenantId: string,
  listener: Listener,
): { ready: Promise<void>; unsubscribe: () => void } {
  let set = listeners.get(tenantId);
  if (!set) {
    set = new Set();
    listeners.set(tenantId, set);
  }
  const mine = set;
  mine.add(listener);
  return {
    ready: connect(),
    unsubscribe: () => {
      mine.delete(listener);
      if (mine.size === 0 && listeners.get(tenantId) === mine) listeners.delete(tenantId);
    },
  };
}
