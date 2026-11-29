// A delivery that names an unusable fixture file is refused with the admin API's JSON 400, like a missing one,
// including a file whose metadata lookup or read fails, or that disappears between the two.
import { afterEach, describe, expect, it, vi } from 'vitest';

/** The fixture path whose metadata lookup or read fails, and how, as a failing or changing disk would. */
const failing = vi.hoisted(() => ({ path: '', op: 'read' as 'read' | 'stat', code: 'EIO' }));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  const failOn =
    <F extends (...a: never[]) => unknown>(op: 'read' | 'stat', real: F) =>
    (path: unknown, ...rest: unknown[]) => {
      if (failing.path && failing.op === op && String(path).endsWith(failing.path))
        throw Object.assign(new Error(`${failing.code}: ${op} '${String(path)}'`), { code: failing.code });
      return (real as unknown as (...a: unknown[]) => unknown)(path, ...rest);
    };
  return {
    ...fs,
    readFileSync: failOn('read', fs.readFileSync) as typeof fs.readFileSync,
    statSync: failOn('stat', fs.statSync) as typeof fs.statSync,
  };
});

const { vendorMocks } = await import('../../src/sandbox/vendors/index.js');
afterEach(() => {
  Object.assign(failing, { path: '', op: 'read', code: 'EIO' });
});

const app = vendorMocks();
const post = (route: 'sign' | 'deliver', fixture: string) =>
  app.request(`/_admin/${route}`, {
    method: 'POST',
    headers: { 'x-backburner-ops-token': 'ops-local-token', 'content-type': 'application/json' },
    body: JSON.stringify({ vendor: 'ghl', path: 'ghl/inbound-message', fixture }),
  });

describe('admin delivery fixtures', () => {
  for (const route of ['sign', 'deliver'] as const) {
    it.each([
      ['README.md', 'fixture README.md is not a JSON object'],
      ['ghl', 'fixture ghl not found'],
      ['../vendors-elsewhere/x.json', 'fixture ../vendors-elsewhere/x.json not found'],
      ['nope.json', 'fixture nope.json not found'],
    ])(`${route}: %s is a 400 with a JSON error`, async (fixture, error) => {
      const res = await post(route, fixture);
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error });
    });

    it.each([
      ['read', 'EIO', 'fixture ghl/inbound-sms.json could not be read (EIO)'],
      ['stat', 'EIO', 'fixture ghl/inbound-sms.json could not be read (EIO)'],
      ['stat', 'ENOENT', 'fixture ghl/inbound-sms.json not found'],
      ['read', 'ENOENT', 'fixture ghl/inbound-sms.json not found'],
    ] as const)(
      `${route}: a fixture whose %s fails with %s is a 400 with a JSON error`,
      async (op, code, error) => {
        Object.assign(failing, { path: 'ghl/inbound-sms.json', op, code });
        const res = await post(route, 'ghl/inbound-sms.json');
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error });
      },
    );
  }
});
