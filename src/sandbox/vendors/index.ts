// Vendor mocks (GoHighLevel, ServiceM8, Twilio, HubSpot, Retell). Each vendor mounts under its own prefix,
// mirroring the real API path below the vendor's base URL: https://services.leadconnectorhq.com/contacts/upsert
// becomes <sandbox>/vendors/ghl/contacts/upsert. `client_config.settings.vendor_base_urls` points the
// workflows at these prefixes in the demo and at the real hosts in production.
//
//   GET /vendors                the route catalogue: every route with the vendor doc it mirrors
//   /vendors/<vendor>/...       the mocks (auth, documented errors, rate limits, faults)
//   /vendors/_admin/...         scenario controls and state inspection (see admin.ts)
import { Hono } from 'hono';
import { adminApi } from './admin.js';
import { ghl } from './ghl.js';
import { hubspot } from './hubspot.js';
import { catalogue, mountVendor, type VendorDef } from './mount.js';
import { retell } from './retell.js';
import { servicem8 } from './servicem8.js';
import { twilio } from './twilio.js';

export const VENDORS: VendorDef[] = [ghl, servicem8, twilio, hubspot, retell];

export function vendorMocks(): Hono {
  const app = new Hono();
  app.get('/', (c) => c.json({ vendors: catalogue(VENDORS) }));
  app.route('/_admin', adminApi());
  for (const v of VENDORS) app.route(`/${v.id}`, mountVendor(v));
  return app;
}
