// Retell AI mock (https://api.retellai.com), mounted at /vendors/retell. The workflows receive Retell's
// `call_analyzed` webhook (https://docs.retellai.com/features/webhook-overview); the mock serves the
// get-call endpoint so a workflow can re-fetch the call by id, and records every call it delivers.

import { table } from './core.js';
import { onDeliver, type renderJson } from './deliver.js';
import type { RouteDef, VendorDef } from './mount.js';
import { DEMO_SECRETS } from './signing.js';

export const RETELL_API_KEY = DEMO_SECRETS.retell_api_key;

onDeliver('retell', (t, _input, body) => {
  const call = body.call as Record<string, unknown> | undefined;
  if (call && typeof call.call_id === 'string') table(t, 'retell', 'call').set(call.call_id, call);
});

/** Store a call as Retell would hold it (fixture runner and tests). */
export function putCall(t: Parameters<typeof renderJson>[1], call: Record<string, unknown>) {
  table(t, 'retell', 'call').set(String(call.call_id), call);
}

const routes: RouteDef[] = [
  {
    method: 'GET',
    path: '/v2/get-call/{call_id}',
    summary: 'Retrieve a call (transcript, call_analysis, timestamps)',
    doc: 'https://docs.retellai.com/api-references/get-call',
    handler: (x) => {
      const call = table(x.tenant, 'retell', 'call').get(String(x.params.call_id));
      return call ? x.c.json(call) : x.error(404, 'Call not found');
    },
  },
];

export const retell: VendorDef = {
  id: 'retell',
  title: 'Retell AI',
  baseUrl: 'https://api.retellai.com',
  docs: 'https://docs.retellai.com/api-references/get-call',
  errorBody: (status, message) => ({
    status: 'error',
    message: status === 401 ? 'API key is missing or invalid.' : message,
  }),
  auth: (x) => {
    const token = /^Bearer\s+(.+)$/i.exec(x.c.req.header('authorization') ?? '')?.[1]?.trim();
    if (token === RETELL_API_KEY) return { token };
    return x.c.json({ status: 'error', message: 'API key is missing or invalid.' }, 401);
  },
  rateLimits: [],
  routes,
};
