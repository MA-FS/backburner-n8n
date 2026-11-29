import { describe, expect, it } from 'vitest';
import { firstMatch, negatedAt, normalise } from '../../src/code-nodes/agent-text.js';

describe('normalise', () => {
  it('lower-cases, straightens quotes and collapses whitespace', () => {
    expect(normalise('  Don’t   TEXT\n“me”  ')).toBe('don\'t text "me"');
  });
});

describe('negation-aware matching', () => {
  const smell = [/gas smell/, /smell of gas/];

  it('skips a match negated within the four words before it', () => {
    expect(firstMatch('there is no gas smell now', smell)).toBeNull();
    expect(firstMatch('there is no gas smell now', smell, true)).toBe('gas smell');
    expect(negatedAt('it is not really flooding', 'it is not really '.length)).toBe(true);
  });

  it('takes a later match when an earlier one is negated', () => {
    expect(firstMatch('no gas smell inside but a smell of gas outside', smell)).toBe('smell of gas');
  });

  it('ignores a negation further back than the window', () => {
    expect(negatedAt('no worries, the hot water now leaks', 'no worries, the hot water now '.length)).toBe(
      false,
    );
  });
});
