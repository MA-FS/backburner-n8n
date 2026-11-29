// Send-window boundaries with a controlled clock. Reactivation touches go Tue-Thu 09:00-17:00 in the
// recipient's own timezone: Melbourne observes daylight saving (AEDT, UTC+11, from the first Sunday in October
// to the first Sunday in April), Brisbane does not (AEST, UTC+10 all year). A held touch is re-dated to the
// next opening, computed in the recipient's timezone, so it is not retried every minute.
// Needs a running stack: STACK_TESTS=1 npx vitest run tests/campaigns
import { afterAll, describe, expect, it } from 'vitest';
import {
  createTenant,
  drain,
  dropTenants,
  seedTouch,
  setClock,
  settled,
  stackUp,
  touch,
} from '../support/stack.js';

const VIC = '+61491572665';
const QLD = '+61491572983';
const tenants: string[] = [];
afterAll(() => {
  dropTenants(tenants);
}, 60_000);

type Expect = 'sent' | { held: string };
const CASES: Array<[string, string, Expect, Expect]> = [
  // label, as_of, Melbourne recipient, Brisbane recipient
  [
    'Tue 08:59 AEDT: before the window',
    '2026-12-01T08:59:00+11:00',
    { held: '2026-11-30T22:00:00Z' },
    { held: '2026-11-30T23:00:00Z' },
  ],
  [
    'Tue 09:00 AEDT: opens in Melbourne, 08:00 in Brisbane',
    '2026-12-01T09:00:00+11:00',
    'sent',
    { held: '2026-11-30T23:00:00Z' },
  ],
  ['Tue 16:59 AEDT: open in both', '2026-12-01T16:59:00+11:00', 'sent', 'sent'],
  [
    'Tue 17:00 AEDT: closed in Melbourne, 16:00 in Brisbane',
    '2026-12-01T17:00:00+11:00',
    { held: '2026-12-01T22:00:00Z' },
    'sent',
  ],
  [
    'Thu 18:00 AEDT: held over the weekend',
    '2026-12-03T18:00:00+11:00',
    { held: '2026-12-07T22:00:00Z' },
    { held: '2026-12-07T23:00:00Z' },
  ],
  [
    'Sat 10:00 AEDT: not a send day',
    '2026-12-05T10:00:00+11:00',
    { held: '2026-12-07T22:00:00Z' },
    { held: '2026-12-07T23:00:00Z' },
  ],
  // Daylight saving starts Sun 4 Oct 2026: Melbourne moves to UTC+11, Brisbane stays on UTC+10.
  [
    'Tue 6 Oct 09:30 AEDT, first week of daylight saving',
    '2026-10-05T22:30:00Z',
    'sent',
    { held: '2026-10-05T23:00:00Z' },
  ],
  [
    'Thu 1 Oct 17:30 AEST: next opening is after the change',
    '2026-10-01T07:30:00Z',
    { held: '2026-10-05T22:00:00Z' },
    { held: '2026-10-05T23:00:00Z' },
  ],
  // Daylight saving ends Sun 4 Apr 2027: Melbourne is back on UTC+10.
  [
    'Tue 6 Apr 2027 08:30 AEST: still closed after the change',
    '2027-04-05T22:30:00Z',
    { held: '2027-04-05T23:00:00Z' },
    { held: '2027-04-05T23:00:00Z' },
  ],
  ['Tue 6 Apr 2027 09:00 AEST: open in both', '2027-04-05T23:00:00Z', 'sent', 'sent'],
];

describe.skipIf(!stackUp)('reactivation send window (recipient timezone, DST)', () => {
  it.each(CASES)(
    '%s',
    async (_label, asOf, vic, qld) => {
      const tenant = createTenant('window');
      tenants.push(tenant);
      // Pin the tenant clock as well, so a scheduled tick landing mid-test sees the same instant.
      setClock(tenant, asOf);
      const due = new Date(new Date(asOf).getTime() - 60_000).toISOString();
      const a = seedTouch(tenant, { phone: VIC, state: 'VIC', due });
      const b = seedTouch(tenant, { phone: QLD, state: 'QLD', due });
      await drain(tenant, asOf);
      await settled(tenant);
      for (const [id, want] of [
        [a.outbox_id, vic],
        [b.outbox_id, qld],
      ] as const) {
        const t = touch(id);
        if (want === 'sent') {
          expect(t.status, `outbox ${id}`).toBe('sent');
        } else {
          expect(t.status, `outbox ${id}`).toBe('held');
          expect(t.hold_reason).toBe('window');
          expect(t.due_at).toBe(want.held);
        }
      }
    },
    60_000,
  );

  it('holds a contact whose timezone is unknown', async () => {
    const tenant = createTenant('window');
    tenants.push(tenant);
    const asOf = '2026-12-01T10:00:00+11:00';
    setClock(tenant, asOf);
    const t = seedTouch(tenant, { phone: VIC, state: null, due: '2026-12-01T09:00:00+11:00' });
    const out = await drain(tenant, asOf);
    expect(out.marketing_sent).toBe(0);
    await settled(tenant);
    expect(touch(t.outbox_id)).toMatchObject({
      status: 'held',
      hold_reason: 'unknown_timezone',
      due_at: '2026-12-01T23:00:00Z',
    });
  }, 60_000);

  it('sends a check-in on Sunday evening but not after 20:00 (conversational hours)', async () => {
    const tenant = createTenant('window');
    tenants.push(tenant);
    setClock(tenant, '2026-12-06T19:59:00+11:00');
    const a = seedTouch(tenant, {
      phone: VIC,
      state: 'VIC',
      purpose: 'transactional',
      due: '2026-12-06T19:00:00+11:00',
    });
    await drain(tenant, '2026-12-06T19:59:00+11:00');
    await settled(tenant);
    expect(touch(a.outbox_id).status).toBe('sent');
    setClock(tenant, '2026-12-06T20:00:00+10:00');
    const b = seedTouch(tenant, {
      phone: QLD,
      state: 'QLD',
      purpose: 'transactional',
      due: '2026-12-06T20:00:00+10:00',
    });
    await drain(tenant, '2026-12-06T20:00:00+10:00');
    await settled(tenant);
    expect(touch(b.outbox_id)).toMatchObject({
      status: 'held',
      hold_reason: 'window',
      due_at: '2026-12-06T22:00:00Z',
    });
  }, 60_000);
});
