// Headless checks for the shared sub-workflows against a running stack. Each check calls a sub-workflow
// through the ops/call-workflow harness with fixture inputs and asserts on its output and on the rows it
// wrote. Vendors are answered by n8n/checks/vendor-stub.mjs, a small recording stand-in started inside the
// sandbox container, **not** by the full sandbox mocks: it lets each check assert on the exact requests a
// sub-workflow made. The stack suites (tests/campaigns, tests/e2e) run the same workflows against the real
// mocks. The checks run in a throwaway tenant that is deleted at the end (KEEP_TENANT=1 keeps it).
//
//   COMPOSE_PROJECT_NAME=bb-dev PORT_OFFSET=100 npx tsx n8n/checks/sub-workflows.ts [filter]
import { crmChecks } from './crm.js';
import { check, reportContracts, setUp, summary, tearDown } from './harness.js';
import { inboundChecks } from './inbound.js';
import { incidentChecks } from './incidents.js';
import { sendChecks } from './send.js';

const filter = process.argv[2] ?? '';
const checks = { ...sendChecks, ...crmChecks, ...inboundChecks, ...incidentChecks };

const tenant = await setUp();
try {
  for (const [name, fn] of Object.entries(checks)) {
    if (filter && !name.includes(filter)) continue;
    console.log(name);
    try {
      await fn(tenant);
    } catch (err) {
      check(`${name} threw`, false, `${String(err)} ${String((err as Error)?.cause ?? '')}`);
    }
  }
  reportContracts();
} finally {
  tearDown(tenant);
}
const { passed, failed } = summary();
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
