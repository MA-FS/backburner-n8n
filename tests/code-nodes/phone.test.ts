import { describe, expect, it } from 'vitest';
import { toE164Au } from '../../src/code-nodes/phone.js';

describe('toE164Au', () => {
  it('normalises the usual ways Australians write numbers', () => {
    expect(toE164Au('0491 570 006')).toBe('+61491570006');
    expect(toE164Au('+61 491 570 006')).toBe('+61491570006');
    expect(toE164Au('61491570006')).toBe('+61491570006');
    expect(toE164Au('(03) 5550 1234')).toBe('+61355501234');
    expect(toE164Au('12345')).toBeNull();
    expect(toE164Au('')).toBeNull();
  });
});
