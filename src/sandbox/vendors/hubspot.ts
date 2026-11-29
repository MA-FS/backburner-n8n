// HubSpot CRM v3 mock (https://api.hubapi.com), mounted at /vendors/hubspot.
// Shapes follow developers.hubspot.com (CRM objects, associations, search, usage limits, error handling),
// checked 2026-11-28: string property values, HUBSPOT_DEFINED association type ids, search with
// filterGroups and paging.next.after, private-app limits (100 per 10 s, search 5 per second).
import { ids, nextNumber, onTenantInit, type TenantState, table } from './core.js';
import type { MockCtx, RouteDef, VendorDef } from './mount.js';

const DOCS = 'https://developers.hubspot.com/docs/api/crm/';
export const HUBSPOT_TOKEN = process.env.HUBSPOT_TOKEN ?? 'pat-local-demo-token';
export const HUBSPOT_OAUTH_CLIENT = {
  client_id: process.env.HUBSPOT_CLIENT_ID ?? 'hubspot-local-client-id',
  client_secret: process.env.HUBSPOT_CLIENT_SECRET ?? 'hubspot-local-client-secret',
};

type Rec = Record<string, unknown>;
type ObjectType = 'contacts' | 'deals' | 'tasks' | 'notes';
const OBJECT_TYPES: ObjectType[] = ['contacts', 'deals', 'tasks', 'notes'];
const SINGULAR: Record<ObjectType, string> = {
  contacts: 'contact',
  deals: 'deal',
  tasks: 'task',
  notes: 'note',
};

/** Properties defined in the demo portal (default ones plus Backburner's custom properties). */
export const HUBSPOT_PROPERTIES: Record<ObjectType, string[]> = {
  contacts: [
    'email',
    'firstname',
    'lastname',
    'phone',
    'mobilephone',
    'address',
    'city',
    'state',
    'zip',
    'country',
    'lifecyclestage',
    'hs_lead_status',
    'hubspot_owner_id',
    'phone_e164',
    'backburner_contact_id',
    'backburner_source',
  ],
  deals: [
    'dealname',
    'pipeline',
    'dealstage',
    'amount',
    'closedate',
    'hubspot_owner_id',
    'description',
    'dealtype',
    'backburner_local_id',
  ],
  tasks: [
    'hs_timestamp',
    'hs_task_subject',
    'hs_task_body',
    'hs_task_status',
    'hs_task_priority',
    'hs_task_type',
    'hs_task_reminders',
    'hubspot_owner_id',
  ],
  notes: ['hs_timestamp', 'hs_note_body', 'hubspot_owner_id', 'hs_attachment_ids'],
};
/** Unique-value properties usable as `idProperty` for batch upsert. */
const UNIQUE: Record<string, string[]> = {
  contacts: ['email', 'phone_e164', 'backburner_contact_id'],
  deals: ['backburner_local_id'],
};

/** HUBSPOT_DEFINED association type ids (https://developers.hubspot.com/docs/api/crm/associations). */
export const ASSOCIATION_TYPES: Record<string, number> = {
  'contacts->deals': 4,
  'deals->contacts': 3,
  'tasks->contacts': 204,
  'contacts->tasks': 203,
  'notes->contacts': 202,
  'contacts->notes': 201,
  'tasks->deals': 216,
  'deals->tasks': 215,
  'notes->deals': 214,
  'deals->notes': 213,
};

export const HUBSPOT_BASELINE = {
  portalId: 50000001,
  owners: [
    { id: '71000001', email: 'frontdesk@quandong.example', firstName: 'Front', lastName: 'Desk' },
    {
      id: '71000002',
      email: 'practice.manager@quandong.example',
      firstName: 'Practice',
      lastName: 'Manager',
    },
  ],
  pipeline: {
    id: 'default',
    label: 'Sales Pipeline',
    stages: [
      {
        id: 'appointmentscheduled',
        label: 'Appointment Scheduled',
        displayOrder: 0,
        metadata: { probability: '0.2', isClosed: 'false' },
      },
      {
        id: 'qualifiedtobuy',
        label: 'Qualified To Buy',
        displayOrder: 1,
        metadata: { probability: '0.4', isClosed: 'false' },
      },
      {
        id: 'presentationscheduled',
        label: 'Presentation Scheduled',
        displayOrder: 2,
        metadata: { probability: '0.6', isClosed: 'false' },
      },
      {
        id: 'decisionmakerboughtin',
        label: 'Decision Maker Bought-In',
        displayOrder: 3,
        metadata: { probability: '0.8', isClosed: 'false' },
      },
      {
        id: 'contractsent',
        label: 'Contract Sent',
        displayOrder: 4,
        metadata: { probability: '0.9', isClosed: 'false' },
      },
      {
        id: 'closedwon',
        label: 'Closed Won',
        displayOrder: 5,
        metadata: { probability: '1.0', isClosed: 'true' },
      },
      {
        id: 'closedlost',
        label: 'Closed Lost',
        displayOrder: 6,
        metadata: { probability: '0.0', isClosed: 'true' },
      },
    ],
  },
};

onTenantInit((t) => {
  const owners = table(t, 'hubspot', 'owner');
  for (const o of HUBSPOT_BASELINE.owners) owners.set(o.id, { ...o, type: 'PERSON', archived: false });
});

const store = (t: TenantState, type: ObjectType) => table(t, 'hubspot', SINGULAR[type]);
const correlationId = () => ids.uuid();

function err(x: MockCtx, status: number, category: string, message: string, extra: Rec = {}) {
  return x.c.json(
    { status: 'error', message, correlationId: correlationId(), category, ...extra },
    status as 400,
  );
}

function validate(type: ObjectType, props: Rec): string | undefined {
  const allowed = HUBSPOT_PROPERTIES[type];
  const unknown = Object.keys(props).filter((k) => !allowed.includes(k));
  if (unknown.length) {
    return `Property values were not valid: ${JSON.stringify(unknown.map((name) => ({ isValid: false, message: `Property "${name}" does not exist`, error: 'PROPERTY_DOESNT_EXIST', name })))}`;
  }
  if (type === 'deals' && props.dealstage !== undefined) {
    if (!HUBSPOT_BASELINE.pipeline.stages.some((s) => s.id === props.dealstage)) {
      return `Property values were not valid: [{"isValid":false,"message":"${props.dealstage} was not one of the allowed options","error":"INVALID_OPTION","name":"dealstage"}]`;
    }
  }
  if (type === 'deals' && props.pipeline !== undefined && props.pipeline !== HUBSPOT_BASELINE.pipeline.id) {
    return `Property values were not valid: [{"isValid":false,"message":"${props.pipeline} is not a valid pipeline","error":"INVALID_OPTION","name":"pipeline"}]`;
  }
  if (
    props.hubspot_owner_id !== undefined &&
    props.hubspot_owner_id !== '' &&
    !HUBSPOT_BASELINE.owners.some((o) => o.id === String(props.hubspot_owner_id))
  ) {
    return `Property values were not valid: [{"isValid":false,"message":"${props.hubspot_owner_id} is not a valid owner id","error":"INVALID_OWNER_ID","name":"hubspot_owner_id"}]`;
  }
  if (
    type === 'tasks' &&
    props.hs_task_status !== undefined &&
    !['NOT_STARTED', 'COMPLETED', 'IN_PROGRESS', 'WAITING', 'DEFERRED'].includes(String(props.hs_task_status))
  ) {
    return `Property values were not valid: [{"isValid":false,"message":"${props.hs_task_status} was not one of the allowed options","error":"INVALID_OPTION","name":"hs_task_status"}]`;
  }
  return undefined;
}

const stringify = (props: Rec): Record<string, string> =>
  Object.fromEntries(
    Object.entries(props).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)]),
  );

function timestampProp(v: unknown): string {
  if (typeof v === 'number' || /^\d+$/.test(String(v))) return new Date(Number(v)).toISOString();
  return new Date(String(v)).toISOString();
}

function view(rec: Rec, wanted?: string[] | null, withAssociations?: string[] | null): Rec {
  const props = rec.properties as Record<string, string>;
  const base = ['hs_object_id', 'createdate', 'lastmodifieddate'];
  const properties = wanted?.length
    ? Object.fromEntries([...new Set([...base, ...wanted])].map((k) => [k, props[k] ?? null]))
    : props;
  const out: Rec = {
    id: rec.id,
    properties,
    createdAt: rec.createdAt,
    updatedAt: rec.updatedAt,
    archived: false,
  };
  if (withAssociations?.length) {
    const assoc = rec.associations as Array<{ toObjectType: string; toId: string; typeId: number }>;
    out.associations = Object.fromEntries(
      withAssociations.map((type) => [
        type,
        {
          results: assoc
            .filter((a) => a.toObjectType === type)
            .map((a) => ({
              id: a.toId,
              type: `${SINGULAR[rec.type as ObjectType]}_to_${SINGULAR[type as ObjectType] ?? type}`,
            })),
        },
      ]),
    );
  }
  return out;
}

function create(x: MockCtx, type: ObjectType, properties: Rec, associations: unknown): Rec | Response {
  const bad = validate(type, properties);
  if (bad) return err(x, 400, 'VALIDATION_ERROR', bad);
  if ((type === 'tasks' || type === 'notes') && !properties.hs_timestamp) {
    return err(
      x,
      400,
      'VALIDATION_ERROR',
      'Property values were not valid: [{"isValid":false,"message":"hs_timestamp is required","error":"REQUIRED_FIELD","name":"hs_timestamp"}]',
    );
  }
  if (type === 'deals' && (!properties.dealname || !properties.dealstage)) {
    return err(
      x,
      400,
      'VALIDATION_ERROR',
      'Property values were not valid: dealname and dealstage are required',
    );
  }
  for (const u of UNIQUE[type] ?? []) {
    const value = properties[u];
    if (!value) continue;
    const clash = [...store(x.tenant, type).values()].find(
      (r) => (r.properties as Record<string, string>)[u] === String(value),
    );
    if (clash) {
      const message =
        u === 'email'
          ? `Contact already exists. Existing ID: ${clash.id}`
          : `A ${SINGULAR[type]} with ${u}=${value} already exists. Existing ID: ${clash.id}`;
      return err(x, 409, 'CONFLICT', message);
    }
  }
  const links: Array<{ toObjectType: string; toId: string; typeId: number }> = [];
  for (const a of Array.isArray(associations) ? (associations as Rec[]) : []) {
    const toId = String((a.to as Rec | undefined)?.id ?? '');
    const types = Array.isArray(a.types) ? (a.types as Rec[]) : [];
    for (const ty of types) {
      const typeId = Number(ty.associationTypeId);
      const pair = Object.entries(ASSOCIATION_TYPES).find(
        ([k, v]) => v === typeId && k.startsWith(`${type}->`),
      );
      if (!pair || ty.associationCategory !== 'HUBSPOT_DEFINED') {
        return err(
          x,
          400,
          'VALIDATION_ERROR',
          `Invalid association type ${ty.associationCategory}/${typeId} from ${SINGULAR[type]}`,
        );
      }
      const toType = pair[0].split('->')[1] as ObjectType;
      if (!store(x.tenant, toType).has(toId))
        return err(x, 400, 'VALIDATION_ERROR', `${SINGULAR[toType]} ${toId} does not exist`);
      links.push({ toObjectType: toType, toId, typeId });
    }
  }
  const id = String(
    nextNumber(
      x.tenant,
      `hubspot:${type}`,
      type === 'contacts' ? 101 : type === 'deals' ? 9001 : type === 'tasks' ? 30001 : 40001,
    ),
  );
  const now = x.now.toISOString();
  const props: Record<string, string> = {
    ...stringify(properties),
    hs_object_id: id,
    createdate: now,
    lastmodifieddate: now,
  };
  if (type === 'deals') props.pipeline ||= HUBSPOT_BASELINE.pipeline.id;
  if (type === 'tasks') props.hs_task_status ||= 'NOT_STARTED';
  if (props.hs_timestamp) props.hs_timestamp = timestampProp(props.hs_timestamp);
  const rec: Rec = { id, type, properties: props, createdAt: now, updatedAt: now, associations: links };
  store(x.tenant, type).set(id, rec);
  // Associations are two-way.
  for (const l of links) {
    const other = store(x.tenant, l.toObjectType as ObjectType).get(l.toId);
    const back = ASSOCIATION_TYPES[`${l.toObjectType}->${type}`];
    if (other && back) (other.associations as Rec[]).push({ toObjectType: type, toId: id, typeId: back });
  }
  return rec;
}

function update(x: MockCtx, type: ObjectType, rec: Rec, properties: Rec): Rec | Response {
  const bad = validate(type, properties);
  if (bad) return err(x, 400, 'VALIDATION_ERROR', bad);
  const props = rec.properties as Record<string, string>;
  for (const [k, v] of Object.entries(stringify(properties)))
    props[k] = k === 'hs_timestamp' && v ? timestampProp(v) : v;
  rec.updatedAt = x.now.toISOString();
  props.lastmodifieddate = rec.updatedAt as string;
  return rec;
}

const typeOf = (x: MockCtx): ObjectType | undefined => {
  const t = String(x.params.objectType);
  return OBJECT_TYPES.includes(t as ObjectType) ? (t as ObjectType) : undefined;
};
const unknownType = (x: MockCtx) =>
  err(x, 400, 'OBJECT_NOT_FOUND', `Unable to infer object type from: ${x.params.objectType}`);

type Filter = {
  propertyName: string;
  operator: string;
  value?: unknown;
  values?: unknown[];
  highValue?: unknown;
};

function testFilter(rec: Rec, f: Filter): boolean {
  if (f.propertyName.startsWith('associations.')) {
    const toType = `${f.propertyName.slice('associations.'.length)}s`;
    const assoc = rec.associations as Array<{ toObjectType: string; toId: string }>;
    const ids = assoc.filter((a) => a.toObjectType === toType).map((a) => a.toId);
    return f.operator === 'EQ'
      ? ids.includes(String(f.value))
      : f.operator === 'IN'
        ? (f.values ?? []).some((v) => ids.includes(String(v)))
        : false;
  }
  const props = rec.properties as Record<string, string>;
  const got = props[f.propertyName];
  const has = got !== undefined && got !== '';
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : Date.parse(String(v)));
  switch (f.operator) {
    case 'EQ':
      return has && got.toLowerCase() === String(f.value).toLowerCase();
    case 'NEQ':
      return !has || got.toLowerCase() !== String(f.value).toLowerCase();
    case 'LT':
      return has && num(got) < num(f.value);
    case 'LTE':
      return has && num(got) <= num(f.value);
    case 'GT':
      return has && num(got) > num(f.value);
    case 'GTE':
      return has && num(got) >= num(f.value);
    case 'BETWEEN':
      return has && num(got) >= num(f.value) && num(got) <= num(f.highValue);
    case 'IN':
      return has && (f.values ?? []).map((v) => String(v).toLowerCase()).includes(got.toLowerCase());
    case 'NOT_IN':
      return !has || !(f.values ?? []).map((v) => String(v).toLowerCase()).includes(got.toLowerCase());
    case 'HAS_PROPERTY':
      return has;
    case 'NOT_HAS_PROPERTY':
      return !has;
    case 'CONTAINS_TOKEN':
      return (
        has &&
        new RegExp(
          `^${String(f.value)
            .replace(/[.+?^$()|[\]\\{}]/g, '\\$&')
            .replace(/\*/g, '.*')}$`,
          'i',
        ).test(got)
      );
    default:
      return false;
  }
}

const OPERATORS = [
  'EQ',
  'NEQ',
  'LT',
  'LTE',
  'GT',
  'GTE',
  'BETWEEN',
  'IN',
  'NOT_IN',
  'HAS_PROPERTY',
  'NOT_HAS_PROPERTY',
  'CONTAINS_TOKEN',
  'NOT_CONTAINS_TOKEN',
];

const routes: RouteDef[] = [
  {
    method: 'POST',
    path: '/oauth/v1/token',
    summary: 'OAuth token refresh (form-encoded; access tokens last 30 minutes)',
    doc: 'https://developers.hubspot.com/docs/api/oauth/tokens',
    public: true,
    handler: (x) => {
      const b = x.body;
      if (
        b.client_id !== HUBSPOT_OAUTH_CLIENT.client_id ||
        b.client_secret !== HUBSPOT_OAUTH_CLIENT.client_secret
      ) {
        return x.c.json(
          {
            status: 'BAD_CLIENT_ID',
            message: 'missing or unknown client id',
            error: 'invalid_client',
            error_description: 'missing or unknown client id',
          },
          400,
        );
      }
      x.tenant.meta['hubspot:refresh'] ??= new Set(['hubspot-local-refresh-token']);
      const known = x.tenant.meta['hubspot:refresh'];
      if (b.grant_type === 'refresh_token' && !known.has(String(b.refresh_token))) {
        return x.c.json(
          {
            status: 'BAD_REFRESH_TOKEN',
            message: 'missing or invalid refresh token',
            error: 'invalid_grant',
            error_description: 'refresh token is invalid, expired or revoked',
          },
          400,
        );
      }
      if (b.grant_type !== 'refresh_token' && b.grant_type !== 'authorization_code') {
        return x.c.json(
          { status: 'BAD_GRANT_TYPE', message: 'unsupported grant_type', error: 'unsupported_grant_type' },
          400,
        );
      }
      const refresh = b.grant_type === 'refresh_token' ? String(b.refresh_token) : `hubspot-rt-${ids.uuid()}`;
      known.add(refresh);
      const access = `hubspot-at-${ids.uuid()}`;
      x.tenant.meta['hubspot:access'] ??= new Map();
      x.tenant.meta['hubspot:access'].set(access, Date.now() + 1_800_000);
      return x.c.json({
        token_type: 'bearer',
        refresh_token: refresh,
        access_token: access,
        expires_in: 1800,
      });
    },
  },
  {
    method: 'POST',
    path: '/crm/v3/objects/contacts/batch/upsert',
    summary: 'Batch upsert contacts by a unique idProperty (e.g. phone_e164), max 100 inputs',
    doc: `${DOCS}contacts`,
    limits: ['ten_secondly', 'daily'],
    handler: (x) => {
      const inputs = x.body.inputs;
      if (!Array.isArray(inputs) || inputs.length === 0)
        return err(x, 400, 'VALIDATION_ERROR', 'inputs must contain at least 1 item');
      if (inputs.length > 100) return err(x, 400, 'VALIDATION_ERROR', 'inputs may contain at most 100 items');
      const startedAt = x.now.toISOString();
      const results: Rec[] = [];
      for (const input of inputs as Rec[]) {
        const idProperty = String(input.idProperty ?? '');
        const idValue = String(input.id ?? '');
        if (!(UNIQUE.contacts ?? []).includes(idProperty)) {
          return err(
            x,
            400,
            'VALIDATION_ERROR',
            `${idProperty || 'idProperty'} is not a unique identifier property for contacts`,
          );
        }
        const props = { ...((input.properties as Rec) ?? {}) };
        const existing = [...store(x.tenant, 'contacts').values()].find(
          (r) => (r.properties as Record<string, string>)[idProperty] === idValue,
        );
        if (existing) {
          const res = update(x, 'contacts', existing, props);
          if (res instanceof Response) return res;
          results.push({ ...view(res), new: false });
        } else {
          const res = create(x, 'contacts', { ...props, [idProperty]: idValue }, []);
          if (res instanceof Response) return res;
          results.push({ ...view(res), new: true });
        }
      }
      return x.c.json({ status: 'COMPLETE', results, startedAt, completedAt: new Date().toISOString() });
    },
  },
  {
    method: 'POST',
    path: '/crm/v3/objects/{objectType}/search',
    summary: 'Search records (filterGroups, sorts, limit/after paging; 5 requests per second)',
    doc: `${DOCS}search`,
    limits: ['search'],
    handler: (x) => {
      const type = typeOf(x);
      if (!type) return unknownType(x);
      const b = x.body;
      const groups = Array.isArray(b.filterGroups) ? (b.filterGroups as Rec[]) : [];
      if (groups.length > 5) return err(x, 400, 'VALIDATION_ERROR', 'A maximum of 5 filterGroups is allowed');
      const filters = groups.map((g) => (Array.isArray(g.filters) ? (g.filters as Filter[]) : []));
      if (filters.some((f) => f.length > 6) || filters.flat().length > 18) {
        return err(
          x,
          400,
          'VALIDATION_ERROR',
          'A maximum of 6 filters per group and 18 filters in total is allowed',
        );
      }
      const bad = filters.flat().find((f) => !OPERATORS.includes(f.operator));
      if (bad) return err(x, 400, 'VALIDATION_ERROR', `Unknown operator ${bad.operator}`);
      let rows = [...store(x.tenant, type).values()].filter(
        (r) => groups.length === 0 || filters.some((fs) => fs.every((f) => testFilter(r, f))),
      );
      const query = typeof b.query === 'string' ? b.query.toLowerCase() : '';
      if (query)
        rows = rows.filter((r) =>
          Object.values(r.properties as Record<string, string>).some((v) => v.toLowerCase().includes(query)),
        );
      const sort = Array.isArray(b.sorts) ? (b.sorts[0] as Rec | string | undefined) : undefined;
      const sortName = typeof sort === 'string' ? sort : (sort?.propertyName as string | undefined);
      const desc = typeof sort === 'object' && sort?.direction === 'DESCENDING';
      rows.sort((a, c) => {
        if (!sortName) return Number(a.id) - Number(c.id);
        const av = (a.properties as Record<string, string>)[sortName] ?? '';
        const cv = (c.properties as Record<string, string>)[sortName] ?? '';
        return av.localeCompare(cv) * (desc ? -1 : 1);
      });
      const limit = Math.min(Math.max(Number(b.limit ?? 10) || 10, 1), 200);
      const after = b.after === undefined ? 0 : Number(b.after);
      if (!Number.isInteger(after) || after < 0)
        return err(x, 400, 'VALIDATION_ERROR', 'after must be an integer');
      if (after + limit > 10_000)
        return err(x, 400, 'VALIDATION_ERROR', 'Search results are limited to 10,000 records');
      const page = rows.slice(after, after + limit);
      const props = Array.isArray(b.properties) ? (b.properties as string[]) : null;
      const out: Rec = { total: rows.length, results: page.map((r) => view(r, props)) };
      if (after + limit < rows.length) out.paging = { next: { after: String(after + limit) } };
      return x.c.json(out);
    },
  },
  {
    method: 'POST',
    path: '/crm/v3/objects/{objectType}',
    summary: 'Create a contact, deal, task or note (with associations)',
    doc: `${DOCS}deals`,
    limits: ['ten_secondly', 'daily'],
    handler: (x) => {
      const type = typeOf(x);
      if (!type) return unknownType(x);
      if (x.body.__invalid_json) return err(x, 400, 'VALIDATION_ERROR', 'Invalid input JSON');
      const res = create(x, type, (x.body.properties as Rec) ?? {}, x.body.associations);
      return res instanceof Response ? res : x.c.json(view(res), 201);
    },
  },
  {
    method: 'GET',
    path: '/crm/v3/objects/{objectType}/{objectId}',
    summary: 'Read a record (properties, associations, idProperty)',
    doc: `${DOCS}deals`,
    limits: ['ten_secondly', 'daily'],
    handler: (x) => {
      const type = typeOf(x);
      if (!type) return unknownType(x);
      const idProperty = x.query.get('idProperty');
      const rec = idProperty
        ? [...store(x.tenant, type).values()].find(
            (r) => (r.properties as Record<string, string>)[idProperty] === x.params.objectId,
          )
        : store(x.tenant, type).get(String(x.params.objectId));
      if (!rec) return err(x, 404, 'OBJECT_NOT_FOUND', 'Object not found.  objectId are usually numeric.');
      const props = x.query.get('properties')?.split(',').filter(Boolean) ?? null;
      const assoc = x.query.get('associations')?.split(',').filter(Boolean) ?? null;
      return x.c.json(view(rec, props, assoc));
    },
  },
  {
    method: 'PATCH',
    path: '/crm/v3/objects/{objectType}/{objectId}',
    summary: 'Update a record (e.g. deal stage to closedwon with the invoiced amount)',
    doc: `${DOCS}deals`,
    limits: ['ten_secondly', 'daily'],
    handler: (x) => {
      const type = typeOf(x);
      if (!type) return unknownType(x);
      const rec = store(x.tenant, type).get(String(x.params.objectId));
      if (!rec) return err(x, 404, 'OBJECT_NOT_FOUND', 'Object not found.  objectId are usually numeric.');
      const res = update(x, type, rec, (x.body.properties as Rec) ?? {});
      return res instanceof Response ? res : x.c.json(view(res));
    },
  },
  {
    method: 'GET',
    path: '/crm/v3/pipelines/deals',
    summary: 'Deal pipelines and stage ids',
    doc: `${DOCS}pipelines`,
    limits: ['ten_secondly', 'daily'],
    handler: (x) => {
      const now = '2026-01-01T00:00:00.000Z';
      const p = HUBSPOT_BASELINE.pipeline;
      return x.c.json({
        results: [
          {
            ...p,
            displayOrder: 0,
            createdAt: now,
            updatedAt: now,
            archived: false,
            stages: p.stages.map((s) => ({ ...s, createdAt: now, updatedAt: now, archived: false })),
          },
        ],
      });
    },
  },
  {
    method: 'GET',
    path: '/crm/v3/owners',
    summary: 'Owners (ids for hubspot_owner_id)',
    doc: `${DOCS}owners`,
    limits: ['ten_secondly', 'daily'],
    handler: (x) => {
      const owners = [...table(x.tenant, 'hubspot', 'owner').values()];
      return x.c.json({
        results: owners.map((o) => ({
          ...o,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        })),
      });
    },
  },
];

const rateHeaders =
  (name: 'ten_secondly' | 'daily') =>
  (max: number, remaining: number): Record<string, string> =>
    name === 'ten_secondly'
      ? {
          'x-hubspot-ratelimit-max': String(max),
          'x-hubspot-ratelimit-remaining': String(Math.max(remaining, 0)),
          'x-hubspot-ratelimit-interval-milliseconds': '10000',
        }
      : {
          'x-hubspot-ratelimit-daily': String(max),
          'x-hubspot-ratelimit-daily-remaining': String(Math.max(remaining, 0)),
        };

export const hubspot: VendorDef = {
  id: 'hubspot',
  title: 'HubSpot CRM API v3',
  baseUrl: 'https://api.hubapi.com',
  docs: 'https://developers.hubspot.com/docs/api/overview',
  errorBody: (status, message, extra) => {
    if (status === 429) {
      const daily = extra?.limit === 'daily';
      return {
        status: 'error',
        message: daily
          ? 'You have reached your daily limit.'
          : 'You have reached your ten_secondly_rolling limit.',
        errorType: 'RATE_LIMIT',
        correlationId: correlationId(),
        policyName: daily ? 'DAILY' : extra?.limit === 'search' ? 'SECONDLY' : 'TEN_SECONDLY_ROLLING',
        requestId: ids.uuid(),
      };
    }
    const category =
      status === 401
        ? 'INVALID_AUTHENTICATION'
        : status === 404
          ? 'OBJECT_NOT_FOUND'
          : status === 409
            ? 'CONFLICT'
            : status >= 500
              ? 'INTERNAL_ERROR'
              : 'VALIDATION_ERROR';
    return { status: 'error', message, correlationId: correlationId(), category };
  },
  auth: (x) => {
    const token = /^Bearer\s+(.+)$/i.exec(x.c.req.header('authorization') ?? '')?.[1]?.trim();
    const exp = x.tenant.meta['hubspot:access']?.get(token ?? '');
    if (token && (token === HUBSPOT_TOKEN || (exp !== undefined && exp > Date.now()))) return { token };
    return x.c.json(
      {
        status: 'error',
        message:
          'Authentication credentials not found. This API supports OAuth 2.0 authentication and you can find more details at https://developers.hubspot.com/docs/methods/auth/oauth-overview',
        correlationId: correlationId(),
        category: 'INVALID_AUTHENTICATION',
      },
      401,
    );
  },
  rateLimits: [
    { name: 'ten_secondly', max: 100, intervalMs: 10_000, headers: rateHeaders('ten_secondly') },
    { name: 'daily', max: 250_000, intervalMs: 86_400_000, headers: rateHeaders('daily') },
    { name: 'search', max: 5, intervalMs: 1_000 },
  ],
  routes,
};
