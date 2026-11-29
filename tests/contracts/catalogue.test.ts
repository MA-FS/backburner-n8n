import { describe, expect, it } from 'vitest';
import { VENDORS } from '../../src/sandbox/vendors/index.js';
import { app } from './helpers.js';

const DOC_HOSTS: Record<string, string[]> = {
  ghl: ['marketplace.gohighlevel.com'],
  servicem8: ['developer.servicem8.com'],
  twilio: ['www.twilio.com'],
  hubspot: ['developers.hubspot.com'],
  retell: ['docs.retellai.com'],
};

describe('vendor route catalogue', () => {
  it('cites a vendor documentation URL for every route', () => {
    for (const v of VENDORS) {
      for (const r of v.routes) {
        const host = new URL(r.doc).host;
        expect(DOC_HOSTS[v.id], `${v.id} ${r.method} ${r.path}`).toContain(host);
        expect(r.summary.length).toBeGreaterThan(5);
      }
    }
  });

  it('has unique routes and covers the endpoints the workflows call', () => {
    const all = VENDORS.flatMap((v) => v.routes.map((r) => `${v.id} ${r.method} ${r.path}`));
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBeGreaterThanOrEqual(25);
    for (const must of [
      'ghl POST /contacts/upsert',
      'ghl POST /opportunities/',
      'ghl POST /conversations/messages',
      'ghl GET /calendars/{calendarId}/free-slots',
      'ghl POST /calendars/events/appointments',
      'servicem8 GET /api_1.0/job.json',
      'servicem8 GET /api_1.0/job/{uuid}.json',
      'twilio POST /2010-04-01/Accounts/{AccountSid}/Messages.json',
      'hubspot POST /crm/v3/objects/contacts/batch/upsert',
      'hubspot POST /crm/v3/objects/{objectType}',
      'retell GET /v2/get-call/{call_id}',
    ]) {
      expect(all).toContain(must);
    }
  });

  it('serves the catalogue at GET /vendors', async () => {
    const res = await app.request('/');
    const body = (await res.json()) as { vendors: Array<{ id: string; routes: unknown[] }> };
    expect(body.vendors.map((v) => v.id)).toEqual(['ghl', 'servicem8', 'twilio', 'hubspot', 'retell']);
  });

  it('answers unknown paths with the vendor error shape', async () => {
    const res = await app.request('/ghl/nope', { headers: { authorization: 'Bearer x' } });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ statusCode: 404 });
  });
});
