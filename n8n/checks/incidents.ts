// ops-error-handler: a reported failure becomes a classified incident and an alert, and a repeat inside the
// mute window does not alert again.
import { sql } from '../../tests/support/stack.js';
import { type Checks, call, check } from './harness.js';

export const incidentChecks: Checks = {
  async 'errors: a reported failure becomes an incident and an alert'(tenant) {
    const r = await call('ops-error-handler', {
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      workflow_id: 'campaign-outbox-drain',
      workflow_name: 'campaign-outbox-drain',
      execution_id: '999999',
      node: 'Send touch',
      message: 'Too Many Requests',
      http_code: '429',
      detail: { attempt: 3 },
    });
    check(
      'incident vendor_rate_limited for the tenant',
      r.out.class === 'vendor_rate_limited' && r.out.tenant_id === tenant && r.out.alerted === true,
      r.out,
    );
    const again = await call('ops-error-handler', {
      ...r.out,
      tenant_id: tenant,
      client_id: 'stringybark-plumbing',
      workflow_id: 'campaign-outbox-drain',
      workflow_name: 'campaign-outbox-drain',
      execution_id: '1000000',
      node: 'Send touch',
      message: 'Too Many Requests',
      http_code: '429',
      detail: {},
    });
    check('second alert within 10 minutes is muted', again.out.alerted === false, again.out);
    check(
      'incident.opened events',
      sql(
        `SELECT count(*) FROM events WHERE tenant_id = '${tenant}' AND type = 'incident.opened' AND workflow_id = 'campaign-outbox-drain'`,
      ) === '2',
    );
  },
};
