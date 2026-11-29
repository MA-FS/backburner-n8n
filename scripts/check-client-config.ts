// Validates client_config rows (JSON lines on stdin, from psql) against the ClientConfig contract.
import { ClientConfig } from '../contracts/db.js';

let input = '';
for await (const chunk of process.stdin) input += chunk;
const rows = input.split('\n').filter((l) => l.trim());
let bad = 0;
for (const line of rows) {
  const parsed = ClientConfig.safeParse(JSON.parse(line));
  if (!parsed.success) {
    bad++;
    console.error(JSON.stringify(parsed.error.issues.slice(0, 5)));
  }
}
console.log(`${rows.length - bad}/${rows.length} client_config rows match the contract`);
process.exit(bad || rows.length === 0 ? 1 : 0);
