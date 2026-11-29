// Renders credentials.json for `n8n import:credentials`, replacing ${VAR} placeholders with environment
// values. Credential ids are fixed so workflow JSON can reference them; secrets never live in the file.
import { readFileSync } from 'node:fs';

const template = readFileSync(process.argv[2], 'utf8');
const missing = new Set();
const rendered = template.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g, (_, name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) missing.add(name);
  return JSON.stringify(value ?? '').slice(1, -1);
});
if (missing.size) {
  console.error(`[credentials] missing environment variables: ${[...missing].join(', ')}`);
  process.exit(1);
}
const creds = JSON.parse(rendered);
console.error(`[credentials] ${creds.length} credential stub(s): ${creds.map((c) => c.id).join(', ')}`);
process.stdout.write(JSON.stringify(creds));
