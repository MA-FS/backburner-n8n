// GoHighLevel opportunities: the job pipeline, one open opportunity per contact, moved through its stages.
import { ids, type TenantState, table } from '../core.js';
import type { MockCtx, RouteDef } from '../mount.js';
import {
  badAssignee,
  badLocation,
  doc,
  GHL_BASE,
  GHL_BASELINE,
  locationOf,
  type Rec,
  requireFields,
  unprocessable,
} from './account.js';

const STATUSES = ['open', 'won', 'lost', 'abandoned'];
const badStatus = (x: MockCtx, status: unknown) =>
  STATUSES.includes(String(status))
    ? undefined
    : unprocessable(x, ['status must be one of the following values: open, won, lost, abandoned, all']);

function opportunityView(t: TenantState, o: Rec): Rec {
  const contact = table(t, 'ghl', 'contact').get(String(o.contactId));
  return {
    ...o,
    contact: contact
      ? { id: contact.id, name: contact.name, email: contact.email, phone: contact.phone, tags: contact.tags }
      : undefined,
  };
}

export const opportunityRoutes: RouteDef[] = [
  {
    method: 'GET',
    path: '/opportunities/pipelines',
    summary: 'List pipelines and their stage ids',
    doc: doc('opportunities', 'get-pipelines'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const bad = badLocation(x, locationOf(x));
      if (bad) return bad;
      if (!locationOf(x)) return unprocessable(x, ['locationId should not be empty']);
      const p = GHL_BASELINE.pipeline;
      return x.c.json({
        pipelines: [{ ...p, locationId: GHL_BASELINE.location.id, showInFunnel: true, showInPieChart: true }],
      });
    },
  },
  {
    method: 'POST',
    path: '/opportunities/',
    summary: 'Create an opportunity',
    doc: doc('opportunities', 'create-opportunity'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const bad =
        requireFields(x, ['pipelineId', 'locationId', 'name', 'status', 'contactId']) ??
        badLocation(x, locationOf(x)) ??
        badAssignee(x, x.body.assignedTo);
      if (bad) return bad;
      const b = x.body;
      if (b.pipelineId !== GHL_BASELINE.pipeline.id) return x.error(400, 'Pipeline not found');
      const stageId = b.pipelineStageId ?? GHL_BASELINE.pipeline.stages[0]?.id;
      if (!GHL_BASELINE.pipeline.stages.some((s) => s.id === stageId))
        return x.error(400, 'Pipeline stage not found');
      if (!table(x.tenant, 'ghl', 'contact').has(String(b.contactId)))
        return x.error(400, 'Contact not found');
      const badState = badStatus(x, b.status);
      if (badState) return badState;
      const opps = table(x.tenant, 'ghl', 'opportunity');
      // Locations default to one opportunity per contact per pipeline; callers search, then update.
      const dup = [...opps.values()].find(
        (o) => o.contactId === b.contactId && o.pipelineId === b.pipelineId && o.status === 'open',
      );
      if (dup)
        return x.error(400, 'Can not create duplicate opportunity for the contact.', { existingId: dup.id });
      const now = x.now.toISOString();
      const o: Rec = {
        id: ids.ghl(),
        name: b.name,
        monetaryValue: typeof b.monetaryValue === 'number' ? b.monetaryValue : 0,
        pipelineId: b.pipelineId,
        pipelineStageId: stageId,
        assignedTo: b.assignedTo ?? null,
        status: b.status,
        source: b.source ?? 'api',
        lastStatusChangeAt: now,
        lastStageChangeAt: now,
        createdAt: now,
        updatedAt: now,
        contactId: b.contactId,
        locationId: b.locationId,
        customFields: Array.isArray(b.customFields) ? b.customFields : [],
      };
      opps.set(String(o.id), o);
      return x.c.json({ opportunity: opportunityView(x.tenant, o) }, 201);
    },
  },
  {
    method: 'GET',
    path: '/opportunities/search',
    summary: 'Search opportunities (page/limit paging, meta.total)',
    doc: doc('opportunities', 'search-opportunity'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const q = x.query;
      const loc = q.get('location_id') ?? '';
      if (!loc) return unprocessable(x, ['location_id should not be empty']);
      const bad = badLocation(x, loc);
      if (bad) return bad;
      const filters: Array<[string, string | null]> = [
        ['contactId', q.get('contact_id')],
        ['pipelineId', q.get('pipeline_id')],
        ['pipelineStageId', q.get('pipeline_stage_id')],
        ['assignedTo', q.get('assigned_to')],
        ['id', q.get('id')],
      ];
      const status = q.get('status');
      const text = q.get('q')?.toLowerCase();
      let rows = [...table(x.tenant, 'ghl', 'opportunity').values()].filter(
        (o) =>
          filters.every(([k, v]) => !v || o[k] === v) &&
          (!status || status === 'all' || o.status === status) &&
          (!text || String(o.name).toLowerCase().includes(text)),
      );
      rows = rows.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
      const limit = Math.min(Math.max(Number(q.get('limit') ?? 20) || 20, 1), 100);
      const page = Math.max(Number(q.get('page') ?? 1) || 1, 1);
      const slice = rows.slice((page - 1) * limit, page * limit);
      const hasNext = page * limit < rows.length;
      const last = slice.at(-1);
      return x.c.json({
        opportunities: slice.map((o) => opportunityView(x.tenant, o)),
        meta: {
          total: rows.length,
          currentPage: page,
          nextPage: hasNext ? page + 1 : null,
          prevPage: page > 1 ? page - 1 : null,
          startAfterId: hasNext ? last?.id : null,
          startAfter: hasNext && last ? new Date(String(last.createdAt)).getTime() : null,
          nextPageUrl: hasNext
            ? `${GHL_BASE}/opportunities/search?location_id=${loc}&page=${page + 1}&limit=${limit}`
            : null,
        },
        aggregations: {},
      });
    },
  },
  {
    method: 'GET',
    path: '/opportunities/{id}',
    summary: 'Get an opportunity',
    doc: doc('opportunities', 'get-opportunity'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const o = table(x.tenant, 'ghl', 'opportunity').get(String(x.params.id));
      return o
        ? x.c.json({ opportunity: opportunityView(x.tenant, o) })
        : x.error(404, 'Opportunity not found');
    },
  },
  {
    method: 'PUT',
    path: '/opportunities/{id}',
    summary: 'Update an opportunity (stage, value, owner)',
    doc: doc('opportunities', 'update-opportunity'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const o = table(x.tenant, 'ghl', 'opportunity').get(String(x.params.id));
      if (!o) return x.error(404, 'Opportunity not found');
      const b = x.body;
      const badOwner = badAssignee(x, b.assignedTo);
      if (badOwner) return badOwner;
      if (
        b.pipelineStageId !== undefined &&
        !GHL_BASELINE.pipeline.stages.some((s) => s.id === b.pipelineStageId)
      ) {
        return x.error(400, 'Pipeline stage not found');
      }
      const badState = b.status === undefined ? undefined : badStatus(x, b.status);
      if (badState) return badState;
      const now = x.now.toISOString();
      if (b.pipelineStageId !== undefined && b.pipelineStageId !== o.pipelineStageId)
        o.lastStageChangeAt = now;
      if (b.status !== undefined && b.status !== o.status) o.lastStatusChangeAt = now;
      for (const f of [
        'name',
        'pipelineId',
        'pipelineStageId',
        'status',
        'monetaryValue',
        'assignedTo',
        'customFields',
      ]) {
        if (b[f] !== undefined) o[f] = b[f];
      }
      o.updatedAt = now;
      return x.c.json({ opportunity: opportunityView(x.tenant, o) });
    },
  },
  {
    method: 'PUT',
    path: '/opportunities/{id}/status',
    summary: 'Set opportunity status (open, won, lost, abandoned)',
    doc: doc('opportunities', 'update-opportunity-status'),
    limits: ['burst', 'daily'],
    handler: (x) => {
      const o = table(x.tenant, 'ghl', 'opportunity').get(String(x.params.id));
      if (!o) return x.error(404, 'Opportunity not found');
      const badState = badStatus(x, x.body.status);
      if (badState) return badState;
      if (x.body.status !== o.status) o.lastStatusChangeAt = x.now.toISOString();
      o.status = x.body.status;
      if (x.body.lostReasonId !== undefined) o.lostReasonId = x.body.lostReasonId;
      o.updatedAt = x.now.toISOString();
      return x.c.json({ succeded: true });
    },
  },
];
