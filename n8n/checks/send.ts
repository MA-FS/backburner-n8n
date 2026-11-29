// sub-send-sms on both carriers: the first send to a new GHL contact, idempotency under a repeated and a
// concurrent key, the suppression, consent, timezone, window and segment gates, the Twilio adapter, the
// carrier's opt-out code, Retry-After, exhausted retries and a contact upsert that keeps failing. The order
// matters: later checks reuse the first one's business key and count its ledger and trace rows.
import { rows, sql } from '../../tests/support/stack.js';
import { ALWAYS, C, type Checks, call, check, sendInputs, stub, waitFor } from './harness.js';

export const sendChecks: Checks = {
  async 'send: GHL reply to a new GHL contact'(tenant) {
    stub.clear();
    const key = `check:ghl-first`;
    const r = await call(
      'sub-send-sms',
      sendInputs(tenant, { business_key: key, body: 'We’re free 9–11am 👍' }),
    );
    check(
      'status sent via GHL',
      r.out.status === 'sent' && r.out.provider === 'ghl' && /^ghl-msg-/.test(r.out.provider_sid ?? ''),
      r.out,
    );
    check(
      'body normalised to GSM-7',
      r.out.normalised_body === "We're free 9-11am" && r.out.encoding === 'GSM-7',
      r.out,
    );
    const reqs = stub.requests();
    const upsert = reqs.find((q) => q.path === '/ghl/contacts/upsert');
    const msg = reqs.find((q) => q.path === '/ghl/conversations/messages');
    check(
      'GHL contact upserted with Version 2021-07-28',
      upsert?.headers.version === '2021-07-28' && upsert.body.locationId === 'loc-stringybark-demo',
      upsert,
    );
    check(
      'GHL message: Version 2021-04-15, bearer token, tenant header, contactId',
      msg?.headers.version === '2021-04-15' &&
        /^Bearer /.test(msg.headers.authorization ?? '') &&
        msg.headers['x-backburner-tenant'] === tenant &&
        msg.body.type === 'SMS' &&
        msg.body.contactId === 'ghl-contact-1',
      msg,
    );
    const [row] = rows(
      `SELECT status, provider_sid, segments, encoding, business_key FROM messages WHERE tenant_id = '${tenant}' AND business_key = '${key}'`,
    );
    check(
      'message row sent with provider id',
      row?.status === 'sent' && row.provider_sid === r.out.provider_sid,
      row,
    );
    const [led] = rows(
      `SELECT kind, segments, cost_cents FROM ledger WHERE tenant_id = '${tenant}' AND kind = 'send'`,
    );
    check('ledger send row with segment cost', led?.segments === 1 && Number(led.cost_cents) === 5.5, led);
    check(
      'GHL contact id remembered',
      sql(
        `SELECT external_id FROM crm_mappings WHERE tenant_id = '${tenant}' AND local_id = '${C.vic}' AND system = 'ghl'`,
      ) === 'ghl-contact-1',
    );
    check(
      'sms.sent trace event',
      sql(`SELECT count(*) FROM events WHERE tenant_id = '${tenant}' AND type = 'sms.sent'`) === '1',
    );
  },

  async 'send: same business key is a duplicate'(tenant) {
    stub.clear();
    const r = await call('sub-send-sms', sendInputs(tenant, { business_key: 'check:ghl-first' }));
    check(
      'status duplicate with the original message id',
      r.out.status === 'duplicate' && Boolean(r.out.message_id),
      r.out,
    );
    check('no carrier call', stub.requests().length === 0);
  },

  async 'send: concurrent calls with one key send once'(tenant) {
    stub.clear();
    const key = 'check:race';
    const results = await Promise.all(
      [1, 2, 3].map(() => call('sub-send-sms', sendInputs(tenant, { business_key: key }))),
    );
    const statuses = results.map((r) => r.out.status).sort();
    // The others find the key taken: 'in_progress' while the first send is still in flight, 'duplicate' once
    // it has been accepted. Either way they do not send.
    check(
      'one sent, the rest duplicate or in progress',
      statuses.filter((x) => x === 'sent').length === 1 &&
        statuses.every((x) => ['sent', 'duplicate', 'in_progress'].includes(String(x))),
      statuses,
    );
    check(
      'one carrier call',
      stub.requests().filter((q) => q.path === '/ghl/conversations/messages').length === 1,
    );
  },

  async 'send: suppressed contact is blocked; emergency script still goes'(tenant) {
    stub.clear();
    const r = await call(
      'sub-send-sms',
      sendInputs(tenant, { contact_id: C.suppressed, to: '+61491570157', purpose: 'marketing' }),
    );
    check('blocked: suppressed', r.out.status === 'blocked' && r.out.reason === 'suppressed', r.out);
    check('no carrier call', stub.requests().length === 0);
    check(
      'ledger send_blocked',
      sql(
        `SELECT reason FROM ledger WHERE tenant_id = '${tenant}' AND kind = 'send_blocked' AND contact_id = '${C.suppressed}'`,
      ) === 'suppressed',
    );
    const e = await call(
      'sub-send-sms',
      sendInputs(tenant, {
        contact_id: C.suppressed,
        to: '+61491570157',
        purpose: 'emergency',
        body: 'Turn off the water at the main.',
      }),
    );
    check('emergency sent', e.out.status === 'sent', e.out);
  },

  async 'send: marketing needs consent, a known timezone and the window'(tenant) {
    const noConsent = await call(
      'sub-send-sms',
      sendInputs(tenant, {
        contact_id: C.qld,
        client_id: 'quandong-street-dental',
        to: '+61491570159',
        purpose: 'marketing',
      }),
    );
    check('blocked: no_consent', noConsent.out.reason === 'no_consent', noConsent.out);
    const noTz = await call(
      'sub-send-sms',
      sendInputs(tenant, { contact_id: C.noTz, to: '+61491570158', purpose: 'marketing' }),
    );
    check(
      'held: unknown_timezone',
      noTz.out.status === 'held' && noTz.out.reason === 'unknown_timezone',
      noTz.out,
    );
    // Close today's reactivation window for this client: only open on a day that is not today in Melbourne.
    const today = new Intl.DateTimeFormat('en-US', { timeZone: 'Australia/Melbourne', weekday: 'short' })
      .format(new Date())
      .toLowerCase();
    const other = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].find((d) => d !== today);
    sql(
      `UPDATE client_config SET hours = jsonb_set(hours, '{reactivation}', '{"days": ["${other}"], "start": "09:00", "end": "17:00"}') WHERE tenant_id = '${tenant}' AND client_id = 'stringybark-plumbing'`,
    );
    const held = await call('sub-send-sms', sendInputs(tenant, { purpose: 'marketing' }));
    check(
      'held: outside_window with retry_at',
      held.out.status === 'held' && held.out.reason === 'outside_window' && Boolean(held.out.retry_at),
      held.out,
    );
    sql(
      `UPDATE client_config SET hours = jsonb_set(hours, '{reactivation}', '${JSON.stringify(ALWAYS)}') WHERE tenant_id = '${tenant}' AND client_id = 'stringybark-plumbing'`,
    );
    const sent = await call('sub-send-sms', sendInputs(tenant, { purpose: 'marketing' }));
    check('marketing sent with inferred consent inside the window', sent.out.status === 'sent', sent.out);
  },

  async 'send: bodies over the segment cap are blocked'(tenant) {
    const r = await call('sub-send-sms', sendInputs(tenant, { body: 'x'.repeat(400) }));
    check(
      'blocked: too_many_segments',
      r.out.status === 'blocked' && r.out.reason === 'too_many_segments' && r.out.segments === 3,
      r.out,
    );
  },

  async 'send: Twilio adapter (form post, basic auth)'(tenant) {
    stub.clear();
    const r = await call(
      'sub-send-sms',
      sendInputs(tenant, { client_id: 'quandong-street-dental', contact_id: C.qld, to: '0491 570 159' }),
    );
    check(
      'sent via Twilio',
      r.out.status === 'sent' && r.out.provider === 'twilio' && /^SM/.test(r.out.provider_sid ?? ''),
      r.out,
    );
    const req = stub.requests().find((q) => q.path.endsWith('/Messages.json'));
    check(
      'form body To/From/Body, basic auth, account sid in path',
      req !== undefined &&
        Boolean(req.headers['content-type']?.includes('x-www-form-urlencoded')) &&
        req.body.To === '+61491570159' &&
        req.body.From === '+61491570110' &&
        /^Basic /.test(req.headers.authorization ?? '') &&
        req.path.includes('/Accounts/AC00000000000000000000000000000000/'),
      req,
    );
  },

  async 'send: Twilio 21610 suppresses the contact'(tenant) {
    stub.fault({
      path: 'Messages\\.json$',
      status: 400,
      times: 1,
      body: { code: 21610, message: 'Attempt to send to unsubscribed recipient', status: 400 },
    });
    const r = await call(
      'sub-send-sms',
      sendInputs(tenant, { client_id: 'quandong-street-dental', contact_id: C.stop, to: '+61491570737' }),
    );
    check(
      'blocked: carrier_error_21610',
      r.out.status === 'blocked' && r.out.reason === 'carrier_error_21610',
      r.out,
    );
    check(
      'suppression carrier_block recorded',
      sql(`SELECT reason FROM suppressions WHERE tenant_id = '${tenant}' AND contact_id = '${C.stop}'`) ===
        'carrier_block',
    );
    const again = await call(
      'sub-send-sms',
      sendInputs(tenant, { client_id: 'quandong-street-dental', contact_id: C.stop, to: '+61491570737' }),
    );
    check('next send blocked locally', again.out.reason === 'suppressed', again.out);
    stub.clearFaults();
  },

  async 'send: 429 with Retry-After is retried'(tenant) {
    stub.clear();
    stub.fault({
      path: '/conversations/messages$',
      status: 429,
      times: 1,
      headers: { 'retry-after': '1' },
      body: { statusCode: 429, message: 'Too Many Requests' },
    });
    const r = await call('sub-send-sms', sendInputs(tenant, {}));
    check('sent on attempt 2', r.out.status === 'sent', r.out);
    check(
      'two carrier calls',
      stub.requests().filter((q) => q.path === '/ghl/conversations/messages').length === 2,
    );
    check(
      'vendor.retry trace event',
      sql(`SELECT count(*) FROM events WHERE tenant_id = '${tenant}' AND type = 'vendor.retry'`) === '1',
    );
    stub.clearFaults();
  },

  async 'send: exhausted retries fail, open an incident, and release the key'(tenant) {
    stub.fault({ path: '/conversations/messages$', status: 503, times: 3 });
    const key = 'check:exhausted';
    const r = await call('sub-send-sms', sendInputs(tenant, { business_key: key }));
    check(
      'failed after 3 attempts',
      r.out.status === 'failed' && r.out.reason === 'carrier_http_503_retries_exhausted',
      r.out,
    );
    const [inc] = rows(
      `SELECT class, workflow_id, client_id FROM incidents WHERE tenant_id = '${tenant}' ORDER BY incident_id DESC LIMIT 1`,
    );
    check(
      'incident vendor_unavailable for this tenant',
      inc?.class === 'vendor_unavailable' &&
        inc.workflow_id === 'sub-send-sms' &&
        inc.client_id === 'stringybark-plumbing',
      inc,
    );
    stub.clearFaults();
    const retry = await call('sub-send-sms', sendInputs(tenant, { business_key: key }));
    check('same key sends once the carrier recovers', retry.out.status === 'sent', retry.out);
  },

  async 'send: a GHL contact upsert that keeps failing stops with the tenant'(tenant) {
    stub.fault({ path: '/contacts/upsert$', status: 503, times: 3 });
    const r = await call(
      'sub-send-sms',
      sendInputs(tenant, { contact_id: '', to: '+61491570006', business_key: 'check:no-contact' }),
    );
    check(
      'call fails before anything is claimed',
      r.status >= 500 || /error/i.test(JSON.stringify(r.out)),
      r,
    );
    check(
      'no message row claimed',
      sql(
        `SELECT count(*) FROM messages WHERE tenant_id = '${tenant}' AND business_key = 'check:no-contact'`,
      ) === '0',
    );
    const [inc] = await waitFor(
      () =>
        rows(
          `SELECT tenant_id, node, class FROM incidents WHERE tenant_id = '${tenant}' AND workflow_id = 'sub-send-sms' AND node = 'Upsert GHL contact'`,
        ),
      (found) => found.length > 0,
    );
    check(
      'incident attributed to the tenant',
      inc?.tenant_id === tenant && inc.class === 'vendor_unavailable',
      inc,
    );
    stub.clearFaults();
  },
};
