// The console registers a free chat under the id the gateway derives from a request's first message, and the
// scenario recordings are keyed by the same hash of each scenario's customer text.
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { conversationHash } from '../../src/lib/conversation.js';
import { loadRecordings, scenarioConversations } from '../../src/sandbox/llm/recordings.js';
import { replayKeyFor } from '../../src/sandbox/llm/replay-key.js';

const FIXTURES = join(import.meta.dirname, '../../fixtures');

describe('conversation hash', () => {
  it('ignores case and whitespace', () => {
    expect(conversationHash('  Hi   THERE\n')).toBe(conversationHash('hi there'));
    expect(conversationHash('')).toBe('e3b0c44298fc');
  });

  it('is the conversation part of the replay key', () => {
    const key = replayKeyFor({ messages: [{ role: 'user', content: 'My hot water is out' }] });
    expect(key.conversation).toBe(conversationHash('my hot water is out'));
  });

  it('keys the scenario recordings that start from one customer text by the hash of that text', () => {
    const recordings = [...loadRecordings(join(FIXTURES, 'llm'))].filter(([, r]) =>
      /^(s1-missed-call-booking|s3-stale-quote-reactivation)\//.test(r.file ?? ''),
    );
    const fromScenarioTexts = scenarioConversations(new Map(), FIXTURES);
    expect(recordings).toHaveLength(8);
    for (const [key] of recordings) expect(fromScenarioTexts).toContain(key.split('/')[1]);
  });
});
