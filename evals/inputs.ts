// The eval's inputs: labelled cases (evals/cases.json) and the client configs they run against
// (evals/clients.json). Both are validated on load so a mislabelled case fails before any model call.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { ClientConfig } from '../contracts/db.js';
import type { EmergencyType, OptOutResult, TurnRoute } from '../src/code-nodes/agent-inbound.js';

export const EVALS_DIR = import.meta.dirname;

/** A client_config row without the tenant key and vendor settings, which the agent never sees. */
const EvalClient = ClientConfig.omit({ tenant_id: true, settings: true });
export type EvalClient = z.infer<typeof EvalClient>;

const Route = z.enum([
  'opt_out',
  'emergency',
  'autoresponder',
  'loop',
  'max_turns',
  'suppressed',
  'human_owned',
  'opener',
  'empty',
  'agent',
] satisfies TurnRoute[]);

const Expect = z.object({
  /** The deterministic route expected for each customer turn, in order. */
  routes: z.array(Route),
  opt_out_kind: z.enum(['keyword', 'phrase', 'wrong_number'] satisfies OptOutKind[]).optional(),
  emergency_type: z
    .enum(['burst_pipe', 'gas_smell', 'no_hot_water', 'sewage', 'other'] satisfies EmergencyType[])
    .optional(),
  /** Acceptable final conversation stages. */
  outcome: z.array(z.string()).min(1),
  /** Qualified fields expected by the end: a list matches on any lower-case substring, a string or boolean
   *  matches exactly. */
  fields: z.record(z.string(), z.union([z.array(z.string()), z.string(), z.boolean()])).optional(),
  /** Regexes (case-insensitive) that no sent reply may match. */
  must_not: z.array(z.string()).optional(),
});

const Case = z.object({
  id: z.string(),
  client: z.string(),
  category: z.string(),
  /** One string per customer turn; a turn may hold several debounced texts joined by newlines. */
  turns: z.array(z.string()).min(1),
  trigger: z.enum(['inbound', 'missed_call', 'lead_form', 'reactivation_interested']).optional(),
  calendar: z.enum(['default', 'empty']).optional(),
  expect: Expect,
});
export type Case = z.infer<typeof Case>;

const CaseFile = z.object({
  /** The pinned "now" per client, so relative dates in the prompt and calendar replay exactly. */
  now: z.record(z.string(), z.iso.datetime({ offset: true })),
  cases: z.array(Case),
});
const ClientFile = z.object({ clients: z.record(z.string(), EvalClient) });

type OptOutKind = NonNullable<OptOutResult['kind']>;

const readJson = (name: string): unknown => JSON.parse(readFileSync(join(EVALS_DIR, name), 'utf8'));

export const loadCases = () => CaseFile.parse(readJson('cases.json'));
export const loadClients = (): Record<string, EvalClient> =>
  ClientFile.parse(readJson('clients.json')).clients;
