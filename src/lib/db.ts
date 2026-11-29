// Postgres for the console and the sandbox: one small pool per process (the sandbox is light; n8n does the
// heavy lifting), and the one way to run a transaction on it.
import pg from 'pg';
import { config } from './config.js';

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 5 });

/**
 * Runs `fn` inside one transaction on a pooled client: COMMIT when it resolves, ROLLBACK and rethrow when it
 * throws (a failed ROLLBACK is ignored so the original error surfaces). The client always goes back to the pool.
 */
export async function withTransaction<T>(
  fn: (db: pg.PoolClient) => Promise<T>,
  opts: { readOnly?: boolean } = {},
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query(opts.readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/** Postgres' code for a statement it aborted to break a deadlock. */
const DEADLOCK = '40P01';

/**
 * Deletes tenants inside the caller's transaction, again if Postgres aborts the delete to break a deadlock.
 * A workflow statement can hold a row of the tenant's (an upsert of a row it already has) and then wait for
 * the tenant row (an insert that references it), while the delete holds the tenant row and cascades into that
 * row. The delete started waiting first, so it is the statement Postgres aborts. Under a savepoint the
 * transaction survives that, the workflow's statement finishes, and the delete runs again.
 */
export async function deleteTenants<R extends pg.QueryResultRow>(
  db: pg.PoolClient,
  text: string,
  values: unknown[],
  tries = 3,
): Promise<pg.QueryResult<R>> {
  for (let attempt = 1; ; attempt++) {
    await db.query('SAVEPOINT delete_tenants');
    try {
      const result = await db.query<R>(text, values);
      await db.query('RELEASE SAVEPOINT delete_tenants');
      return result;
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT delete_tenants');
      if ((err as { code?: string }).code !== DEADLOCK || attempt >= tries) throw err;
    }
  }
}
