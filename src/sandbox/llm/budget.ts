// The live-call budget. Every upstream call reserves its worst-case cost before it starts and settles to the
// provider's reported usage afterwards, so the daily USD cap holds under concurrency:
//
//   reserve  under one lock: today's spend (settled + still reserved) + this call's worst case <= cap,
//            then insert the call as `reserved` at that worst case. Otherwise refuse (cap_reached).
//   settle   replace the reservation with the real cost from `usage` (status ok / error), or mark it
//            `unknown` and keep the worst case when nobody knows what the provider billed (timeout,
//            connection lost, unreadable response).
//
// A reservation that is never settled (the process died, or the settle write failed) keeps counting at its
// worst case: the ledger can overstate spend, never understate it. llm_calls is the ledger; the console's
// free-chat check reads the same rows.
import { pool, withTransaction } from '../../lib/db.js';
import { spentTodayUsd } from '../../lib/llm-spend.js';
import type { ReplayKey } from './replay-key.js';

export type CallRow = {
  tenant_id: string;
  mode: 'replay' | 'live' | 'record';
  model: string;
  key: ReplayKey;
  status: 'ok' | 'error' | 'cap_reached' | 'not_recorded';
  error?: string | undefined;
};

export type Settlement = {
  status: 'ok' | 'error' | 'unknown';
  input_tokens?: number;
  output_tokens?: number;
  /** Real cost; ignored for `unknown` (the worst case stays). */
  cost_usd?: number;
  latency_ms?: number;
  error?: string | undefined;
};

export type Reservation = { ok: true; id: string } | { ok: false; spentUsd: number };

export interface BudgetLedger {
  /** Records a call that needs no budget (replay, refusals, injected faults). Never throws. */
  log(row: CallRow): Promise<void>;
  /** Atomically reserves `worstUsd` against `capUsd` for today. Throws when the ledger cannot be written. */
  reserve(row: Omit<CallRow, 'status'>, worstUsd: number, capUsd: number): Promise<Reservation>;
  /** Settles a reservation. Throws when the write fails (the reservation then keeps its worst case). */
  settle(id: string, s: Settlement): Promise<void>;
  /** Today's live spend, including open reservations. */
  spentToday(): Promise<number>;
}

const LOCK_KEY = 7262102;

export class PgLedger implements BudgetLedger {
  async log(row: CallRow): Promise<void> {
    await pool
      .query(
        `INSERT INTO llm_calls (tenant_id, mode, model, prompt_version, replay_key, status, error)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          row.tenant_id,
          row.mode,
          row.model,
          row.key.prompt_version,
          row.key.key,
          row.status,
          row.error ?? null,
        ],
      )
      .catch((err: Error) => console.error(`[llm] could not log call: ${err.message}`));
  }

  async reserve(row: Omit<CallRow, 'status'>, worstUsd: number, capUsd: number): Promise<Reservation> {
    return withTransaction(async (db) => {
      await db.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
      const spent = await spentTodayUsd(db);
      const values = [row.tenant_id, row.mode, row.model, row.key.prompt_version, row.key.key];
      if (spent + worstUsd > capUsd) {
        await db.query(
          `INSERT INTO llm_calls (tenant_id, mode, model, prompt_version, replay_key, status)
           VALUES ($1,$2,$3,$4,$5,'cap_reached')`,
          values,
        );
        return { ok: false, spentUsd: spent };
      }
      const ins = await db.query<{ id: string }>(
        `INSERT INTO llm_calls (tenant_id, mode, model, prompt_version, replay_key, status, cost_usd)
         VALUES ($1,$2,$3,$4,$5,'reserved',$6) RETURNING llm_call_id::text AS id`,
        [...values, worstUsd],
      );
      return { ok: true, id: String(ins.rows[0]?.id) };
    });
  }

  async settle(id: string, s: Settlement): Promise<void> {
    await pool.query(
      `UPDATE llm_calls SET status = $2, input_tokens = $3, output_tokens = $4,
              cost_usd = CASE WHEN $2 = 'unknown' THEN cost_usd ELSE $5 END, latency_ms = $6, error = $7
        WHERE llm_call_id = $1 AND status = 'reserved'`,
      [
        id,
        s.status,
        s.input_tokens ?? 0,
        s.output_tokens ?? 0,
        s.cost_usd ?? 0,
        s.latency_ms ?? null,
        s.error ?? null,
      ],
    );
  }

  spentToday(): Promise<number> {
    return spentTodayUsd();
  }
}

export type MemoryRow = Omit<CallRow, 'status' | 'error'> &
  Omit<Partial<Settlement>, 'status'> & { id: string; status: string; cost_usd: number };

/** Same rules in memory (tests, and a sandbox without a database). Check-and-insert never awaits. */
export class MemoryLedger implements BudgetLedger {
  rows: MemoryRow[] = [];
  failSettle = false;
  private next = 1;

  async log(row: CallRow): Promise<void> {
    this.rows.push({ ...row, id: String(this.next++), cost_usd: 0 });
  }

  async reserve(row: Omit<CallRow, 'status'>, worstUsd: number, capUsd: number): Promise<Reservation> {
    const spent = this.spentNow();
    if (spent + worstUsd > capUsd) {
      this.rows.push({ ...row, id: String(this.next++), status: 'cap_reached', cost_usd: 0 });
      return { ok: false, spentUsd: spent };
    }
    const id = String(this.next++);
    this.rows.push({ ...row, id, status: 'reserved', cost_usd: worstUsd });
    return { ok: true, id };
  }

  async settle(id: string, s: Settlement): Promise<void> {
    if (this.failSettle) throw new Error('ledger unavailable');
    const r = this.rows.find((x) => x.id === id && x.status === 'reserved');
    if (!r) return;
    Object.assign(r, { ...s, cost_usd: s.status === 'unknown' ? r.cost_usd : (s.cost_usd ?? 0) });
  }

  async spentToday(): Promise<number> {
    return this.spentNow();
  }

  private spentNow(): number {
    return this.rows.filter((r) => r.mode !== 'replay').reduce((n, r) => n + r.cost_usd, 0);
  }
}
