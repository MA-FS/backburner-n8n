import { describe, expect, it } from 'vitest';
import { ReplyClass } from '../../contracts/common.js';
import {
  type ClassifierResponse,
  REPLY_CLASSES,
  readClassifierAnswer,
} from '../../src/code-nodes/reply-classifier.js';
import { runCodeNode } from '../support/code-node.js';

const answer = (text: string, extra: Partial<ClassifierResponse> = {}): ClassifierResponse => ({
  content: [{ type: 'text', text }],
  model: 'claude-haiku-5-5',
  usage: { input_tokens: 120, output_tokens: 9 },
  ...extra,
});

const CASES: Array<[string, ClassifierResponse]> = [
  ['a valid answer', answer('{"class":"interested","confidence":0.92}')],
  ['every class', answer('{"class":"complaint","confidence":0.5}')],
  ['confidence above 1', answer('{"class":"not_now","confidence":3}')],
  ['confidence below 0', answer('{"class":"opt_out","confidence":-0.4}')],
  ['an API error with a message', { error: { message: 'overloaded' } }],
  ['an API error without a message', { error: { type: 'x'.repeat(400) } as { message?: string } }],
  ['text that is not JSON', answer('I think this is interested')],
  ['no text block', { content: [{ type: 'tool_use' }], model: 'claude-haiku-5-5' }],
  ['no content', {}],
  ['an unknown class', answer('{"class":"maybe","confidence":0.9}')],
  ['no confidence', answer('{"class":"interested"}')],
  ['an unknown class and no confidence', answer('{"class":"maybe"}')],
  ['a JSON string', answer('"interested"')],
  ['a JSON zero', answer('0')],
  ['a JSON null', answer('null')],
];

describe('readClassifierAnswer', () => {
  it('knows the same classes as the contract', () => {
    expect(REPLY_CLASSES).toEqual(ReplyClass.options);
  });

  it('accepts a known class and clamps its confidence', () => {
    expect(readClassifierAnswer(answer('{"class":"interested","confidence":0.92}'))).toEqual({
      valid: true,
      class: 'interested',
      confidence: 0.92,
      source: 'llm',
      problem: null,
      model: 'claude-haiku-5-5',
      usage: { input_tokens: 120, output_tokens: 9 },
    });
    expect(readClassifierAnswer(answer('{"class":"not_now","confidence":3}')).confidence).toBe(1);
    expect(readClassifierAnswer(answer('{"class":"opt_out","confidence":-0.4}')).confidence).toBe(0);
  });

  it('marks anything unexpected invalid, with the reason', () => {
    const problem = (r: ClassifierResponse) => {
      const out = readClassifierAnswer(r);
      expect(out).toMatchObject({ valid: false, class: null, confidence: 0, source: 'llm' });
      return out.problem;
    };
    expect(problem({ error: { message: 'overloaded' } })).toBe('api: overloaded');
    expect(problem({ error: { type: 'x'.repeat(400) } as { message?: string } })).toHaveLength(300);
    expect(problem(answer('I think this is interested'))).toBe('not JSON');
    expect(problem({ content: [{ type: 'tool_use' }] })).toBe('not JSON');
    expect(problem(answer('{"class":"maybe","confidence":0.9}'))).toBe('unknown class maybe');
    expect(problem(answer('{"class":"interested"}'))).toBe('missing confidence');
    expect(problem(answer('{"class":"maybe"}'))).toBe('missing confidence');
  });

  it('passes the model and usage through, null when absent', () => {
    expect(readClassifierAnswer({ error: { message: 'x' } })).toMatchObject({ model: null, usage: null });
  });

  it('marks an answer that is JSON but not an object invalid, so it is asked again', () => {
    for (const text of ['null', '0', 'false', '""', '"interested"', '[]'])
      expect(readClassifierAnswer(answer(text)), text).toMatchObject({
        valid: false,
        class: null,
        confidence: 0,
        problem: 'not a JSON object',
      });
  });
});

describe('campaign-reply-classify reads both attempts with it', () => {
  for (const node of ['Check the answer', 'Check the second answer']) {
    it.each(CASES)(`${node}: %s`, async (_name, response) => {
      const out = (await runCodeNode('campaign-reply-classify', node, {
        json: response as Record<string, unknown>,
      })) as Array<{ json: unknown }>;
      expect(out).toEqual([{ json: readClassifierAnswer(response) }]);
    });
  }
});
