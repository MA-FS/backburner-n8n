// The limits that only Postgres can make atomic, on the real stack: the live-call budget reservation, the
// visitor cap, the per-client session rate, the scenario-start rate and free chat's numbers and allowance,
// each hit by two processes at once (inside the sandbox container, with the image's own compiled code). Plus the
// private routes over HTTP: admin, delivery and gateway management refuse a caller without the ops token,
// and the gateway refuses a caller without its key.
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { OPS_TOKEN, one, rows, SANDBOX, sql, stackUp } from '../support/stack.js';

const root = join(import.meta.dirname, '../..');
const TAG = `hl${Date.now().toString(36)}`;

/**
 * Runs an ES module snippet in the sandbox container; resolves with its last stdout line as JSON. `T` is the
 * shape the snippet prints.
 */
function inSandbox<T>(script: string, env: Record<string, string> = {}): Promise<T> {
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  return new Promise((resolve, reject) => {
    const p = spawn(
      'docker',
      ['compose', 'exec', '-T', ...envArgs, 'sandbox', 'node', '--input-type=module', '-'],
      {
        cwd: root,
        env: process.env,
      },
    );
    let out = '';
    let err = '';
    p.stdout.on('data', (d) => {
      out += d;
    });
    p.stderr.on('data', (d) => {
      err += d;
    });
    p.on('close', (code) => {
      if (code !== 0) return reject(new Error(`exit ${code}: ${err}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').at(-1) ?? 'null'));
      } catch {
        reject(new Error(`bad output: ${out} ${err}`));
      }
    });
    p.stdin.end(script);
  });
}

const D = '/app/dist/src';

describe.skipIf(!stackUp)('hosted limits on the real database', () => {
  afterAll(() => {
    sql(`DELETE FROM llm_calls WHERE tenant_id LIKE '${TAG}%';`);
    sql(
      `DELETE FROM tenants WHERE meta->>'session' IN (SELECT session_id FROM visitor_sessions WHERE ip_hash LIKE '${TAG}%');
       DELETE FROM visitor_sessions WHERE ip_hash LIKE '${TAG}%';`,
    );
  });

  it('two processes reserving at once never overshoot the daily cap', async () => {
    const spent = Number(
      one<{ usd: number }>(
        "SELECT coalesce(sum(cost_usd), 0)::float AS usd FROM llm_calls WHERE mode <> 'replay' AND created_at >= date_trunc('day', now())",
      ).usd,
    );
    const cap = spent + 1.0; // room for exactly three reservations of 0.30
    const script = `
      const { PgLedger } = await import('${D}/sandbox/llm/budget.js');
      const { pool } = await import('${D}/lib/db.js');
      const l = new PgLedger();
      const key = { prompt_version: 'hosted-limits@1', conversation: 'x', user_turn: 1, step: 0, key: 'hosted-limits@1/x/t1/s0' };
      const rs = await Promise.all(Array.from({ length: 10 }, (_, i) =>
        l.reserve({ tenant_id: '${TAG}-' + process.pid, mode: 'live', model: 'claude-sonnet-5-5', key }, 0.3, ${cap})));
      await pool.end();
      console.log(JSON.stringify(rs.filter((r) => r.ok).length));`;
    const [a, b] = await Promise.all([inSandbox<number>(script), inSandbox<number>(script)]);
    expect(a + b).toBe(3);
    const rows = one<{ reserved: number; refused: number; usd: number }>(
      `SELECT count(*) FILTER (WHERE status = 'reserved')::int AS reserved,
              count(*) FILTER (WHERE status = 'cap_reached')::int AS refused,
              coalesce(sum(cost_usd), 0)::float AS usd
         FROM llm_calls WHERE tenant_id LIKE '${TAG}%'`,
    );
    expect(rows).toMatchObject({ reserved: 3, refused: 17 });
    expect(rows.usd).toBeCloseTo(0.9, 6);
  }, 60_000);

  it('a settled reservation takes the real cost; an unknown outcome keeps the worst case', async () => {
    const out = await inSandbox<Array<{ status: string; usd: number }>>(`
      const { PgLedger } = await import('${D}/sandbox/llm/budget.js');
      const { pool } = await import('${D}/lib/db.js');
      const l = new PgLedger();
      const key = { prompt_version: 'hosted-limits@1', conversation: 'y', user_turn: 1, step: 0, key: 'hosted-limits@1/y/t1/s0' };
      const row = { tenant_id: '${TAG}-settle', mode: 'live', model: 'claude-sonnet-5-5', key };
      const a = await l.reserve(row, 0.05, 1000);
      const b = await l.reserve(row, 0.07, 1000);
      await l.settle(a.id, { status: 'ok', input_tokens: 1000, output_tokens: 100, cost_usd: 0.003 });
      await l.settle(b.id, { status: 'unknown', error: 'timeout' });
      const { rows } = await pool.query("SELECT status, cost_usd::float AS usd FROM llm_calls WHERE tenant_id = '${TAG}-settle' ORDER BY llm_call_id");
      await pool.end();
      console.log(JSON.stringify(rows));`);
    expect(out).toEqual([
      { status: 'ok', usd: 0.003 },
      { status: 'unknown', usd: 0.07 },
    ]);
  }, 60_000);

  it('admits exactly up to the visitor cap when sessions are opened concurrently; warm-up sessions never count', async () => {
    const active = Number(
      one<{ n: number }>(
        "SELECT count(*)::int AS n FROM visitor_sessions WHERE kind = 'visitor' AND expires_at > now() AND last_seen_at > now() - interval '30 minutes'",
      ).n,
    );
    const script = (ipPrefix: string) => `
      const s = await import('${D}/console/sessions.js');
      const { pool } = await import('${D}/lib/db.js');
      const warm = await s.admitSession('warmup', '${TAG}-warm');
      const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => s.admitSession('visitor', '${ipPrefix}-' + process.pid + '-' + i)));
      await pool.end();
      console.log(JSON.stringify({ ok: rs.filter((r) => r.ok).length, busy: rs.filter((r) => !r.ok && r.reason === 'busy').length, warm: warm.ok }));`;
    const env = { MAX_CONCURRENT_SESSIONS: String(active + 4), SESSIONS_PER_CLIENT: '0' };
    type Admitted = { ok: number; busy: number; warm: boolean };
    const [a, b] = await Promise.all([
      inSandbox<Admitted>(script(`${TAG}-cap`), env),
      inSandbox<Admitted>(script(`${TAG}-cap`), env),
    ]);
    expect(a.ok + b.ok).toBe(4);
    expect(a.busy + b.busy).toBe(16);
    expect(a.warm && b.warm).toBe(true);
  }, 60_000);

  it('limits how many sessions one client opens per window, under concurrency', async () => {
    const script = `
      const s = await import('${D}/console/sessions.js');
      const { pool } = await import('${D}/lib/db.js');
      const rs = await Promise.all(Array.from({ length: 10 }, () => s.admitSession('visitor', '${TAG}-oneclient')));
      await pool.end();
      console.log(JSON.stringify(rs.filter((r) => r.ok).length));`;
    const env = { MAX_CONCURRENT_SESSIONS: '100000', SESSIONS_PER_CLIENT: '3' };
    const [a, b] = await Promise.all([inSandbox<number>(script, env), inSandbox<number>(script, env)]);
    expect(a + b).toBe(3);
  }, 60_000);

  it('the scenario-start rate cannot be raced past', async () => {
    const script = `
      const s = await import('${D}/console/sessions.js');
      const { pool } = await import('${D}/lib/db.js');
      const runs = await Promise.all(Array.from({ length: 10 }, () => s.takeScenarioStart(process.env.SID, 12, 10)));
      await pool.end();
      console.log(JSON.stringify(runs.filter(Boolean).length));`;
    const [sid] = await admit(1, `${TAG}-runs`);
    const [a, b] = await Promise.all([
      inSandbox<number>(script, { SID: String(sid) }),
      inSandbox<number>(script, { SID: String(sid) }),
    ]);
    expect(a + b).toBe(12);
  }, 60_000);
});

/** Admits `n` visitor sessions, each from its own client address (`<ipHash>-<i>`); their ids. */
const admit = (n: number, ipHash: string) =>
  inSandbox<string[]>(
    `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
     const out = [];
     for (let i = 0; i < ${n}; i++) out.push((await s.admitSession('visitor', '${ipHash}-' + i)).session.sid);
     await pool.end(); console.log(JSON.stringify(out));`,
    { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
  );

/** Admits one free-chat message for each session id in SIDS at once; the admissions in order. */
const admitMessages = `const c = await import('${D}/console/chat.js'); const { pool } = await import('${D}/lib/db.js');
  const out = await Promise.all(JSON.parse(process.env.SIDS).map((sid) => c.admitChatMessage(sid, 'Is anyone free to look at a leak?')));
  await pool.end();
  console.log(JSON.stringify(out.map((r) => r.ok ? { ok: true, phone: r.phone, tenant: r.session.tenantId } : r)));`;
type Admitted = { ok: true; phone: string; tenant: string } | { ok: false; reason: string };

const inList = (ids: string[]) => ids.map((x) => `'${x}'`).join(',');

/** What the database holds for these sessions: the number, the allowance used and the newest workspace. */
function held(sids: string[]) {
  return rows<{
    sid: string;
    phone: string | null;
    used: number;
    tenant: string;
    kind: string;
    ws_phone: string | null;
    workspaces: number;
  }>(
    `SELECT s.session_id AS sid, s.chat_phone AS phone, s.chat_used AS used, t.tenant_id AS tenant,
            t.meta->>'kind' AS kind, t.meta->>'chat_phone' AS ws_phone,
            (SELECT count(*)::int FROM tenants x WHERE x.meta->>'session' = s.session_id) AS workspaces
       FROM visitor_sessions s
       JOIN LATERAL (SELECT tenant_id, meta FROM tenants WHERE meta->>'session' = s.session_id
                      ORDER BY (meta->>'workspace')::int DESC LIMIT 1) t ON true
      WHERE s.session_id IN (${inList(sids)}) ORDER BY s.session_id`,
  );
}

/** Pool numbers held by live sessions other than these. */
const heldElsewhere = (pool: string[], mine: string[]) =>
  one<{ n: number }>(
    `SELECT count(*)::int AS n FROM visitor_sessions
      WHERE chat_phone IN (${inList(pool)}) AND session_id NOT IN (${inList(mine)})
        AND expires_at > now() AND last_seen_at > now() - interval '30 minutes'`,
  ).n;

describe.skipIf(!stackUp)('free-chat numbers on the real database', () => {
  let pool: string[] = [];
  // Each test gives its numbers back, so the next one starts from the same pool.
  afterEach(() => {
    sql(
      `DELETE FROM tenants WHERE meta->>'session' IN (SELECT session_id FROM visitor_sessions WHERE ip_hash LIKE '${TAG}-n%');
       DELETE FROM visitor_sessions WHERE ip_hash LIKE '${TAG}-n%';`,
    );
  });

  it('sessions admitting at once each get their own number, and the rest are refused with nothing taken', async () => {
    pool = await inSandbox<string[]>(
      `const c = await import('${D}/console/chat.js'); console.log(JSON.stringify(c.chatPhonePool()));`,
    );
    expect(pool).toHaveLength(18);
    const [first, second] = await Promise.all([admit(10, `${TAG}-n-many`), admit(10, `${TAG}-n-many`)]);
    const sids = [...first, ...second];
    const free = 18 - heldElsewhere(pool, sids);
    // Two processes, ten sessions each, all admitting at once.
    const [a, b] = await Promise.all([
      inSandbox<Admitted[]>(admitMessages, { SIDS: JSON.stringify(first) }),
      inSandbox<Admitted[]>(admitMessages, { SIDS: JSON.stringify(second) }),
    ]);
    const given = [...a, ...b].flatMap((r) => (r.ok ? [r.phone] : []));
    expect(new Set(given).size).toBe(given.length);
    expect(given.length).toBe(Math.min(20, free));
    for (const p of given) expect(pool).toContain(p);
    expect([...a, ...b].filter((r) => !r.ok)).toEqual(
      Array.from({ length: 20 - given.length }, () => ({ ok: false, reason: 'numbers_in_use' })),
    );
    // What each session holds is what it was given; a refused one holds nothing and used nothing.
    for (const h of held(sids)) {
      if (h.phone) expect(h).toMatchObject({ used: 1, kind: 'chat', ws_phone: h.phone, workspaces: 1 });
      else expect(h).toMatchObject({ used: 0, kind: 'idle', ws_phone: null, workspaces: 1 });
    }
    expect(
      held(sids)
        .flatMap((h) => (h.phone ? [h.phone] : []))
        .sort(),
    ).toEqual([...given].sort());
  }, 90_000);

  it('a request holding an old view of its session cannot hand its number to another session', async () => {
    const [stale, other] = await admit(2, `${TAG}-n-stale`);
    // The request read the session, then the same visitor started a scenario before the chat was admitted.
    const out = await inSandbox<Admitted[]>(
      `const c = await import('${D}/console/chat.js'); const s = await import('${D}/console/sessions.js');
       const { pool } = await import('${D}/lib/db.js');
       const seen = await s.lookupSession('${stale}');
       await s.startWorkspace(seen, 'scenario', { scenario_id: 's1-missed-call-booking' });
       const out = await Promise.all([c.admitChatMessage(seen.sid, 'hello'), c.admitChatMessage('${other}', 'hello')]);
       await pool.end();
       console.log(JSON.stringify(out.map((r) => r.ok ? { ok: true, phone: r.phone, tenant: r.session.tenantId } : r)));`,
    );
    const [mine, theirs] = held([stale as string, other as string].sort()).sort((x, y) =>
      x.sid === stale ? -1 : y.sid === stale ? 1 : 0,
    );
    expect(out.every((r) => r.ok)).toBe(true);
    expect(mine?.phone).toBeTruthy();
    expect(mine?.phone).not.toBe(theirs?.phone);
    expect(mine).toMatchObject({
      kind: 'chat',
      ws_phone: mine?.phone,
      tenant: (out[0] as { tenant: string }).tenant,
    });
    expect(theirs).toMatchObject({ kind: 'chat', ws_phone: theirs?.phone });
  }, 60_000);

  it('retires a chat workspace whose number the session does not hold', async () => {
    // Two live sessions whose chat workspaces carry the same number, as an older console could leave them.
    const [x, y] = await admit(2, `${TAG}-n-legacy`);
    sql(
      `UPDATE tenants SET meta = meta || '{"kind":"chat","chat_phone":"${pool[0]}"}'::jsonb
        WHERE meta->>'session' IN ('${x}', '${y}');`,
    );
    const out = await inSandbox<Admitted[]>(admitMessages, { SIDS: JSON.stringify([x, y]) });
    expect(out.every((r) => r.ok)).toBe(true);
    const after = held([x as string, y as string]);
    expect(new Set(after.map((h) => h.phone)).size).toBe(2);
    for (const h of after) expect(h).toMatchObject({ kind: 'chat', ws_phone: h.phone, workspaces: 1 });
  }, 60_000);

  it('repeated messages from one session at once keep one number and one chat workspace', async () => {
    const [sid] = await admit(1, `${TAG}-n-repeat`);
    const sids = JSON.stringify(Array.from({ length: 5 }, () => sid));
    const [a, b] = await Promise.all([
      inSandbox<Admitted[]>(admitMessages, { SIDS: sids }),
      inSandbox<Admitted[]>(admitMessages, { SIDS: sids }),
    ]);
    const ok = [...a, ...b].filter((r): r is Extract<Admitted, { ok: true }> => r.ok);
    expect(ok).toHaveLength(8);
    expect(new Set(ok.map((r) => r.phone)).size).toBe(1);
    expect(new Set(ok.map((r) => r.tenant)).size).toBe(1);
    expect([...a, ...b].filter((r) => !r.ok)).toEqual([
      { ok: false, reason: 'session_limit' },
      { ok: false, reason: 'session_limit' },
    ]);
    expect(held([sid as string])[0]).toMatchObject({
      phone: ok[0]?.phone,
      used: 8,
      kind: 'chat',
      workspaces: 1,
    });
  }, 60_000);

  it('a number comes free when its session ends, goes idle or is swept', async () => {
    const [ended, idle, swept] = await admit(3, `${TAG}-n-free`);
    await inSandbox<Admitted[]>(admitMessages, { SIDS: JSON.stringify([ended, idle, swept]) });
    const phones = Object.fromEntries(held([ended, idle, swept] as string[]).map((h) => [h.sid, h.phone]));
    expect(Object.values(phones).every(Boolean)).toBe(true);
    sql(
      `UPDATE visitor_sessions SET last_seen_at = now() - interval '2 hours' WHERE session_id IN ('${idle}', '${swept}');`,
    );
    const out = await inSandbox<{ swept: string[] }>(
      `const s = await import('${D}/console/sessions.js'); const c = await import('${D}/console/chat.js');
       const { pool } = await import('${D}/lib/db.js');
       await s.endSession('${ended}');
       // the next admission frees what idle sessions hold before the sweep reaches them
       const next = await s.admitSession('visitor', '${TAG}-n-free');
       await c.admitChatMessage(next.session.sid, 'hi');
       const idleHolds = (await pool.query("SELECT chat_phone FROM visitor_sessions WHERE session_id = '${idle}'")).rows[0].chat_phone;
       const swept = await s.sweepTenants();
       await pool.end(); console.log(JSON.stringify({ idleHolds, swept }));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );
    expect(out).toMatchObject({ idleHolds: null });
    // Ended and swept sessions are gone, and with their rows their numbers.
    expect(out.swept.length).toBeGreaterThanOrEqual(2);
    expect(held([ended, idle, swept] as string[])).toEqual([]);
  }, 60_000);
});

/**
 * Posts free-chat messages to the console's own route in the container, each without a cookie (so each is a new
 * session) from the client address in `client`, all at once; the session each request was given. Delivery is
 * pointed at a closed port, so an admitted message reaches no workflow.
 */
function chatPosts(texts: string[], client: string, env: Record<string, string> = {}) {
  return inSandbox<string[]>(
    `const { consoleApp } = await import('${D}/console/app.js'); const { pool } = await import('${D}/lib/db.js');
     const app = consoleApp();
     const res = await Promise.all(JSON.parse(process.env.TEXTS).map((text) => app.request('/chat', {
       method: 'POST',
       headers: { 'hx-request': 'true', 'content-type': 'application/x-www-form-urlencoded', 'x-test-client': '${client}' },
       body: 'text=' + encodeURIComponent(text),
     })));
     await pool.end();
     console.log(JSON.stringify(res.map((r) => /bb_session=([a-z0-9]{16})/.exec(r.headers.get('set-cookie') ?? '')?.[1])));`,
    {
      TEXTS: JSON.stringify(texts),
      FREE_CHAT: 'true',
      CLIENT_IP_HEADER: 'x-test-client',
      SANDBOX_URL: 'http://127.0.0.1:9',
      SESSIONS_PER_CLIENT: '0',
      MAX_CONCURRENT_SESSIONS: '100000',
      ...env,
    },
  );
}

describe.skipIf(!stackUp)('free chat over the console route', () => {
  const clients = [`203.0.113.${(Date.now() % 200) + 20}`, `198.51.100.${(Date.now() % 200) + 20}`];
  const sessionsOf = (sids: string[]) =>
    `SELECT session_id FROM visitor_sessions WHERE session_id IN (${inList(sids)})`;
  const created: string[] = [];
  afterAll(() => {
    if (created.length)
      sql(
        `DELETE FROM tenants WHERE meta->>'session' IN (${sessionsOf(created)});
         DELETE FROM visitor_sessions WHERE session_id IN (${inList(created)});`,
      );
  });

  it('a refused first message takes no number, no allowance and no workspace', async () => {
    const overlong = await chatPosts(
      Array.from({ length: 8 }, () => 'a'.repeat(400)),
      clients[0] as string,
    );
    const overCap = await chatPosts(['Is anyone free?', 'Is anyone free?'], clients[0] as string, {
      LLM_DAILY_USD_CAP: '0',
    });
    const sids = [...overlong, ...overCap];
    created.push(...sids);
    expect(sids).toHaveLength(10);
    for (const h of held(sids))
      expect(h).toMatchObject({ phone: null, used: 0, kind: 'idle', ws_phone: null, workspaces: 1 });
    expect(
      one<{ n: number }>(
        `SELECT count(*)::int AS n FROM llm_free_chat WHERE tenant_id IN (SELECT tenant_id FROM tenants WHERE meta->>'session' IN (${inList(sids)}))`,
      ).n,
    ).toBe(0);
  }, 60_000);

  it('the sessions of one client address hold at most their share of the numbers', async () => {
    const mine = await chatPosts(
      Array.from({ length: 6 }, () => 'Is anyone free?'),
      clients[1] as string,
    );
    created.push(...mine);
    // A number held on the session row or written on a workspace.
    const holding = held(mine).filter((h) => h.phone || h.ws_phone);
    expect(holding).toHaveLength(2);
    for (const h of held(mine).filter((x) => !x.phone))
      expect(h).toMatchObject({ used: 0, kind: 'idle', ws_phone: null, workspaces: 1 });
    // Another address is not affected.
    const theirs = await chatPosts(['Is anyone free?'], clients[0] as string);
    created.push(...theirs);
    expect(held(theirs)[0]?.phone).toBeTruthy();
  }, 60_000);
});

describe.skipIf(!stackUp)('session sweep', () => {
  it('an idle session cannot come back once it stopped holding a visitor slot', async () => {
    const out = await inSandbox<{ live: boolean; back: boolean }>(
      `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
       const r = await s.admitSession('visitor', '${TAG}-idle');
       const live = Boolean(await s.lookupSession(r.session.sid));
       await pool.query("UPDATE visitor_sessions SET last_seen_at = now() - interval '2 hours' WHERE session_id = $1", [r.session.sid]);
       const back = Boolean(await s.lookupSession(r.session.sid));
       await pool.end(); console.log(JSON.stringify({ live, back }));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );
    expect(out).toEqual({ live: true, back: false });
  }, 60_000);

  it('a visit recorded while a workspace change holds the session never deadlocks with it', async () => {
    const out = await inSandbox<string[]>(
      `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
       const a = (await s.admitSession('visitor', '${TAG}-visit')).session;
       await pool.query("UPDATE visitor_sessions SET last_seen_at = now() - interval '1 minute' WHERE session_id = $1", [a.sid]);
       // A workspace change: the session row first, then the workspace it replaces.
       const change = await pool.connect();
       await change.query('BEGIN');
       await change.query('SELECT 1 FROM visitor_sessions WHERE session_id = $1 FOR UPDATE', [a.sid]);
       const visit = s.visitSession(a.sid).then(() => 'visit ok', (e) => 'visit: ' + e.message);
       await new Promise((r) => setTimeout(r, 300));
       const swap = change.query('DELETE FROM tenants WHERE tenant_id = $1', [a.tenantId])
         .then(() => change.query('COMMIT')).then(() => 'change ok', (e) => 'change: ' + e.message);
       const out = await Promise.all([visit, swap]);
       change.release(); await s.endSession(a.sid); await pool.end();
       console.log(JSON.stringify(out));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );
    expect(out).toEqual(['visit ok', 'change ok']);
  }, 60_000);

  /**
   * A workspace writer holds the session row, cleanup starts and blocks, then the writer changes the workspace
   * and commits: what each side reported, and whether the session and its workspaces are gone afterwards.
   */
  const cleanupDuringWrite = (cleanup: 'endSession' | 'sweepTenants', idle: boolean) =>
    inSandbox<{ cleanup: string; write: string; left: number }>(
      `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
       const a = (await s.admitSession('visitor', '${TAG}-cleanup')).session;
       ${idle ? `await pool.query("UPDATE visitor_sessions SET last_seen_at = now() - interval '2 hours' WHERE session_id = $1", [a.sid]);` : ''}
       const writer = await pool.connect();
       await writer.query('BEGIN');
       await writer.query('SELECT 1 FROM visitor_sessions WHERE session_id = $1 FOR UPDATE', [a.sid]);
       const cleanup = s.${cleanup}(${cleanup === 'endSession' ? 'a.sid' : ''}).then(() => 'ok', (e) => e.message);
       await new Promise((r) => setTimeout(r, 300));
       const write = writer.query("UPDATE tenants SET meta = meta || '{\\"chat_fallback\\":\\"\\"}' WHERE tenant_id = $1", [a.tenantId])
         .then(() => writer.query('COMMIT')).then(() => 'ok', (e) => e.message);
       const out = { cleanup: await cleanup, write: await write };
       writer.release();
       // The next sweep takes whatever this one left to a session that was in use.
       if ('${cleanup}' === 'sweepTenants') await s.sweepTenants();
       const left = (await pool.query("SELECT count(*)::int AS n FROM tenants WHERE meta->>'session' = $1", [a.sid])).rows[0].n
         + (await pool.query('SELECT count(*)::int AS n FROM visitor_sessions WHERE session_id = $1', [a.sid])).rows[0].n;
       await pool.end(); console.log(JSON.stringify({ ...out, left }));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );

  it('ending a session while a workspace change holds it never deadlocks with the change', async () => {
    expect(await cleanupDuringWrite('endSession', false)).toEqual({ cleanup: 'ok', write: 'ok', left: 0 });
  }, 60_000);

  it('sweeping an idle session while a workspace change holds it never deadlocks with the change', async () => {
    expect(await cleanupDuringWrite('sweepTenants', true)).toEqual({ cleanup: 'ok', write: 'ok', left: 0 });
  }, 60_000);

  it('ending a session never fails on a deadlock with a workflow writing to its workspace', async () => {
    // A workflow statement that upserts a row it already has (here a CRM mapping) holds that row, then inserts an
    // event, which needs the tenant row. The session's cleanup holds the tenant row and cascades into the mapping.
    const out = await inSandbox<{ cleanup: string; write: string; left: number }>(
      `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
       const a = (await s.admitSession('visitor', '${TAG}-deadlock')).session;
       await pool.query("INSERT INTO crm_mappings (tenant_id, client_id, system, object, local_id, external_id) VALUES ($1, 'stringybark-plumbing', 'ghl', 'contact', 'c1', 'x1')", [a.tenantId]);
       const workflow = await pool.connect();
       await workflow.query('BEGIN');
       await workflow.query("UPDATE crm_mappings SET external_id = 'x2' WHERE tenant_id = $1", [a.tenantId]);
       const cleanup = s.endSession(a.sid).then(() => 'ok', (e) => e.code ?? e.message);
       await new Promise((r) => setTimeout(r, 300));
       const write = workflow.query("INSERT INTO events (tenant_id, type, summary) VALUES ($1, 'crm.contact_upserted', 'test')", [a.tenantId])
         .then(() => workflow.query('COMMIT')).then(() => 'ok', async (e) => { await workflow.query('ROLLBACK'); return e.code ?? e.message; });
       const out = { cleanup: await cleanup, write: await write };
       workflow.release();
       const left = (await pool.query('SELECT count(*)::int AS n FROM tenants WHERE tenant_id = $1', [a.tenantId])).rows[0].n;
       await pool.end(); console.log(JSON.stringify({ ...out, left }));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );
    // Postgres aborts the cleanup (it waited first); the cleanup runs its delete again once the write is done.
    expect(out).toEqual({ cleanup: 'ok', write: 'ok', left: 0 });
  }, 60_000);

  it('a visit or a locked transaction that waited past the idle cutoff does not bring the session back', async () => {
    const out = await inSandbox<{ visit: boolean; locked: string | null; after: boolean }>(
      `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
       const a = (await s.admitSession('visitor', '${TAG}-revive')).session;
       // Live for another second and a half.
       await pool.query("UPDATE visitor_sessions SET last_seen_at = now() - make_interval(mins => $2) + interval '1.5 seconds' WHERE session_id = $1",
         [a.sid, Number(process.env.SESSION_IDLE_MINUTES ?? 30)]);
       const holder = await pool.connect();
       await holder.query('BEGIN');
       await holder.query('SELECT 1 FROM visitor_sessions WHERE session_id = $1 FOR UPDATE', [a.sid]);
       const visit = s.visitSession(a.sid);
       const locked = s.withLiveSession(a.sid, async () => 'ran');
       await new Promise((r) => setTimeout(r, 2500));
       await holder.query('COMMIT'); holder.release();
       const out = { visit: Boolean(await visit), locked: (await locked) ?? null, after: Boolean(await s.lookupSession(a.sid)) };
       await s.endSession(a.sid); await pool.end(); console.log(JSON.stringify(out));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );
    expect(out).toEqual({ visit: false, locked: null, after: false });
  }, 60_000);

  it('simultaneous scenario starts from one workspace start one run, use one allowance and never error', async () => {
    const sid = await inSandbox<string>(
      `const s = await import('${D}/console/sessions.js'); const { pool } = await import('${D}/lib/db.js');
       const r = await s.admitSession('visitor', '${TAG}-starts'); await pool.end(); console.log(JSON.stringify(r.session.sid));`,
      { SESSIONS_PER_CLIENT: '0', MAX_CONCURRENT_SESSIONS: '100000' },
    );
    // Both processes hold the same view of the session (the workspace the page showed) and start at once.
    const script = `
      const s = await import('${D}/console/sessions.js');
      const { pool } = await import('${D}/lib/db.js');
      const seen = await s.lookupSession(process.env.SID);
      const rs = await Promise.allSettled(Array.from({ length: 5 }, () =>
        s.startWorkspace(seen, 'scenario', { scenario_id: 's5-job-completed-closed-loop' }, { limit: 12, windowMinutes: 10 })));
      await pool.end();
      console.log(JSON.stringify({
        ok: rs.filter((r) => r.status === 'fulfilled' && r.value.ok).length,
        waited: rs.filter((r) => r.status === 'fulfilled' && !r.value.ok && r.value.reason === 'just_started').length,
        errors: rs.filter((r) => r.status === 'rejected').map((r) => String(r.reason)),
      }));`;
    type Started = { ok: number; waited: number; errors: string[] };
    const [a, b] = await Promise.all([
      inSandbox<Started>(script, { SID: sid }),
      inSandbox<Started>(script, { SID: sid }),
    ]);
    expect([...a.errors, ...b.errors]).toEqual([]);
    expect(a.ok + b.ok).toBe(1);
    expect(a.waited + b.waited).toBe(9);
    expect(
      one<{ runs: number; workspaces: number }>(
        `SELECT (SELECT runs_in_window FROM visitor_sessions WHERE session_id = '${sid}') AS runs,
                (SELECT count(*)::int FROM tenants WHERE meta->>'session' = '${sid}') AS workspaces`,
      ),
    ).toEqual({ runs: 1, workspaces: 1 });
  }, 60_000);

  it('removes an orphaned console workspace and keeps tenants that are not console sessions', async () => {
    const orphan = `v-${TAG}orphan0-1`.slice(0, 40);
    const plain = `${TAG}-plain`;
    sql(
      `INSERT INTO tenants (tenant_id, kind, expires_at, meta) VALUES
         ('${orphan}', 'visitor', now() + interval '1 hour', '{"session":"zzzzzzzzzzzzzzzz","workspace":1,"kind":"idle"}'),
         ('${plain}', 'visitor', now() + interval '1 hour', '{}');`,
    );
    const swept = await inSandbox<string[]>(`
      const s = await import('${D}/console/sessions.js');
      const { pool } = await import('${D}/lib/db.js');
      const gone = await s.sweepTenants();
      await pool.end();
      console.log(JSON.stringify(gone));`);
    expect(swept).toContain(orphan);
    expect(swept).not.toContain(plain);
    expect(one<{ n: number }>(`SELECT count(*)::int AS n FROM tenants WHERE tenant_id = '${plain}'`).n).toBe(
      1,
    );
    sql(`DELETE FROM tenants WHERE tenant_id = '${plain}';`);
  }, 60_000);
});

describe.skipIf(!stackUp)('private routes over HTTP', () => {
  const get = (path: string, headers: Record<string, string> = {}, method = 'GET', body?: string) =>
    fetch(`${SANDBOX}${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, body });

  it('admin, delivery and gateway management refuse a caller without the ops token', async () => {
    for (const [method, path, body] of [
      ['GET', '/vendors/_admin/state'],
      ['GET', '/vendors/_admin/requests'],
      ['POST', '/vendors/_admin/deliver', '{"vendor":"ghl","path":"ghl/inbound-message","payload":{}}'],
      ['POST', '/vendors/_admin/clock', '{"now":null}'],
      ['DELETE', '/vendors/_admin/tenants/local'],
      ['GET', '/llm/_debug/requests'],
      ['GET', '/llm/_recordings'],
      ['POST', '/llm/_debug/reload'],
    ] as const) {
      const res = await get(path, { 'x-backburner-tenant': 'local' }, method, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
    expect((await get('/vendors/_admin/packs', { 'x-backburner-ops-token': OPS_TOKEN })).status).toBe(200);
  });

  it('the gateway refuses a caller without its key', async () => {
    const res = await get(
      '/llm/v1/messages',
      {},
      'POST',
      JSON.stringify({
        model: 'claude-haiku-5-5',
        max_tokens: 10,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    );
    expect(res.status).toBe(401);
  });

  it('the console refuses an oversized body', async () => {
    const res = await fetch(`${SANDBOX}/chat`, {
      method: 'POST',
      headers: { 'hx-request': 'true', 'content-type': 'application/x-www-form-urlencoded' },
      body: `text=${'a'.repeat(20_000)}`,
    });
    expect(res.status).toBe(413);
  });

  it('migrations 0020 and 0021 are applied', () => {
    expect(
      execFileSync('docker', ['compose', 'ps', '-q', 'sandbox'], { cwd: root, encoding: 'utf8' }).trim(),
    ).not.toBe('');
    expect(
      one<{ n: number }>(
        "SELECT count(*)::int AS n FROM schema_migrations WHERE version LIKE '0020_%' OR version LIKE '0021_%'",
      ).n,
    ).toBe(2);
  });
});
