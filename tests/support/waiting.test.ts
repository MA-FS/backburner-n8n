// The stack suites' waiting helpers: a wait that runs out is a failure naming what was awaited, never a
// falsy value a caller can overlook. `poll` is the one wait that may run out (a settle window).
import { describe, expect, it } from 'vitest';
import { eventually, poll } from '../support/stack.js';

describe('waiting for the stack', () => {
  it('returns the first truthy value', async () => {
    let n = 0;
    expect(await eventually(() => (++n >= 3 ? `ready after ${n}` : ''), 1000, 1)).toBe('ready after 3');
  });

  it('throws when the wait runs out, naming the check and its last value', async () => {
    await expect(eventually(() => 0, 30, 5)).rejects.toThrow(
      'timed out after 0.03 s waiting for () => 0 (last value: 0)',
    );
  });

  it('polls a settle window to its end and returns the last value either way', async () => {
    expect(await poll(() => false, 30, 5)).toBe(false);
    expect(await poll(() => 'done', 30, 5)).toBe('done');
  });
});
