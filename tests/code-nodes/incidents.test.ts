import { describe, expect, it } from 'vitest';
import { classifyIncident, incidentSummary, parseErrorContext } from '../../src/code-nodes/incidents.js';

describe('classifyIncident', () => {
  it.each([
    [{ httpCode: 429, message: 'Too Many Requests' }, 'vendor_rate_limited'],
    [{ message: 'The service was not able to process your request', httpCode: '503' }, 'vendor_unavailable'],
    [{ message: 'connect ECONNREFUSED 10.0.0.1:3000' }, 'vendor_unavailable'],
    [{ message: 'Authorization failed - please check your credentials', httpCode: 401 }, 'auth'],
    [{ message: 'timeout of 30000ms exceeded' }, 'timeout'],
    [{ message: 'Bad request - please check your parameters', httpCode: 400 }, 'validation'],
    [{ message: 'Something odd' }, 'unknown'],
    [{ message: 'The service was not able to process your request' }, 'vendor_unavailable'],
    [{ message: 'The service is receiving too many requests from you' }, 'vendor_rate_limited'],
    [
      { message: "'Upsert GHL contact' failed: Internal Server Error (HTTP 500) [tenant=local]" },
      'vendor_unavailable',
    ],
  ] as const)('%o -> %s', (error, expected) => expect(classifyIncident(error)).toBe(expected));

  it('writes a one-line alert summary', () => {
    expect(incidentSummary('sub-send-sms', 'vendor_unavailable', 'Send via GHL', '42')).toBe(
      "sub-send-sms: vendor unavailable at 'Send via GHL' (execution 42)",
    );
  });
});

describe('parseErrorContext', () => {
  it('reads the failing node, tenant, client and origin workflow from a contextual error message', () => {
    const message =
      "'Upsert GHL contact' failed: HTTP 500 [tenant=visitor-1 client=stringybark-plumbing workflow=sub-crm-upsert-lead]";
    expect(parseErrorContext(message)).toEqual({
      node: 'Upsert GHL contact',
      tenant_id: 'visitor-1',
      client_id: 'stringybark-plumbing',
      workflow_id: 'sub-crm-upsert-lead',
    });
    expect(parseErrorContext('x [tenant=local]')).toMatchObject({
      tenant_id: 'local',
      client_id: null,
      workflow_id: null,
    });
    expect(parseErrorContext('plain error')).toEqual({
      node: null,
      tenant_id: null,
      client_id: null,
      workflow_id: null,
    });
  });
});
