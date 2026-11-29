// Sandbox admin API (/vendors/_admin/*): what the scenario runner, the console and the tests use to drive
// and inspect the mocks. Private network only, like the mocks themselves; the public console proxies the
// few calls a visitor needs. Every call is scoped to the tenant in `x-backburner-tenant` (or `tenant` in
// the body).
//
//   POST   /action          a scenario `sandbox` step as-is: {action: fault|clock|seed, args}
//   POST   /fault           arm a fault sequence on a vendor route      GET /faults   DELETE /faults
//   POST   /clock           set demo time {now: ISO | null}             GET /clock
//   POST   /seed            load a seed pack {pack, ...vars}, or records {servicem8, ghl}   GET /packs
//   POST   /patch           change one record in place {vendor?, resource, uuid, fields} (no webhooks)
//   POST   /limits          override a rate limit {vendor, name, max, interval_ms}
//   GET    /state           records {vendor, object}       POST /expect  mock assertion
//   GET    /requests        recent vendor requests (method, route, status, fault)
//   POST   /sign            sign a payload as the vendor would, without sending it
//   POST   /deliver         render, sign and POST a webhook to n8n (applies vendor side effects)
//   POST   /contacts        register a contact the vendor already knows (free-chat phone numbers)
//   PATCH  /servicem8/job/:uuid   change a job and fire ServiceM8's thin webhooks to subscribers
//   GET    /servicem8/utilisation booked utilisation for the next 5 business days
//   DELETE /tenants/:id     drop a tenant's mock state (the tenant sweeper calls this)
//
// Every route needs the ops token (X-Backburner-Ops-Token, compared in constant time). The private network
// is not the only boundary: anything else that can reach the sandbox still cannot pick a tenant, read or
// reset its state, or make the sandbox send a signed webhook.
//
// The operations themselves live in fixtures.ts (seed packs, fixture files) and controls.ts (faults, clock,
// expectations, ServiceM8 job changes); this module validates requests and translates results and errors.
import type { Context } from 'hono';
import { Hono } from 'hono';
import { z } from 'zod';
import { OPS_TOKEN_HEADER, requireSecret } from '../../lib/auth.js';
import { config } from '../../lib/config.js';
import { armFault, evaluateExpectation, setDemoClock, updateServicem8Job } from './controls.js';
import { getTenant, nowFor, resetTenant, table, tenantOf, VENDOR_IDS, type VendorId } from './core.js';
import { deliver, prepareDelivery, WEBHOOK_PATH } from './deliver.js';
import { LLM_FAULT_TENANT, listHolds, releaseHold, SMTP_FAULT_TENANT } from './faults.js';
import { listPacks, loadRecords, seedPack, type VendorRecords, withFixture } from './fixtures.js';
import { ghlContact } from './ghl/contacts.js';
import { bookedUtilisation, usePackSchedule } from './servicem8.js';

export const FaultRequest = z.object({
  vendor: z.enum(['ghl', 'servicem8', 'twilio', 'hubspot', 'retell', 'anthropic', 'smtp']),
  /** "POST /conversations/messages" (documented path), "POST *", or "*". */
  route: z.string().default('*'),
  sequence: z
    .array(
      z.union([
        z.number().int().min(400).max(599),
        z.literal('timeout'),
        z.object({
          status: z.number().int(),
          retry_after_s: z.number().optional(),
          delay_ms: z.number().optional(),
          /** Run the real handler, then answer with this error (the vendor acted; the response was lost). */
          after: z.boolean().optional(),
          /** Park the request at this named point until POST /release (see FaultStep.hold). */
          hold: z
            .string()
            .regex(/^[a-z0-9-]{1,40}$/)
            .optional(),
        }),
      ]),
    )
    .min(1),
  retry_after_s: z.number().nonnegative().optional(),
  delay_ms: z.number().nonnegative().optional(),
});

export const SeedRequest = z.looseObject({ pack: z.string().regex(/^[a-z0-9-]+$/) });

export const DeliverRequest = z.object({
  vendor: z.enum(['ghl', 'twilio', 'servicem8', 'retell', 'hubspot', 'web_form']),
  /** Below <n8n>/webhook/: plain path segments only (see WEBHOOK_PATH in deliver.ts). */
  path: z.string().regex(WEBHOOK_PATH, 'path must be plain segments below /webhook/'),
  payload: z.record(z.string(), z.unknown()).optional(),
  /** A file under fixtures/vendors/ (used when no payload is given). */
  fixture: z.string().optional(),
  raw: z.string().optional(),
  content_type: z.enum(['application/json', 'application/x-www-form-urlencoded']).optional(),
  vars: z.record(z.string(), z.string()).optional(),
  scheme: z.enum(['ghl-ed25519', 'twilio-hmac-sha1', 'hubspot-v3', 'retell', 'servicem8', 'none']).optional(),
  tamper: z.boolean().optional(),
});

export const ExpectRequest = z.object({
  vendor: z.enum(['ghl', 'servicem8', 'twilio', 'hubspot', 'retell']),
  /** { object: 'appointment', count?: n, ...field filters }; "from_invoice" matches a ServiceM8 job's invoiced total. */
  expect: z.record(z.string(), z.unknown()),
});

const tenantFor = (c: Context, body?: Record<string, unknown>) =>
  getTenant(
    typeof body?.tenant === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(body.tenant)
      ? body.tenant
      : tenantOf(c),
  );

async function json(c: Context): Promise<Record<string, unknown>> {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? b : {};
  } catch {
    return {};
  }
}

const bad = (c: Context, message: string, status = 400) => c.json({ error: message }, status as 400);
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function adminApi(): Hono {
  const app = new Hono();
  app.use(
    '*',
    requireSecret(OPS_TOKEN_HEADER, () => config.opsToken, 'ops token required'),
  );

  app.post('/action', async (c) => {
    const body = await json(c);
    const t = tenantFor(c, body);
    const args = (body.args ?? {}) as Record<string, unknown>;
    try {
      switch (body.action) {
        case 'fault': {
          const req = FaultRequest.parse(args);
          return c.json({ ok: true, fault: armFault(t, req) });
        }
        case 'clock': {
          const now = await setDemoClock(t, (args.now as string | null) ?? null);
          return c.json({ ok: true, now: now.toISOString() });
        }
        case 'seed':
          return c.json({ ok: true, ...(await seedPack(t, String(args.pack), args)) });
        default:
          return bad(c, `unknown action ${String(body.action)}`);
      }
    } catch (err) {
      return bad(c, messageOf(err));
    }
  });

  app.post('/fault', async (c) => {
    const body = await json(c);
    const parsed = FaultRequest.safeParse(body);
    if (!parsed.success) return bad(c, parsed.error.message);
    return c.json({ ok: true, fault: armFault(tenantFor(c, body), parsed.data) });
  });
  app.get('/faults', (c) =>
    c.json({
      faults: [
        ...tenantFor(c).faults,
        ...getTenant(LLM_FAULT_TENANT).faults,
        ...getTenant(SMTP_FAULT_TENANT).faults,
      ],
    }),
  );
  app.delete('/faults', (c) => {
    const t = tenantFor(c);
    const n = t.faults.length;
    t.faults = [];
    getTenant(LLM_FAULT_TENANT).faults = [];
    getTenant(SMTP_FAULT_TENANT).faults = [];
    return c.json({ ok: true, cleared: n });
  });

  // Synchronisation points for tests: which named holds have a request parked, and release one. Holds on the
  // LLM gateway and the SMTP relay live under their pseudo-tenants (neither carries a tenant).
  const holdTenant = (c: Context, body?: Record<string, unknown>) => {
    const named = String(body?.tenant ?? c.req.header('x-backburner-tenant') ?? '');
    return [LLM_FAULT_TENANT, SMTP_FAULT_TENANT].includes(named) ? named : tenantFor(c, body).id;
  };
  app.get('/holds', (c) => c.json({ holds: listHolds(holdTenant(c)) }));
  app.post('/release', async (c) => {
    const body = await json(c);
    const name = String(body.hold ?? '');
    if (!/^[a-z0-9-]{1,40}$/.test(name)) return bad(c, 'hold must be a name');
    return c.json({ ok: true, released: releaseHold(holdTenant(c, body), name) });
  });

  app.get('/clock', (c) => {
    const t = tenantFor(c);
    return c.json({ now: nowFor(t).toISOString(), offset_ms: t.clockOffsetMs });
  });
  app.post('/clock', async (c) => {
    const body = await json(c);
    try {
      const now = await setDemoClock(tenantFor(c, body), (body.now as string | null) ?? null);
      return c.json({ now: now.toISOString() });
    } catch (err) {
      return bad(c, messageOf(err));
    }
  });

  app.get('/packs', (c) => c.json({ packs: listPacks() }));
  app.post('/seed', async (c) => {
    const body = await json(c);
    // Pre-resolved records (tests that build a pack at their own as-of time): {servicem8: {...}, ghl: {...}}.
    if (body.pack === undefined && (body.servicem8 || body.ghl)) {
      const t = tenantFor(c, body);
      const records = body as VendorRecords;
      if (records.servicem8?.staff?.length) usePackSchedule(t);
      return c.json({ ok: true, loaded: loadRecords(t, records) });
    }
    const parsed = SeedRequest.safeParse(body);
    if (!parsed.success) return bad(c, parsed.error.message);
    try {
      return c.json({ ok: true, ...(await seedPack(tenantFor(c, body), parsed.data.pack, body)) });
    } catch (err) {
      return bad(c, messageOf(err));
    }
  });

  // Changes a record in place without any vendor side effects (PATCH /servicem8/job/:uuid fires webhooks).
  app.post('/patch', async (c) => {
    const body = await json(c);
    const t = tenantFor(c, body);
    const vendor = (typeof body.vendor === 'string' ? body.vendor : 'servicem8') as VendorId;
    if (!VENDOR_IDS.includes(vendor)) return bad(c, `unknown vendor ${vendor}`);
    if (typeof body.resource !== 'string' || typeof body.uuid !== 'string')
      return bad(c, 'resource and uuid are required');
    const rec = table(t, vendor, body.resource).get(body.uuid);
    if (!rec) return bad(c, `${body.resource} ${body.uuid} not found`, 404);
    Object.assign(rec, (body.fields ?? {}) as Record<string, unknown>);
    return c.json({ ok: true, record: rec });
  });

  app.post('/limits', async (c) => {
    const body = await json(c);
    const t = tenantFor(c, body);
    if (typeof body.vendor !== 'string' || typeof body.name !== 'string')
      return bad(c, 'vendor and name are required');
    if (body.max === null) t.limitOverrides.delete(`${body.vendor}:${body.name}`);
    else
      t.limitOverrides.set(`${body.vendor}:${body.name}`, {
        max: Number(body.max),
        intervalMs: Number(body.interval_ms ?? 10_000),
      });
    return c.json({ ok: true, overrides: Object.fromEntries(t.limitOverrides) });
  });

  app.get('/state', (c) => {
    const t = tenantFor(c);
    const vendor = c.req.query('vendor') as VendorId | undefined;
    const object = c.req.query('object');
    if (vendor && !VENDOR_IDS.includes(vendor)) return bad(c, `unknown vendor ${vendor}`);
    const out: Record<string, Record<string, unknown[]>> = {};
    for (const v of vendor ? [vendor] : VENDOR_IDS) {
      out[v] = {};
      for (const [name, rows] of Object.entries(t.objects[v])) {
        if (object && name !== object) continue;
        (out[v] as Record<string, unknown[]>)[name] = [...rows.values()];
      }
    }
    return c.json({ tenant: t.id, now: nowFor(t).toISOString(), state: out });
  });

  app.post('/expect', async (c) => {
    const body = await json(c);
    const parsed = ExpectRequest.safeParse(body);
    if (!parsed.success) return bad(c, parsed.error.message);
    try {
      return c.json(
        evaluateExpectation(tenantFor(c, body), parsed.data.vendor as VendorId, parsed.data.expect),
      );
    } catch (err) {
      return bad(c, messageOf(err));
    }
  });

  app.get('/requests', (c) => {
    const t = tenantFor(c);
    const vendor = c.req.query('vendor');
    const limit = Number(c.req.query('limit') ?? 100);
    return c.json({ requests: t.requests.filter((r) => !vendor || r.vendor === vendor).slice(0, limit) });
  });

  app.post('/sign', async (c) => {
    const body = await json(c);
    const parsed = DeliverRequest.safeParse(body);
    if (!parsed.success) return bad(c, parsed.error.message);
    const t = tenantFor(c, body);
    const input = withFixture(parsed.data);
    if (input instanceof Error) return bad(c, input.message);
    const p = prepareDelivery(t, input);
    return c.json({
      url: p.url,
      signed_url: p.signed.url,
      headers: p.signed.headers,
      content_type: p.contentType,
      body: p.raw,
    });
  });

  app.post('/deliver', async (c) => {
    const body = await json(c);
    const parsed = DeliverRequest.safeParse(body);
    if (!parsed.success) return bad(c, parsed.error.message);
    const input = withFixture(parsed.data);
    if (input instanceof Error) return bad(c, input.message);
    try {
      return c.json(await deliver(tenantFor(c, body), input));
    } catch (err) {
      return bad(c, `delivery failed: ${messageOf(err)}`, 502);
    }
  });

  app.post('/contacts', async (c) => {
    const body = await json(c);
    const t = tenantFor(c, body);
    if (typeof body.phone !== 'string') return bad(c, 'phone is required');
    const contact = ghlContact(t, {
      id: typeof body.id === 'string' ? body.id : undefined,
      phone: body.phone,
      firstName: typeof body.first_name === 'string' ? body.first_name : undefined,
      lastName: typeof body.last_name === 'string' ? body.last_name : undefined,
    });
    return c.json({ ok: true, ghl_contact: contact });
  });

  app.patch('/servicem8/job/:uuid', async (c) => {
    const body = await json(c);
    const t = tenantFor(c, body);
    const { tenant: _t, ...changes } = body;
    try {
      return c.json({ ok: true, ...(await updateServicem8Job(t, c.req.param('uuid'), changes)) });
    } catch (err) {
      return bad(c, messageOf(err), 404);
    }
  });
  app.get('/servicem8/utilisation', (c) => {
    const t = tenantFor(c);
    const days = Number(c.req.query('days') ?? 5);
    return c.json({
      now: nowFor(t).toISOString(),
      business_days: days,
      utilisation: bookedUtilisation(t, days),
    });
  });

  app.delete('/tenants/:id', (c) => c.json({ ok: true, existed: resetTenant(c.req.param('id')) }));

  return app;
}
