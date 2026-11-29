import { describe, expect, it } from 'vitest';
import { fill, hasPlaceholder } from '../../src/console/scenarios/placeholders.js';

const ctx = { tenantId: 'v-abc-1', now: () => new Date('2026-12-01T00:00:00.000Z') };

describe('scenario placeholders', () => {
  it('fills tenant and clock tokens anywhere in a payload', () => {
    const out = fill({ id: '{{tenant_id}}-s1-m1', at: '{{now}}', later: ['{{now+86400s}}'], n: 3 }, ctx);
    expect(out).toEqual({
      id: 'v-abc-1-s1-m1',
      at: '2026-12-01T00:00:00.000Z',
      later: ['2026-12-02T00:00:00.000Z'],
      n: 3,
    });
  });
  it('supports negative offsets and leaves unknown tokens detectable', () => {
    expect(fill('{{now-60s}}', ctx)).toBe('2026-11-30T23:59:00.000Z');
    expect(hasPlaceholder(fill('{{nope}}', ctx))).toBe(true);
  });
});
