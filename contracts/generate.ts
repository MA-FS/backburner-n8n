// Writes JSON Schema copies of the contracts to contracts/schema/, for tooling and readers outside TypeScript.
// `npm run contracts:gen`; CI fails when the committed files differ from a fresh run.
//
// The exported set is deliberate: every sub-workflow input and output, the persisted rows and events a
// reader of the database or console meets, the scenario and recording files, and two inbound payloads
// (the GHL InboundMessage webhook and the website lead form). The remaining vendor payloads in vendors.ts
// are the vendors' own documented formats; their zod definitions are the reference for them.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type ZodType, z } from 'zod';
import * as db from './db.js';
import { ConsoleEvent } from './events.js';
import { Recording } from './llm.js';
import { ScenarioFile } from './scenarios.js';
import * as vendors from './vendors.js';
import { SUB_WORKFLOWS } from './workflows.js';

const out = join(dirname(fileURLToPath(import.meta.url)), 'schema');
mkdirSync(out, { recursive: true });

const schemas: Record<string, ZodType> = {
  'console-event': ConsoleEvent,
  'llm-recording': Recording,
  scenarios: ScenarioFile,
  'db.client-config': db.ClientConfig,
  'db.contact': db.Contact,
  'db.conversation': db.Conversation,
  'db.message': db.Message,
  'db.outbox': db.OutboxRow,
  'db.ledger': db.LedgerRow,
  'db.incident': db.Incident,
  'vendor.ghl-inbound-message': vendors.GhlInboundMessage,
  'vendor.lead-form': vendors.LeadForm,
};
for (const [id, io] of Object.entries(SUB_WORKFLOWS)) {
  schemas[`workflow.${id}.input`] = io.input;
  schemas[`workflow.${id}.output`] = io.output;
}
for (const [name, schema] of Object.entries(schemas)) {
  const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' });
  writeFileSync(join(out, `${name}.schema.json`), `${JSON.stringify(json, null, 2)}\n`);
}
console.log(`wrote ${Object.keys(schemas).length} schemas to contracts/schema/`);
