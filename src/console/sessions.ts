// Visitor sessions and their sandbox tenants.
//
// A session is a `visitor_sessions` row, found by the random id its signed cookie carries (visitor.ts). It owns
// one live "workspace" tenant at a time: every scenario run (and the free chat) starts in a fresh tenant,
// because replayed conversations and webhook dedupe keys only make sense on a clean slate. Starting a new
// run deletes the previous tenant, which cascades through every app table.
//
// What belongs to the visitor rather than to one workspace (the free-chat allowance and number, the
// scenario-start rate) lives on the session row and changes under the row's lock, so a concurrent workspace
// switch cannot lose an increment. Admission counts and inserts under one advisory lock: the concurrent-session
// cap and the per-client creation rate cannot be raced past. The console's own warm-up sessions are kind
// 'warmup' and never count against the visitor cap.
//
// A session is live until it expires or goes idle, judged at the actual time (LIVE). An idle session no longer
// holds a visitor slot, which may already be someone else's, so it never comes back: a request that waited for
// the session's row lock past the idle cutoff finds it not live.
//
// Lock order. Every transaction that locks more than one row takes its locks in this order, so no two can wait
// on each other:
//   1. the admission lock (admitSession, which then inserts only rows no one else can see yet);
//   2. one session's row: locked by withLiveSession and startWorkspace, deleted by endSession and sweepTenants
//      (which skips a row another transaction holds; the next sweep takes it);
//   3. the free-chat number lock (chat.ts), and under it other sessions' rows, skipped when locked, never waited for;
//   4. that session's workspace tenants: inserted, changed and deleted (their app rows cascade).
// A statement that touches a single tenant row and holds nothing else (updateMeta, the reply watch's outcome
// write, the sandbox's demo clock) can run at any point without breaking the order. The workflows' writes are
// outside this order: one can hold a tenant's row and then wait for the tenant, so tenant deletes go through
// deleteTenants (src/lib/db.ts), which runs a delete Postgres aborted for that deadlock again.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { LOCAL_TENANT, TenantId } from '../../contracts/common.js';
import { OPS_TOKEN_HEADER } from '../lib/auth.js';
import { deleteTenants, pool, withTransaction } from '../lib/db.js';
import { settings } from './settings.js';

export type WorkspaceKind = 'idle' | 'scenario' | 'chat';

export type SessionMeta = {
  session: string;
  workspace: number;
  kind: WorkspaceKind;
  scenario_id?: string;
  /**
   * On a chat workspace: the number the visitor texts from in it, which is the session's number
   * (visitor_sessions.chat_phone) when the workspace was made.
   */
  chat_phone?: string;
  /** Set when the free chat fell back (cap, timeout or error); the phone shows why. */
  chat_fallback?: string;
  /** The visitor's free-chat messages in this workspace (their hashes are the gateway's live provenance). */
  chat_texts?: string[];
  /** The number of the latest free-chat message admitted in this workspace (chat.ts). */
  chat_message?: number;
};

export type Session = {
  sid: string;
  tenantId: string;
  meta: SessionMeta;
  expiresAt: Date;
  createdAt: Date;
  /** Free-chat messages this session has used (visitor_sessions.chat_used). */
  chatUsed: number;
};

const newSid = (prefix = ''): string => {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  return (prefix + Array.from(randomBytes(16), (b) => alphabet[b % 36]).join('')).slice(0, 16);
};

/** Tenant ids are `v-<session>-<workspace>`; they satisfy the TenantId contract (checked in tests). */
export const tenantIdFor = (sid: string, workspace: number) => `v-${sid}-${workspace.toString(36)}`;

const ADMISSION_LOCK = 7262101;

/**
 * SQL: the `visitor_sessions` row (named `row` in the query) is live: not expired, not idle. `idleMinutes` is
 * the parameter holding settings.session.idleMinutes. It reads the actual time, not the transaction's start,
 * which can be long before a lock wait ends.
 */
export const LIVE = (idleMinutes: string, row = 'visitor_sessions') =>
  `${row}.expires_at > clock_timestamp() AND ${row}.last_seen_at > clock_timestamp() - make_interval(mins => ${idleMinutes})`;

type Row = {
  tenant_id: string | null;
  meta: SessionMeta | null;
  expires_at: Date;
  last_seen_at: Date;
  created_at: Date | null;
  chat_used: number;
};

async function currentSession(sid: string): Promise<Row | undefined> {
  const { rows } = await pool.query<Row>(
    `SELECT t.tenant_id, t.meta, s.expires_at, s.last_seen_at, t.created_at, s.chat_used
       FROM visitor_sessions s
       LEFT JOIN LATERAL (
         SELECT tenant_id, meta, created_at FROM tenants
          WHERE kind = 'visitor' AND meta->>'session' = s.session_id
          ORDER BY (meta->>'workspace')::int DESC LIMIT 1) t ON true
      WHERE s.session_id = $1 AND ${LIVE('$2', 's')}`,
    [sid, settings.session.idleMinutes],
  );
  return rows[0];
}

async function activeSessionCount(db: pg.Pool | pg.PoolClient = pool): Promise<number> {
  const { rows } = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM visitor_sessions WHERE kind = 'visitor' AND ${LIVE('$1')}`,
    [settings.session.idleMinutes],
  );
  return rows[0]?.n ?? 0;
}

/** Inserts a workspace tenant (with copies of the demo clients) and deletes the previous one. */
export async function insertWorkspace(
  db: pg.PoolClient,
  sid: string,
  previous: { tenantId: string; meta: SessionMeta } | undefined,
  expiresAt: Date,
  kind: WorkspaceKind,
  extra: Partial<SessionMeta>,
): Promise<{ tenantId: string; meta: SessionMeta }> {
  const workspace = (previous?.meta.workspace ?? 0) + 1;
  const tenantId = tenantIdFor(sid, workspace);
  TenantId.parse(tenantId);
  const meta: SessionMeta = { session: sid, workspace, kind, ...extra };
  await db.query(
    `INSERT INTO tenants (tenant_id, kind, expires_at, meta) VALUES ($1, 'visitor', $2, $3::jsonb)`,
    [tenantId, expiresAt, JSON.stringify(meta)],
  );
  // Copy the demo clients column for column (jsonb_populate_record keeps every other column as is).
  await db.query(
    `INSERT INTO client_config
     SELECT (jsonb_populate_record(c, jsonb_build_object('tenant_id', $1::text))).*
       FROM client_config c WHERE c.tenant_id = $2`,
    [tenantId, LOCAL_TENANT],
  );
  if (previous) await deleteTenants(db, 'DELETE FROM tenants WHERE tenant_id = $1', [previous.tenantId]);
  return { tenantId, meta };
}

/** The session's newest workspace as stored. */
async function newestWorkspace(
  db: pg.PoolClient,
  sid: string,
): Promise<{ tenantId: string; meta: SessionMeta; createdAt: Date } | undefined> {
  const { rows } = await db.query<{ tenant_id: string; meta: SessionMeta; created_at: Date }>(
    `SELECT tenant_id, meta, created_at FROM tenants
      WHERE kind = 'visitor' AND meta->>'session' = $1 ORDER BY (meta->>'workspace')::int DESC LIMIT 1`,
    [sid],
  );
  const r = rows[0];
  return r ? { tenantId: r.tenant_id, meta: r.meta, createdAt: new Date(r.created_at) } : undefined;
}

/** Locks the session's row (lock order step 2), whether or not the session is still live. */
const lockSession = (db: pg.PoolClient, sid: string) =>
  db.query('SELECT 1 FROM visitor_sessions WHERE session_id = $1 FOR UPDATE', [sid]);

/** A live session as its locked row stores it, with its newest workspace. */
export type LockedSession = {
  sid: string;
  ipHash: string | null;
  expiresAt: Date;
  chatUsed: number;
  chatPhone: string | null;
  workspace: { tenantId: string; meta: SessionMeta; createdAt: Date };
};

/**
 * Runs `fn` in one transaction holding the session's row lock, with the session as stored (never a snapshot
 * a request read earlier). Undefined, without calling `fn`, when the session is not live once the lock is held:
 * liveness is read by a statement after the lock, because a locking read judges its condition before it waits.
 */
export async function withLiveSession<T>(
  sid: string,
  fn: (db: pg.PoolClient, session: LockedSession) => Promise<T>,
): Promise<T | undefined> {
  return withTransaction(async (db) => {
    await lockSession(db, sid);
    const { rows } = await db.query<{
      ip_hash: string | null;
      expires_at: Date;
      chat_used: number;
      chat_phone: string | null;
    }>(
      `SELECT ip_hash, expires_at, chat_used, chat_phone FROM visitor_sessions
        WHERE session_id = $1 AND ${LIVE('$2')}`,
      [sid, settings.session.idleMinutes],
    );
    const row = rows[0];
    const workspace = row ? await newestWorkspace(db, sid) : undefined;
    if (!row || !workspace) return undefined;
    return fn(db, {
      sid,
      ipHash: row.ip_hash,
      expiresAt: new Date(row.expires_at),
      chatUsed: row.chat_used,
      chatPhone: row.chat_phone,
      workspace,
    });
  });
}

export type WorkspaceStart =
  | { ok: true; session: Session }
  | { ok: false; reason: 'just_started' | 'rate_limited'; session: Session };

/**
 * Creates the next workspace tenant for an existing session and deletes the previous one, in one
 * transaction. The session row is locked first and the next workspace number comes from what is stored, so
 * two requests from one session at once are serialised instead of colliding. With `start`, this is a
 * scenario start: a second start that finds a run begun in the last 3 s (or a workspace newer than the one the
 * request saw) is answered with that run and uses no allowance; otherwise one allowance is taken from the
 * session's window, inside the same lock. The demo clients are copied from the `local` tenant.
 */
export async function startWorkspace(
  session: Pick<Session, 'sid' | 'tenantId' | 'meta' | 'expiresAt' | 'chatUsed'>,
  kind: WorkspaceKind,
  extra: Partial<SessionMeta> = {},
  start?: { limit: number; windowMinutes: number },
): Promise<WorkspaceStart> {
  const sessionOf = (tenantId: string, meta: SessionMeta, createdAt: Date): Session => ({
    sid: session.sid,
    tenantId,
    meta,
    expiresAt: session.expiresAt,
    createdAt,
    chatUsed: session.chatUsed,
  });
  const out = await withTransaction(async (db): Promise<WorkspaceStart & { replaced?: string }> => {
    await lockSession(db, session.sid);
    const latest = await newestWorkspace(db, session.sid);
    const current = latest ?? { tenantId: session.tenantId, meta: session.meta, createdAt: new Date(0) };
    if (start) {
      const moved = latest !== undefined && latest.tenantId !== session.tenantId;
      const fresh = current.meta.kind === 'scenario' && Date.now() - current.createdAt.getTime() < 3000;
      if (moved || fresh) {
        return {
          ok: false,
          reason: 'just_started',
          session: sessionOf(current.tenantId, current.meta, current.createdAt),
        };
      }
      if (!(await takeRunAllowance(db, session.sid, start.limit, start.windowMinutes))) {
        return {
          ok: false,
          reason: 'rate_limited',
          session: sessionOf(current.tenantId, current.meta, current.createdAt),
        };
      }
    }
    const { tenantId, meta } = await insertWorkspace(
      db,
      session.sid,
      current,
      session.expiresAt,
      kind,
      extra,
    );
    return { ok: true, session: sessionOf(tenantId, meta, new Date()), replaced: current.tenantId };
  });
  if (out.ok && out.replaced) void purgeSandboxTenant(out.replaced);
  const { replaced: _replaced, ...result } = out;
  return result;
}

export type Admission = { ok: true; session: Session } | { ok: false; reason: 'busy' | 'rate_limited' };

/**
 * Admits a new session: under one lock, checks the visitor cap and how many sessions this client opened in
 * the last window, then inserts the session row and its first (idle) workspace. `warmup` sessions skip both
 * checks and are never counted.
 */
export async function admitSession(
  kind: 'visitor' | 'warmup',
  ipHash: string | null,
  workspaceKind: WorkspaceKind = 'idle',
  extra: Partial<SessionMeta> = {},
): Promise<Admission> {
  const sid = newSid(kind === 'warmup' ? 'warmup' : '');
  const expiresAt = new Date(Date.now() + settings.session.ttlMinutes * 60_000);
  return withTransaction(async (db): Promise<Admission> => {
    if (kind === 'visitor') {
      await db.query('SELECT pg_advisory_xact_lock($1)', [ADMISSION_LOCK]);
      if ((await activeSessionCount(db)) >= settings.session.maxConcurrent)
        return { ok: false, reason: 'busy' };
      if (ipHash && settings.session.createPerClient > 0) {
        const { rows } = await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM visitor_sessions
            WHERE ip_hash = $1 AND created_at > now() - make_interval(mins => $2)`,
          [ipHash, settings.session.createWindowMinutes],
        );
        if ((rows[0]?.n ?? 0) >= settings.session.createPerClient)
          return { ok: false, reason: 'rate_limited' };
      }
    }
    await db.query(
      `INSERT INTO visitor_sessions (session_id, kind, ip_hash, expires_at) VALUES ($1, $2, $3, $4)`,
      [sid, kind, ipHash, expiresAt],
    );
    const { tenantId, meta } = await insertWorkspace(db, sid, undefined, expiresAt, workspaceKind, extra);
    return { ok: true, session: { sid, tenantId, meta, expiresAt, createdAt: new Date(), chatUsed: 0 } };
  });
}

/** Deletes a session and every workspace tenant it owns (warm-up runs, tests): the session row first. */
export async function endSession(sid: string): Promise<string[]> {
  const { rows } = await withTransaction(async (db) => {
    await db.query('DELETE FROM visitor_sessions WHERE session_id = $1', [sid]);
    return deleteTenants<{ tenant_id: string }>(
      db,
      `DELETE FROM tenants WHERE kind = 'visitor' AND meta->>'session' = $1 RETURNING tenant_id`,
      [sid],
    );
  });
  for (const r of rows) void purgeSandboxTenant(r.tenant_id);
  return rows.map((r) => r.tenant_id);
}

export async function updateMeta(tenantId: string, patch: Partial<SessionMeta>): Promise<void> {
  await pool.query(`UPDATE tenants SET meta = meta || $2::jsonb WHERE tenant_id = $1`, [
    tenantId,
    JSON.stringify(patch),
  ]);
}

/**
 * Atomically counts one scenario start against the session's fixed window. Returns false (and counts
 * nothing) when the session already started `limit` runs in the current window; a limit of 0 is unlimited.
 */
async function takeRunAllowance(
  db: pg.Pool | pg.PoolClient,
  sid: string,
  limit: number,
  windowMinutes: number,
): Promise<boolean> {
  if (limit <= 0) return true;
  const { rows } = await db.query(
    `UPDATE visitor_sessions SET
       runs_in_window = CASE WHEN run_window_start < now() - make_interval(mins => $3) THEN 1 ELSE runs_in_window + 1 END,
       run_window_start = CASE WHEN run_window_start < now() - make_interval(mins => $3) THEN now() ELSE run_window_start END
     WHERE session_id = $1 AND (run_window_start < now() - make_interval(mins => $3) OR runs_in_window < $2)
     RETURNING runs_in_window`,
    [sid, limit, windowMinutes],
  );
  return rows.length > 0;
}

/** takeRunAllowance outside a workspace start. */
export const takeScenarioStart = (sid: string, limit: number, windowMinutes: number): Promise<boolean> =>
  takeRunAllowance(pool, sid, limit, windowMinutes);

function fromRow(sid: string, row: Row | undefined): Session | undefined {
  if (!row?.tenant_id || !row.meta) return undefined;
  return {
    sid,
    tenantId: row.tenant_id,
    meta: row.meta,
    expiresAt: new Date(row.expires_at),
    createdAt: new Date(row.created_at ?? Date.now()),
    chatUsed: row.chat_used,
  };
}

/** The live session with this id, or undefined if it expired or went idle. */
export async function lookupSession(sid: string): Promise<Session | undefined> {
  return fromRow(sid, await currentSession(sid));
}

/**
 * The live session with this id, as lookupSession, recording the visit on the session and its workspace (at
 * most every 20 s, so a page and its panes do not each write). Undefined when the session went idle while the
 * visit waited for its row.
 */
export async function visitSession(sid: string): Promise<Session | undefined> {
  const row = await currentSession(sid);
  const session = fromRow(sid, row);
  if (!session || !row) return undefined;
  if (Date.now() - new Date(row.last_seen_at).getTime() <= 20_000) return session;
  const live = await withLiveSession(sid, async (db, s) => {
    await db.query('UPDATE visitor_sessions SET last_seen_at = clock_timestamp() WHERE session_id = $1', [
      sid,
    ]);
    await db.query('UPDATE tenants SET last_seen_at = clock_timestamp() WHERE tenant_id = $1', [
      s.workspace.tenantId,
    ]);
    return true;
  });
  return live ? session : undefined;
}

/** Tells the sandbox to drop its mock state for an expired tenant. Best effort: a missing route is fine. */
export async function purgeSandboxTenant(tenantId: string): Promise<void> {
  try {
    const res = await fetch(`${settings.sandboxUrl}/vendors/_admin/tenants/${encodeURIComponent(tenantId)}`, {
      method: 'DELETE',
      headers: { [OPS_TOKEN_HEADER]: settings.opsToken },
      signal: AbortSignal.timeout(3000),
    });
    await res.arrayBuffer().catch(() => undefined);
  } catch {
    // the sandbox also expires idle tenants on its own
  }
}

/**
 * Deletes the sessions that are no longer live, then every visitor tenant whose session row is gone, and the
 * tenants made by tests and scripts (no session) that expired or went idle. App rows cascade everywhere except
 * llm_calls. A session another transaction holds is left for the next sweep, with its workspaces. Returns the
 * deleted tenant ids, so the caller can drop what this process holds for them.
 */
export async function sweepTenants(): Promise<string[]> {
  const { rows } = await withTransaction(async (db) => {
    await db.query(
      `DELETE FROM visitor_sessions WHERE session_id IN (
         SELECT session_id FROM visitor_sessions WHERE NOT (${LIVE('$1')}) FOR UPDATE SKIP LOCKED)`,
      [settings.session.idleMinutes],
    );
    return deleteTenants<{ tenant_id: string }>(
      db,
      `DELETE FROM tenants t
        WHERE t.kind = 'visitor' AND CASE
          WHEN t.meta ? 'session'
            THEN NOT EXISTS (SELECT 1 FROM visitor_sessions s WHERE s.session_id = t.meta->>'session')
          ELSE t.expires_at <= now() OR t.last_seen_at < now() - make_interval(mins => $1)
        END
       RETURNING tenant_id`,
      [settings.session.idleMinutes],
    );
  });
  for (const r of rows) void purgeSandboxTenant(r.tenant_id);
  return rows.map((r) => r.tenant_id);
}

/** Of these tenant ids, the ones that still exist (for dropping in-process state of deleted tenants). */
export async function existingTenants(ids: string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const { rows } = await pool.query<{ tenant_id: string }>(
    'SELECT tenant_id FROM tenants WHERE tenant_id = ANY($1)',
    [ids],
  );
  return new Set(rows.map((r) => r.tenant_id));
}
