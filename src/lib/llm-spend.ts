// Live model spend today, from the llm_calls ledger. The sandbox gateway reserves against it and the console
// stops offering free chat at the same figure, so both read it here.
import type pg from 'pg';
import { pool } from './db.js';

/**
 * US$ of live (not replayed) model calls since midnight, database time. A reservation counts at its worst
 * case until it settles.
 */
export async function spentTodayUsd(db: pg.Pool | pg.PoolClient = pool): Promise<number> {
  const { rows } = await db.query<{ usd: number }>(
    "SELECT coalesce(sum(cost_usd), 0)::float AS usd FROM llm_calls WHERE mode <> 'replay' AND created_at >= date_trunc('day', now())",
  );
  return Number(rows[0]?.usd ?? 0);
}
