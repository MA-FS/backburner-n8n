// Classifies a failed execution into an incident class, so alerts and the console can say what kind of
// failure it was without anyone reading a stack trace.

export type IncidentClass =
  | 'vendor_rate_limited'
  | 'vendor_unavailable'
  | 'auth'
  | 'validation'
  | 'timeout'
  | 'unknown';

export type ErrorInfo = {
  message?: string | null;
  description?: string | null;
  httpCode?: string | number | null;
  name?: string | null;
};

/** Standard messages n8n's HTTP Request node raises, mapped to the status family they stand for. */
const N8N_HTTP_MESSAGES: [RegExp, number][] = [
  [/receiving too many requests from you/, 429],
  [/not able to process your request|service is unavailable|bad gateway/, 503],
  [/authorization failed|forbidden - perhaps check your credentials/, 401],
  [/bad request - please check your parameters/, 400],
  [/resource you are requesting could not be found/, 404],
];

export function classifyIncident(error: ErrorInfo): IncidentClass {
  const text = `${error.name ?? ''} ${error.message ?? ''} ${error.description ?? ''}`.toLowerCase();
  let code = Number(error.httpCode ?? NaN);
  if (!Number.isFinite(code)) code = N8N_HTTP_MESSAGES.find(([re]) => re.test(text))?.[1] ?? NaN;
  if (code === 429 || /rate.?limit|too many requests|\b429\b/.test(text)) return 'vendor_rate_limited';
  if (
    code === 401 ||
    code === 403 ||
    /unauthori[sz]ed|forbidden|invalid (api )?key|\b40[13]\b|authenticat/.test(text)
  ) {
    return 'auth';
  }
  if (/timed? ?out|etimedout|esockettimedout|deadline/.test(text) || code === 408 || code === 504)
    return 'timeout';
  if (
    (Number.isFinite(code) && code >= 500) ||
    /econnrefused|econnreset|enotfound|eai_again|socket hang up|service unavailable|bad gateway|\b5\d\d\b|unavailable/.test(
      text,
    )
  ) {
    return 'vendor_unavailable';
  }
  if (
    code === 400 ||
    code === 422 ||
    /invalid|validation|required|malformed|unexpected token|\b4(00|22)\b/.test(text)
  ) {
    return 'validation';
  }
  return 'unknown';
}

/** Short, human alert line, e.g. "sub-send-sms: vendor unavailable at 'Send via GHL' (exec 123)". */
export function incidentSummary(
  workflowName: string,
  incidentClass: IncidentClass,
  node: string | null,
  executionId: string | null,
): string {
  const where = node ? ` at '${node}'` : '';
  const exec = executionId ? ` (execution ${executionId})` : '';
  return `${workflowName}: ${incidentClass.replace(/_/g, ' ')}${where}${exec}`;
}

export type ErrorContext = {
  node: string | null;
  tenant_id: string | null;
  client_id: string | null;
  /** Workflow that raised the error; a caller that only propagated it reports a different id. */
  workflow_id: string | null;
};

/**
 * Error Trigger runs see the error, not the data, so workflows that fail on purpose (Stop and Error) put their
 * context in the message: "'Upsert GHL contact' failed: ... [tenant=local client=stringybark-plumbing
 * workflow=sub-crm-upsert-lead]". Every field after tenant is optional.
 */
export function parseErrorContext(message: string | null | undefined): ErrorContext {
  const text = String(message ?? '');
  const node = /^'([^']+)' failed:/.exec(text)?.[1] ?? null;
  const ctx = /\[tenant=([a-z0-9-]+)(?: client=([a-z0-9-]+))?(?: workflow=([a-z0-9-]+))?\]/.exec(text);
  return { node, tenant_id: ctx?.[1] ?? null, client_id: ctx?.[2] ?? null, workflow_id: ctx?.[3] ?? null };
}
