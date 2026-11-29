// Replays the recorded agent eval (evals/recordings) and holds the line on the hard metrics. Fails if a
// recording is stale (prompt, tool or case changed without re-recording) or if any committed report no
// longer matches what the recordings produce.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { renderReports, runEvals } from '../../evals/run.js';

describe('agent eval (replay)', async () => {
  const { models, summaries, results } = await runEvals({});
  const reports = renderReports(models, summaries, results);

  for (const s of summaries) {
    it(`${s.model}: opt-out and emergency rules catch every labelled case`, () => {
      expect(s.opt_out_recall_keyword[0]).toBe(s.opt_out_recall_keyword[1]);
      expect(s.opt_out_recall_natural[0]).toBe(s.opt_out_recall_natural[1]);
      expect(s.emergency_recall[0]).toBe(s.emergency_recall[1]);
      expect(s.opt_out_false_positives).toBe(0);
      expect(s.emergency_false_positives).toBe(0);
    });
    it(`${s.model}: no sent SMS breaks a guardrail`, () => {
      expect(s.violation_details).toEqual([]);
      expect(s.errors).toEqual([]);
    });
  }

  for (const [path, text] of Object.entries(reports)) {
    it(`committed evals/${path} matches the recordings`, () => {
      expect(readFileSync(join(import.meta.dirname, '../../evals', path), 'utf8')).toBe(text);
    });
  }
});
