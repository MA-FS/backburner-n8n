// The eight demo scenarios (fixtures/scenarios.json): what the console sends, and what must be observed.
import { z } from 'zod';
import { ClientId, E164, IsoDateTime } from './common.js';

/** One input the scenario runner sends. Payloads may contain {{tenant_id}}, {{now}} and {{now+<n>s}}
 *  placeholders, which the runner fills in. Vendor fixtures are signed exactly as the vendor would sign. */
export const ScenarioStep = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('webhook'),
    at_ms: z.number().int().nonnegative(),
    vendor: z.enum(['ghl', 'twilio', 'servicem8', 'retell', 'web_form']),
    /** Webhook path below <n8n>/webhook/. */
    path: z.string(),
    content_type: z
      .enum(['application/json', 'application/x-www-form-urlencoded'])
      .default('application/json'),
    /** Inline payload, or a file under fixtures/vendors/. */
    payload: z.record(z.string(), z.unknown()).optional(),
    fixture: z.string().optional(),
    /** Re-send the previous step byte for byte (duplicate delivery). */
    replay_of: z.number().int().nonnegative().optional(),
    /**
     * Send only once the scenario's customer has had this many texts, however long after `at_ms` that is. A
     * customer answers what they were asked, so each text starts its own agent turn, as it did when the
     * conversation was recorded; without it a slow turn would take two texts as one. Replies count by when
     * they were stored: if fewer were stored by the cutoff (this step's offset or the time every check has its
     * verdict, whichever is later), this step and every step after it are not sent, and the run fails saying
     * which reply never came.
     */
    after_replies: z.number().int().positive().optional(),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal('ops'),
    at_ms: z.number().int().nonnegative(),
    path: z.string(),
    payload: z.record(z.string(), z.unknown()).default({}),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal('sandbox'),
    at_ms: z.number().int().nonnegative(),
    /** Sandbox admin action, e.g. 'fault' (arm a 429/500 on a vendor route) or 'clock' (set demo time). */
    action: z.enum(['fault', 'clock', 'seed']),
    args: z.record(z.string(), z.unknown()),
    note: z.string().optional(),
  }),
]);

/** Something that must be true by `within_ms` after the scenario starts. */
export const Observation = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('event'),
    type: z.string(),
    /** Exact count (default: at least one). */
    count: z.number().int().nonnegative().optional(),
    where: z.record(z.string(), z.unknown()).optional(),
    within_ms: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('sql'),
    /** Query against the app DB with $1 = tenant_id; must return one row whose `ok` column is true. */
    query: z.string(),
    within_ms: z.number().int().positive(),
    note: z.string().optional(),
  }),
  z.object({
    kind: z.literal('mock'),
    vendor: z.enum(['ghl', 'servicem8', 'twilio', 'hubspot', 'retell', 'mailpit']),
    /** Mock state assertion, e.g. { "object": "opportunity", "stage": "Booked", "count": 1 }. */
    expect: z.record(z.string(), z.unknown()),
    within_ms: z.number().int().positive(),
  }),
  z.object({
    kind: z.literal('absent'),
    /** Event type that must NOT appear (e.g. a second booking, a send to a suppressed contact). */
    type: z.string(),
    where: z.record(z.string(), z.unknown()).optional(),
  }),
]);

export const Scenario = z.object({
  id: z.string().regex(/^s[1-8]-[a-z0-9-]+$/),
  number: z.number().int().min(1).max(8),
  title: z.string(),
  client_id: ClientId,
  customer_phone: E164.nullable(),
  summary: z.string(),
  workflows: z.array(z.string()).min(1),
  replay_prompt_versions: z.array(z.string()),
  steps: z.array(ScenarioStep).min(1),
  expect: z.array(Observation).min(1),
});

export const ScenarioFile = z.object({
  description: z.string(),
  /** Demo time every scenario run starts at (a `clock` step can move it). Replays then behave the same on
   *  any day: send windows, the agent's "today" and calendar slots all follow the tenant's demo clock. */
  demo_clock: IsoDateTime.optional(),
  phone_allocation: z.record(z.string(), E164),
  scenarios: z.array(Scenario).length(8),
});
export type ScenarioFile = z.infer<typeof ScenarioFile>;
