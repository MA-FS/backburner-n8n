// End-to-end: the SMS agent scenarios (1, 2, 7, 8) against a running stack in replay mode.
//   E2E=1 PORT_OFFSET=<offset> COMPOSE_PROJECT_NAME=<project> npx vitest run tests/agent/scenarios.e2e.test.ts
// Skipped unless E2E=1.
import { describe, expect, it } from 'vitest';
import { loadScenarios, runScenario } from './scenario-runner.js';

const enabled = process.env.E2E === '1';
const AGENT_SCENARIOS = [
  's1-missed-call-booking',
  's2-burst-pipe-emergency',
  's7-double-text-injection',
  's8-retell-call-analyzed',
];

describe.skipIf(!enabled)('SMS agent scenarios (replay)', () => {
  const file = loadScenarios();
  for (const id of AGENT_SCENARIOS) {
    const scenario = file.scenarios.find((s) => s.id === id);
    it(id, async () => {
      if (!scenario) throw new Error(`scenario ${id} missing from fixtures/scenarios.json`);
      const result = await runScenario(scenario, { ghlBaseUrl: process.env.SCENARIO_GHL_BASE_URL });
      for (const step of result.steps)
        expect(step.status !== null && step.status < 300, `step ${step.step}: ${step.body}`).toBe(true);
      const failed = result.observations.filter((o) => o.ok === false);
      const trace = result.events.map((e) => `${e.type}: ${e.summary}`).join('\n');
      expect(
        failed.map((o) => o.detail),
        `trace:\n${trace}`,
      ).toEqual([]);
    }, 120_000);
  }
});
