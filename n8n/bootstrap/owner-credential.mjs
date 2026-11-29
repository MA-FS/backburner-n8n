// The n8n editor login for this install. Generated once, on the first bootstrap, and kept in the
// `n8nowner` volume (mounted read-only into the n8n container at /run/backburner): a random password (or
// N8N_OWNER_PASSWORD when set) and its bcrypt hash, which n8n reads through
// N8N_INSTANCE_OWNER_PASSWORD_HASH_FILE. Nothing about it is committed.
//   node owner-credential.mjs /home/node/.n8n
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

// A deployment that supplies the hash itself (N8N_INSTANCE_OWNER_PASSWORD_HASH, e.g. a platform secret) keeps it.
if (process.env.N8N_INSTANCE_OWNER_PASSWORD_HASH) {
  console.log(
    '[owner] the n8n owner password hash comes from N8N_INSTANCE_OWNER_PASSWORD_HASH; nothing generated',
  );
  process.exit(0);
}

const require = createRequire('/usr/local/lib/node_modules/n8n/package.json');
const bcrypt = require('bcryptjs');

const dir = process.argv[2] ?? '/home/node/.n8n';
const plain = join(dir, 'owner-password.txt');
const hash = join(dir, 'owner-password.bcrypt');
mkdirSync(dir, { recursive: true });

if (!existsSync(plain) || !existsSync(hash)) {
  // Letters and digits only, with one of each class so n8n's password rules always pass.
  const password =
    process.env.N8N_OWNER_PASSWORD || `Bb-${randomBytes(12).toString('base64url').replace(/[-_]/g, 'x')}9a`;
  writeFileSync(plain, `${password}\n`, { mode: 0o600 });
  writeFileSync(hash, bcrypt.hashSync(password, 10), { mode: 0o644 });
  chmodSync(plain, 0o644); // read by the n8n container's own user; the volume is not exposed to the host
  console.log('[owner] generated the n8n editor password for this install');
}
const email = process.env.N8N_OWNER_EMAIL || 'owner@backburner.test';
console.log(`[owner] n8n editor login: ${email} / ${readFileSync(plain, 'utf8').trim()}`);
