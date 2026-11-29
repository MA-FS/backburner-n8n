import { describe, expect, it } from 'vitest';
import { replayKeyFor } from '../../src/sandbox/llm/replay-key.js';

const system = 'prompt_version: plumbing@1\nYou are Sam.';
const first = { role: 'user', content: 'Hi,  hot water is LEAKING ' };

describe('replay key', () => {
  it('is stable across whitespace/case in the first customer message and prompt wording', () => {
    const a = replayKeyFor({ system, messages: [first] });
    const b = replayKeyFor({
      system: 'prompt_version: plumbing@1\nYou are Sam, reworded.',
      messages: [{ role: 'user', content: 'hi, hot water is leaking' }],
    });
    expect(a.key).toBe(b.key);
    expect(a).toMatchObject({ prompt_version: 'plumbing@1', user_turn: 1, step: 0 });
  });

  it('counts tool round trips within a turn and customer turns across the conversation', () => {
    const toolUse = { role: 'assistant', content: [{ type: 'tool_use' }] };
    const toolResult = { role: 'user', content: [{ type: 'tool_result' }] };
    const reply = { role: 'assistant', content: 'Tue 9am or 1pm?' };
    expect(replayKeyFor({ system, messages: [first, toolUse, toolResult] })).toMatchObject({
      user_turn: 1,
      step: 1,
    });
    expect(
      replayKeyFor({
        system,
        messages: [first, toolUse, toolResult, reply, { role: 'user', content: '9am' }],
      }),
    ).toMatchObject({ user_turn: 2, step: 0 });
  });

  it('reads a block-array system prompt and defaults to unversioned', () => {
    expect(replayKeyFor({ system: [{ type: 'text', text: system }], messages: [first] }).prompt_version).toBe(
      'plumbing@1',
    );
    expect(replayKeyFor({ messages: [first] }).prompt_version).toBe('unversioned');
  });
});
