// @ts-check
// Applies db/migrations/*.sql to the app database in filename order, once each, inside a transaction,
// then the idempotent seeds. A failed migration rolls back, exits nonzero and skips the seeds.
// Uses the `pg` driver bundled with the n8n image, so the bootstrap container needs no extra image.
//   node migrate.mjs [/db/migrations]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire('/usr/local/lib/node_modules/n8n/package.json');
/** @type {typeof import('pg')} */
const { Client } = require('pg');

/** @typedef {import('pg').Client} PgClient */

/** @param {string} dir */
const sqlFiles = (dir) =>
  readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

/** @param {unknown} err */
const message = (err) => (err instanceof Error ? err.message : String(err));

/**
 * Runs `work` in one transaction; on error rolls back, logs `<tag> failed on <label>` and returns false.
 * @param {PgClient} client
 * @param {string} tag
 * @param {string} label
 * @param {() => Promise<void>} work
 */
async function inTransaction(client, tag, label, work) {
  await client.query('BEGIN');
  try {
    await work();
    await client.query('COMMIT');
    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`[${tag}] failed on ${label}: ${message(err)}`);
    return false;
  }
}

/**
 * Applies each migration not yet recorded in schema_migrations. Stops at the first failure.
 * @param {PgClient} client
 * @param {string} dir
 */
async function migrate(client, dir) {
  await client.query(
    'CREATE TABLE IF NOT EXISTS schema_migrations (version text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
  );
  const done = new Set(
    (await client.query('SELECT version FROM schema_migrations')).rows.map((r) => r.version),
  );
  const files = sqlFiles(dir);
  for (const file of files.filter((f) => !done.has(f))) {
    const ok = await inTransaction(client, 'migrate', file, async () => {
      await client.query(readFileSync(join(dir, file), 'utf8'));
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
    });
    if (!ok) return false;
    console.log(`[migrate] applied ${file}`);
  }
  console.log(`[migrate] ${files.length} migration file(s), schema up to date`);
  return true;
}

/**
 * Seeds are idempotent and re-applied on every bootstrap: db/seed/*.sql in order, then db/seed.sql. Each runs
 * with the sandbox and n8n webhook base URLs set for the transaction, so seeded client config points at this
 * stack. Stops at the first failure.
 * @param {PgClient} client
 * @param {string} dbDir
 */
async function seed(client, dbDir) {
  const seedDir = join(dbDir, 'seed');
  const seedFile = join(dbDir, 'seed.sql');
  const files = [
    ...(existsSync(seedDir) ? sqlFiles(seedDir).map((f) => join(seedDir, f)) : []),
    ...(existsSync(seedFile) ? [seedFile] : []),
  ];
  for (const file of files) {
    const ok = await inTransaction(client, 'seed', file, async () => {
      await client.query("SELECT set_config('backburner.sandbox_url', $1, true)", [
        process.env.SANDBOX_URL ?? 'http://sandbox:3000',
      ]);
      // n8n's webhook base URL, for callback URLs a vendor is given per request (Twilio StatusCallback).
      await client.query("SELECT set_config('backburner.n8n_webhook_url', $1, true)", [
        process.env.N8N_WEBHOOK_URL ?? 'http://localhost:5678/',
      ]);
      await client.query(readFileSync(file, 'utf8'));
    });
    if (!ok) return false;
    console.log(`[seed] applied ${file.replace(/^.*\/db\//, 'db/')}`);
  }
  return true;
}

const dir = process.argv[2] ?? '/db/migrations';
const client = new Client({ connectionString: process.env.APP_DATABASE_URL });
await client.connect();
try {
  // One bootstrap at a time per database: concurrent releases queue here instead of racing.
  await client.query('SELECT pg_advisory_lock(7262001)');
  const ok = (await migrate(client, dir)) && (await seed(client, join(dir, '..')));
  if (!ok) process.exitCode = 1;
} finally {
  await client.end();
}
