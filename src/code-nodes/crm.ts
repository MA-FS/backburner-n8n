// CRM-agnostic lead model -> GoHighLevel v2 or HubSpot CRM v3 request bodies.
//
// Workflows speak one vocabulary (contact, opportunity stage new/qualified/booked/won/lost, task, note); this
// module is the only place that knows how each CRM spells it. Pipeline stage ids are per account, so they come
// from client_config.settings, with HubSpot's default sales pipeline as the fallback.

export type LeadStage = 'new' | 'qualified' | 'booked' | 'won' | 'lost';

export type LeadContact = {
  contact_id: string;
  phone_e164?: string;
  email?: string;
  first_name?: string;
  last_name?: string;
  suburb?: string;
  state?: string;
};

export type LeadOpportunity = {
  local_id?: string;
  name?: string;
  stage?: LeadStage;
  value_cents?: number;
  owner?: string;
};

export type LeadTask = { title?: string; due_at?: string; assignee?: string };

export type CrmClient = {
  display_name: string;
  ghl_location_id: string | null;
  ghl_pipeline_id: string | null;
  settings: {
    ghl_stage_ids?: Partial<Record<LeadStage, string>>;
    hubspot_pipeline_id?: string;
    hubspot_stage_ids?: Partial<Record<LeadStage, string>>;
    /** Staff names used in config (on_call.name, lead_owner) -> the CRM's user ids. */
    crm_owner_ids?: Record<string, { ghl?: string; hubspot?: string }>;
  };
};

/**
 * The CRM user id for a staff member named in config, or undefined. GHL's `assignedTo` and HubSpot's
 * `hubspot_owner_id` take user ids, never display names, so an unmapped name leaves the record unassigned
 * (the task still lands on the contact) rather than sending a name the CRM would refuse. A value that is
 * already one of the mapped ids passes through.
 */
export function crmOwnerId(
  client: Pick<CrmClient, 'settings'>,
  crm: 'ghl' | 'hubspot',
  nameOrId: string | undefined,
): string | undefined {
  if (!nameOrId) return undefined;
  const map = client.settings?.crm_owner_ids ?? {};
  const mapped = map[nameOrId]?.[crm];
  if (mapped) return mapped;
  return Object.values(map).some((ids) => ids?.[crm] === nameOrId) ? nameOrId : undefined;
}

/** HubSpot's default sales pipeline stage ids. Accounts with a custom pipeline set settings.hubspot_stage_ids. */
export const HUBSPOT_DEFAULT_STAGES: Record<LeadStage, string> = {
  new: 'appointmentscheduled',
  qualified: 'qualifiedtobuy',
  booked: 'presentationscheduled',
  won: 'closedwon',
  lost: 'closedlost',
};

/** HubSpot v4 default association type ids (HUBSPOT_DEFINED). */
export const HUBSPOT_ASSOCIATION = { dealToContact: 3, noteToContact: 202, taskToContact: 204 } as const;

function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== ''),
  ) as Partial<T>;
}

/** How far a deal has got. `lost` stands outside the order: the deal ended without work. */
const STAGE_ORDER: LeadStage[] = ['new', 'qualified', 'booked', 'won'];

/**
 * The stage to write over an opportunity that is at `current` (null when not known) when a caller asks for
 * `requested`. An opportunity only moves forward: a request for an earlier stage keeps the later one, so a
 * call-back, an emergency or a missed call after a booking leaves the deal at booked (the call-back is a task on
 * it). `lost` is always written when asked for, and a lost deal takes whatever stage a caller asks for next,
 * since that means the customer is back. A request with no stage keeps the current one.
 */
export function stageToWrite(
  current: LeadStage | null | undefined,
  requested: LeadStage | undefined,
): LeadStage {
  const asked = requested ?? current ?? 'new';
  if (!current || current === 'lost' || asked === 'lost') return asked;
  return STAGE_ORDER.indexOf(asked) < STAGE_ORDER.indexOf(current) ? current : asked;
}

/** The stage a GHL pipeline stage id stands for (the reverse of ghlStageIdFor), or null for an unknown id. */
export function ghlStageFromId(client: CrmClient, stageId: string | null | undefined): LeadStage | null {
  if (!stageId) return null;
  const stages: LeadStage[] = [...STAGE_ORDER, 'lost'];
  return stages.find((stage) => ghlStageIdFor(client, stage) === stageId) ?? null;
}

export function ghlStatusFor(stage: LeadStage): 'open' | 'won' | 'lost' {
  return stage === 'won' ? 'won' : stage === 'lost' ? 'lost' : 'open';
}

export function ghlStageIdFor(client: CrmClient, stage: LeadStage): string {
  return client.settings.ghl_stage_ids?.[stage] ?? stage;
}

export function hubspotStageIdFor(client: CrmClient, stage: LeadStage): string {
  return client.settings.hubspot_stage_ids?.[stage] ?? HUBSPOT_DEFAULT_STAGES[stage];
}

export function opportunityName(
  client: CrmClient,
  contact: LeadContact,
  opp: LeadOpportunity,
  source: string,
): string {
  if (opp.name) return opp.name;
  const who =
    [contact.first_name, contact.last_name].filter(Boolean).join(' ') || contact.phone_e164 || 'New lead';
  return `${who} - ${source || client.display_name}`;
}

// ---- GoHighLevel v2 ---------------------------------------------------------------------------------------

/** POST /contacts/upsert */
export function ghlContactUpsertBody(client: CrmClient, contact: LeadContact, source: string) {
  return compact({
    locationId: client.ghl_location_id,
    phone: contact.phone_e164,
    email: contact.email,
    firstName: contact.first_name,
    lastName: contact.last_name,
    city: contact.suburb,
    state: contact.state,
    country: 'AU',
    source: source || 'backburner',
  });
}

/** POST /opportunities/ (create) when `opportunityId` is null, else PUT /opportunities/{id} (update). */
export function ghlOpportunityBody(
  client: CrmClient,
  contactExternalId: string,
  contact: LeadContact,
  opp: LeadOpportunity,
  source: string,
  existing: boolean,
) {
  const stage = opp.stage ?? 'new';
  const common = compact({
    pipelineId: client.ghl_pipeline_id,
    pipelineStageId: ghlStageIdFor(client, stage),
    status: ghlStatusFor(stage),
    monetaryValue: opp.value_cents === undefined ? undefined : opp.value_cents / 100,
    assignedTo: crmOwnerId(client, 'ghl', opp.owner),
    name: existing && !opp.name ? undefined : opportunityName(client, contact, opp, source),
  });
  return existing ? common : { ...common, locationId: client.ghl_location_id, contactId: contactExternalId };
}

/** POST /contacts/{contactId}/tasks. Due tomorrow unless the caller says otherwise. */
export function ghlTaskBody(
  task: LeadTask,
  note: string,
  nowIso: string,
  client?: Pick<CrmClient, 'settings'>,
) {
  return compact({
    title: task.title,
    body: note || undefined,
    dueDate: task.due_at ?? new Date(Date.parse(nowIso) + 24 * 3600 * 1000).toISOString(),
    completed: false,
    assignedTo: client ? crmOwnerId(client, 'ghl', task.assignee) : undefined,
  });
}

// ---- HubSpot CRM v3 ---------------------------------------------------------------------------------------

/** POST /crm/v3/objects/contacts/batch/upsert, keyed on the unique custom property phone_e164 (or email). */
export function hubspotContactUpsertBody(contact: LeadContact, source: string) {
  const byPhone = Boolean(contact.phone_e164);
  return {
    inputs: [
      {
        idProperty: byPhone ? 'phone_e164' : 'email',
        id: byPhone ? contact.phone_e164 : contact.email,
        properties: compact({
          phone_e164: contact.phone_e164,
          phone: contact.phone_e164,
          email: contact.email,
          firstname: contact.first_name,
          lastname: contact.last_name,
          city: contact.suburb,
          state: contact.state,
          hs_lead_status: 'NEW',
          lead_source: source || undefined,
        }),
      },
    ],
  };
}

/** POST /crm/v3/objects/deals (with the contact association) or PATCH /crm/v3/objects/deals/{id}. */
export function hubspotDealBody(
  client: CrmClient,
  contactExternalId: string,
  contact: LeadContact,
  opp: LeadOpportunity,
  source: string,
  existing: boolean,
) {
  const stage = opp.stage ?? 'new';
  const properties = compact({
    dealname: existing && !opp.name ? undefined : opportunityName(client, contact, opp, source),
    pipeline: client.settings.hubspot_pipeline_id ?? 'default',
    dealstage: hubspotStageIdFor(client, stage),
    amount: opp.value_cents === undefined ? undefined : (opp.value_cents / 100).toFixed(2),
    hubspot_owner_id: crmOwnerId(client, 'hubspot', opp.owner),
  });
  if (existing) return { properties };
  return {
    properties,
    associations: [
      {
        to: { id: contactExternalId },
        types: [
          { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: HUBSPOT_ASSOCIATION.dealToContact },
        ],
      },
    ],
  };
}

/** POST /crm/v3/objects/tasks */
export function hubspotTaskBody(
  task: LeadTask,
  note: string,
  contactExternalId: string,
  nowIso: string,
  client?: Pick<CrmClient, 'settings'>,
) {
  return {
    properties: compact({
      hs_timestamp: task.due_at ?? new Date(Date.parse(nowIso) + 24 * 3600 * 1000).toISOString(),
      hs_task_subject: task.title,
      hs_task_body: note || undefined,
      hs_task_status: 'NOT_STARTED',
      hs_task_priority: 'HIGH',
      hs_task_type: 'CALL',
      hubspot_owner_id: client ? crmOwnerId(client, 'hubspot', task.assignee) : undefined,
    }),
    associations: [
      {
        to: { id: contactExternalId },
        types: [
          { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: HUBSPOT_ASSOCIATION.taskToContact },
        ],
      },
    ],
  };
}

/** POST /crm/v3/objects/notes */
export function hubspotNoteBody(note: string, contactExternalId: string, nowIso: string) {
  return {
    properties: { hs_note_body: note, hs_timestamp: nowIso },
    associations: [
      {
        to: { id: contactExternalId },
        types: [
          { associationCategory: 'HUBSPOT_DEFINED', associationTypeId: HUBSPOT_ASSOCIATION.noteToContact },
        ],
      },
    ],
  };
}
