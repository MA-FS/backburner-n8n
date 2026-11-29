import { describe, expect, it } from 'vitest';
import { getTenant } from '../../src/sandbox/vendors/core.js';
import { putCall } from '../../src/sandbox/vendors/retell.js';
import { call, newTenant, TOKENS } from './helpers.js';

describe('Retell get-call', () => {
  it('needs the API key as a bearer token and returns the stored call', async () => {
    const t = newTenant();
    expect((await call(t, 'retell', '/v2/get-call/abc')).json).toEqual({
      status: 'error',
      message: 'API key is missing or invalid.',
    });
    expect(
      (await call(t, 'retell', '/v2/get-call/abc', { headers: { authorization: TOKENS.retell } })).status,
    ).toBe(404);
    putCall(getTenant(t), { call_id: 'abc', agent_id: 'a', call_status: 'ended', call_type: 'phone_call' });
    const res = await call(t, 'retell', '/v2/get-call/abc', { headers: { authorization: TOKENS.retell } });
    expect(res.json).toMatchObject({ call_id: 'abc', call_status: 'ended' });
  });
});
