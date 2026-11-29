// One real Schedule Trigger tick: no ops call, just a due touch, a tenant clock inside the window, and the
// published `campaign-outbox-drain` firing on its one-minute schedule.
// Needs a running stack: STACK_TESTS=1 npx vitest run tests/campaigns
import { afterAll, describe, expect, it } from 'vitest';
import {
  createTenant,
  dropTenants,
  events,
  eventually,
  seedTouch,
  setClock,
  stackUp,
  touch,
} from '../support/stack.js';

const tenants: string[] = [];
afterAll(() => {
  dropTenants(tenants);
}, 60_000);

describe.skipIf(!stackUp)('scheduled drain', () => {
  it('sends a due touch on the next one-minute tick', async () => {
    const tenant = createTenant('tick');
    tenants.push(tenant);
    setClock(tenant, '2026-12-01T10:00:00+11:00'); // Tuesday 10:00 in Melbourne
    const t = seedTouch(tenant, { phone: '+61491578888', state: 'VIC', due: '2026-12-01T09:30:00+11:00' });
    const sent = await eventually(() => touch(t.outbox_id).status === 'sent', 90_000, 2_000);
    expect(sent).toBe(true);
    const e = events(tenant, 'campaign.touch_sent')[0];
    expect(e?.payload.to).toBe('+61491578888');
  }, 120_000);
});
