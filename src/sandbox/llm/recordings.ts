// Recorded Messages API responses (fixtures/llm/**/*.json, one per replay key) and the conversations that
// belong to the scenarios. Both are read from disk at start-up and on POST /llm/_debug/reload.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { conversationHash } from '../../lib/conversation.js';

export type Recording = {
  key: string;
  scenario_id?: string;
  description?: string;
  response: Record<string, unknown>;
  /** Path below fixtures/llm/ (set when loaded). */
  file?: string;
};

/** fixtures/scenarios.json as far as this module reads it; steps are checked field by field. */
type ScenarioFileInput = { scenarios?: Array<{ steps?: Array<{ payload?: unknown; fixture?: string }> }> };

function walk(dir: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const p = join(dir, e);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith('.json') ? [p] : [];
  });
}

/** Every recording below `dir` by replay key. A JSON file without a key and a response is not a recording. */
export function loadRecordings(dir: string): Map<string, Recording> {
  const byKey = new Map<string, Recording>();
  for (const file of walk(dir)) {
    const rec = JSON.parse(readFileSync(file, 'utf8')) as Partial<Recording>;
    if (!rec.key || !rec.response) continue;
    if (byKey.has(rec.key)) throw new Error(`duplicate replay key ${rec.key} in ${file}`);
    byKey.set(rec.key, { ...rec, key: rec.key, response: rec.response, file: file.slice(dir.length + 1) });
  }
  return byKey;
}

/**
 * Conversation hashes that belong to the scenarios: every recorded conversation, plus every customer text
 * in fixtures/scenarios.json (as the first message of a conversation it would hash to the same value).
 */
export function scenarioConversations(recordings: Map<string, Recording>, fixturesDir: string): Set<string> {
  const out = new Set<string>();
  for (const k of recordings.keys()) {
    const conv = k.split('/')[1];
    if (conv) out.add(conv);
  }
  const addBody = (v: unknown) => {
    if (v && typeof v === 'object' && typeof (v as { body?: unknown }).body === 'string')
      out.add(conversationHash((v as { body: string }).body));
  };
  try {
    const file = JSON.parse(readFileSync(join(fixturesDir, 'scenarios.json'), 'utf8')) as ScenarioFileInput;
    for (const s of file.scenarios ?? [])
      for (const step of s.steps ?? []) {
        addBody(step.payload);
        if (step.fixture && /^[a-z0-9][a-z0-9/_-]*\.json$/.test(step.fixture)) {
          try {
            addBody(JSON.parse(readFileSync(join(fixturesDir, 'vendors', step.fixture), 'utf8')));
          } catch {
            // a missing fixture is the scenario runner's problem, not the gateway's
          }
        }
      }
  } catch {
    // no scenario file: the recordings alone mark scenario conversations
  }
  return out;
}
