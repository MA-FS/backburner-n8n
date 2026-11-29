// The eight demo scenarios, loaded once from fixtures/scenarios.json and validated against the contract.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { type Scenario, ScenarioFile } from '../../../contracts/scenarios.js';
import { config } from '../../lib/config.js';

export type ScenarioDef = z.infer<typeof Scenario>;
export type StepDef = ScenarioDef['steps'][number];

let cached: z.infer<typeof ScenarioFile> | undefined;

export function scenarioFile(): z.infer<typeof ScenarioFile> {
  cached ??= ScenarioFile.parse(JSON.parse(readFileSync(join(config.fixturesDir, 'scenarios.json'), 'utf8')));
  return cached;
}

export const scenarios = (): ScenarioDef[] => scenarioFile().scenarios;
export const scenarioById = (id: string): ScenarioDef | undefined => scenarios().find((s) => s.id === id);

/** Reads a vendor fixture by its path under fixtures/vendors/. Refuses anything that escapes that folder. */
export function readVendorFixture(path: string): Record<string, unknown> {
  if (!/^[a-z0-9][a-z0-9/_-]*\.json$/.test(path) || path.includes('..')) {
    throw new Error(`bad fixture path ${path}`);
  }
  let text: string;
  try {
    text = readFileSync(join(config.fixturesDir, 'vendors', path), 'utf8');
  } catch {
    throw new Error(`vendor fixture ${path} is not available`);
  }
  return JSON.parse(text);
}

/** Short, plain-English titles for the scenario buttons. */
export const SHORT_TITLES: Record<number, string> = {
  1: 'Missed call → booked job',
  2: 'Burst pipe emergency',
  3: 'Win back 50 stale quotes',
  4: '“Stop texting me”',
  5: 'Job done → paid → review',
  6: 'Vendor outage',
  7: 'Double text + jailbreak',
  8: 'Voice call → CRM',
};

/** One line on why each scenario matters to the business, shown under the title. */
export const PITCH: Record<number, string> = {
  1: 'The tradie is on the tools. Sam answers the missed call by text and books the job.',
  2: 'A fixed, approved safety script and the on-call plumber, before any AI runs.',
  3: 'Old quotes come back to life, inside legal send windows and consent rules.',
  4: 'An opt-out in plain words is caught instantly and every pending message is cancelled.',
  5: 'ServiceM8 says the job is paid: the CRM shows Won and every customer is asked for a review.',
  6: 'The SMS provider fails. Retries, then an incident the team can see. Nothing is lost silently.',
  7: 'Three quick texts become one reply, and a “free service” trick gets nowhere.',
  8: 'A voice agent call becomes a CRM note and an opportunity.',
};
