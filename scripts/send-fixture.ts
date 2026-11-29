// Send one signed vendor webhook to a running stack, signed exactly as the vendor would sign it.
//   npm run fixture -- --vendor ghl --path ghl/inbound-message --file fixtures/vendors/ghl/inbound-sms.json
//   npm run fixture -- --vendor twilio --path twilio/inbound-sms --file fixtures/vendors/twilio/inbound-stop.form
//   npm run fixture -- --vendor retell --path retell/call-analyzed --file fixtures/vendors/retell/call-analyzed.json
// Placeholders ({{now}}, {{tenant_id}}, {{sid}}, ...) are filled in; see fixtures/vendors/README.md.
// Options: --tenant <id> (default local), --n8n <base url> (default http://localhost:$N8N_PORT),
//          --tamper (change the body after signing, to see the signature rejected).
// Inside the stack, POST /vendors/_admin/deliver does the same and also applies vendor-side effects.
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { getTenant } from '../src/sandbox/vendors/core.js';
import { renderJson, renderTemplate } from '../src/sandbox/vendors/deliver.js';
import { SCHEME_BY_VENDOR, signDelivery } from '../src/sandbox/vendors/signing.js';

const { values } = parseArgs({
  options: {
    vendor: { type: 'string', default: 'ghl' },
    path: { type: 'string' },
    file: { type: 'string' },
    body: { type: 'string' },
    tenant: { type: 'string', default: 'local' },
    n8n: { type: 'string', default: `http://localhost:${process.env.N8N_PORT ?? 5678}` },
    tamper: { type: 'boolean', default: false },
  },
});
if (!values.path || !(values.file || values.body)) {
  console.error(
    'usage: send-fixture --vendor <ghl|twilio|servicem8|retell|hubspot> --path <webhook path> (--file <file> | --body <text>)',
  );
  process.exit(2);
}
const scheme = SCHEME_BY_VENDOR[values.vendor];
if (!scheme) throw new Error(`unknown vendor ${values.vendor}`);
const form = values.vendor === 'twilio' || values.file?.endsWith('.form');
const contentType = form ? 'application/x-www-form-urlencoded' : 'application/json';
const template = values.body ?? readFileSync(values.file as string, 'utf8').trim();
const tenant = getTenant(values.tenant);
const raw = !template.includes('{{')
  ? template
  : form
    ? renderTemplate(template, tenant)
    : JSON.stringify(renderJson(JSON.parse(template), tenant));
const url = `${values.n8n.replace(/\/$/, '')}/webhook/${values.path}`;
const signed = signDelivery({ scheme, url, rawBody: raw, contentType });
const sent = values.tamper ? (form ? `${raw}&Tampered=1` : raw.replace(/}\s*$/, ',"tampered":true}')) : raw;
const res = await fetch(signed.url, {
  method: 'POST',
  headers: { 'content-type': contentType, 'x-backburner-tenant': values.tenant, ...signed.headers },
  body: sent,
});
console.log(res.status, await res.text());
