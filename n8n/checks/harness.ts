// The harness for the headless sub-workflow checks: a throwaway tenant whose vendor base URLs point at the
// recording stub (n8n/checks/vendor-stub.mjs, started inside the sandbox container), calls through
// ops/call-workflow, and a reporter. A workflow with a declared contract (contracts/workflows.ts
// SUB_WORKFLOWS) that is called within its input contract must answer within its output contract.
import type { z } from 'zod';
import { SUB_WORKFLOWS } from '../../contracts/workflows.js';
import { compose, createTenant, dropTenants, runWorkflow, sql } from '../../tests/support/stack.js';

const STUB_PORT = 4010;
const STUB = `http://sandbox:${STUB_PORT}`;

// ---- reporting -----------------------------------------------------------------------------------------------

let passed = 0;
const failures: string[] = [];

export function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    passed += 1;
    console.log(`  ok   ${label}`);
  } else {
    failures.push(label);
    console.log(
      `  FAIL ${label}${detail === undefined ? '' : `\n       ${JSON.stringify(detail).slice(0, 600)}`}`,
    );
  }
}

export const summary = () => ({ passed, failed: failures.length });

/** Polls `fn` once a second until `until` accepts its value or `ms` passes; returns the last value. */
export async function waitFor<T>(fn: () => T, until: (v: T) => boolean, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  let v = fn();
  while (!until(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 1000));
    v = fn();
  }
  return v;
}

// ---- calling a workflow ------------------------------------------------------------------------------------

type Contracted = keyof typeof SUB_WORKFLOWS;
/** A workflow's output: its declared contract where it has one. Extra fields stay readable as unknown. */
export type Output<W extends string> = (W extends Contracted
  ? Partial<z.infer<(typeof SUB_WORKFLOWS)[W]['output']>>
  : unknown) &
  Record<string, unknown>;

const contractCalls = new Map<string, number>();
const offContractCalls = new Map<string, number>();
const tally = (m: Map<string, number>, id: string) => m.set(id, (m.get(id) ?? 0) + 1);

/**
 * Runs the workflow through ops/call-workflow and returns the HTTP status and its output item (`{}` when
 * there is none). A successful call to a contracted workflow whose output does not parse is a failed check.
 */
export async function call<W extends string>(
  workflowId: W,
  inputs: Record<string, unknown>,
): Promise<{ status: number; out: Output<W> }> {
  const res = await runWorkflow(workflowId, inputs);
  const out = (res.output && typeof res.output === 'object' ? res.output : {}) as Output<W>;
  const contract = SUB_WORKFLOWS[workflowId as Contracted];
  // A check that sends inputs outside the contract (an unknown scheme, say) tests the refusal, not the shape.
  if (contract && res.status < 300) {
    if (!contract.input.safeParse(inputs).success) tally(offContractCalls, workflowId);
    else {
      const parsed = contract.output.safeParse(res.output);
      if (parsed.success) tally(contractCalls, workflowId);
      else
        check(`${workflowId} output matches its contract`, false, {
          output: res.output,
          issues: parsed.error.issues,
        });
    }
  }
  return { status: res.status, out };
}

/** One line per contracted workflow whose every judged output parsed, with the calls that were not judged. */
export function reportContracts(): void {
  for (const [id, n] of contractCalls) {
    const off = offContractCalls.get(id);
    check(
      `${id}: ${n} outputs match contracts/workflows.ts${off ? ` (${off} ${off === 1 ? 'call' : 'calls'} outside the input contract)` : ''}`,
      true,
    );
  }
}

// ---- the recording vendor stub -------------------------------------------------------------------------------

export type StubRequest<B = Record<string, unknown>> = {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: B;
};

/** Calls the stub's control API from inside the sandbox container (the stub is not published to the host). */
function stubApi(method: string, path: string, body?: unknown): unknown {
  const script = `fetch('http://127.0.0.1:${STUB_PORT}${path}', { method: '${method}', headers: { 'content-type': 'application/json' }, body: ${
    body === undefined ? 'undefined' : JSON.stringify(JSON.stringify(body))
  } }).then((r) => r.text()).then((t) => process.stdout.write(t))`;
  return JSON.parse(compose(['exec', '-T', 'sandbox', 'node', '-e', script]) || 'null');
}

export const stub = {
  /** Every request the stub received since the last `clear`. */
  requests: <B = Record<string, unknown>>() => stubApi('GET', '/_requests') as StubRequest<B>[],
  clear: () => stubApi('DELETE', '/_requests'),
  /** Fail the next `times` requests whose path matches `path` (a regular expression). */
  fault: (f: {
    path: string;
    status: number;
    times: number;
    headers?: Record<string, string>;
    body?: unknown;
  }) => stubApi('POST', '/_faults', f),
  clearFaults: () => stubApi('DELETE', '/_faults'),
};

// ---- the tenant ----------------------------------------------------------------------------------------------

/** An hours window open around the clock. */
export const ALWAYS = {
  days: ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'],
  start: '00:00',
  end: '23:59',
};

/** The checks' contacts, fixed ids so the checks can name them. */
export const C = {
  vic: '00000000-0000-4000-8000-00000000b001',
  suppressed: '00000000-0000-4000-8000-00000000b002',
  noTz: '00000000-0000-4000-8000-00000000b003',
  qld: '00000000-0000-4000-8000-00000000b004',
  stop: '00000000-0000-4000-8000-00000000b005',
};

/**
 * A tenant with both demo clients open around the clock, every vendor answered by the stub, and five contacts:
 * VIC with inferred SMS consent, an opted-out one, one with no known timezone (express consent), QLD (no
 * consent), and a QLD number the carrier reports as unsubscribed. Starts the stub if it is not running.
 */
export async function setUp(): Promise<string> {
  const tenant = createTenant('check', {
    vendorBaseUrls: {
      ghl: `${STUB}/ghl`,
      servicem8: `${STUB}/servicem8`,
      twilio: `${STUB}/twilio`,
      hubspot: `${STUB}/hubspot`,
    },
    hours: { conversational: ALWAYS, reactivation: ALWAYS },
    settings: { sms_cost_cents_per_segment: 5.5 },
  });
  try {
    sql(`
      INSERT INTO contacts (contact_id, tenant_id, client_id, phone_e164, first_name, state) VALUES
        ('${C.vic}', '${tenant}', 'stringybark-plumbing', '+61491570156', 'Alex', 'VIC'),
        ('${C.suppressed}', '${tenant}', 'stringybark-plumbing', '+61491570157', 'Sasha', 'VIC'),
        ('${C.noTz}', '${tenant}', 'stringybark-plumbing', '+61491570158', 'Casey', NULL),
        ('${C.qld}', '${tenant}', 'quandong-street-dental', '+61491570159', 'Riley', 'QLD'),
        ('${C.stop}', '${tenant}', 'quandong-street-dental', '+61491570737', 'Morgan', 'QLD');
      INSERT INTO suppressions (tenant_id, client_id, contact_id, channel, reason)
        VALUES ('${tenant}', 'stringybark-plumbing', '${C.suppressed}', 'all', 'opt_out');
      INSERT INTO consent_events (tenant_id, contact_id, channel, basis, source, occurred_at) VALUES
        ('${tenant}', '${C.vic}', 'sms', 'inferred', 'quote_request', now() - interval '30 days'),
        ('${tenant}', '${C.noTz}', 'sms', 'express', 'web_form', now() - interval '3 days');
    `);
    compose(['cp', 'n8n/checks/vendor-stub.mjs', 'sandbox:/tmp/vendor-stub.mjs']);
    try {
      stub.requests();
    } catch {
      compose(['exec', '-d', 'sandbox', 'node', '/tmp/vendor-stub.mjs', String(STUB_PORT)]);
      await new Promise((r) => setTimeout(r, 1000));
    }
    stub.clear();
    stub.clearFaults();
    return tenant;
  } catch (err) {
    tearDown(tenant);
    throw err;
  }
}

export function tearDown(tenant: string): void {
  dropTenants([tenant]);
}

/** sub-send-sms inputs for the VIC contact; `over` replaces any of them. */
export const sendInputs = (tenant: string, over: Record<string, unknown>) => ({
  tenant_id: tenant,
  client_id: 'stringybark-plumbing',
  contact_id: C.vic,
  to: '+61491570156',
  body: 'Hi Alex, Sam from Stringybark here.',
  purpose: 'conversational',
  conversation_id: '',
  business_key: `check:${Math.random().toString(36).slice(2)}`,
  source_workflow: 'checks',
  ...over,
});

export type Checks = Record<string, (tenant: string) => Promise<void>>;
