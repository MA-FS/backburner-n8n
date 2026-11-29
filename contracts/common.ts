// Shared primitives used by every contract.
import { z } from 'zod';

/** Header that carries the tenant on every inbound fixture, vendor-mock call and console request. */
export const TENANT_HEADER = 'x-backburner-tenant';
/** Header that authenticates calls to the internal ops/* webhooks (n8n Header Auth credential). */
export const OPS_TOKEN_HEADER = 'x-backburner-ops-token';
/** Tenant used by `docker compose up` and by production deployments with a single tenant. */
export const LOCAL_TENANT = 'local';

export const TenantId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
export const ClientId = z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/);
export const Uuid = z.uuid();
export const IsoDateTime = z.iso.datetime({ offset: true });
export const IsoDate = z.iso.date();
/** E.164 phone number. Australian mobiles look like +614xxxxxxxx. */
export const E164 = z.string().regex(/^\+[1-9][0-9]{6,14}$/);
export const AuMobile = z.string().regex(/^\+614[0-9]{8}$/);
export const AuState = z.enum(['NSW', 'VIC', 'QLD', 'SA', 'WA', 'TAS', 'ACT', 'NT']);
export const IanaTimezone = z.string().regex(/^[A-Za-z]+\/[A-Za-z_]+$/);
export const Cents = z.number().int().nonnegative();

export const Channel = z.enum(['sms', 'email', 'voice']);
export const SmsPurpose = z.enum(['conversational', 'marketing', 'transactional', 'emergency']);
export const ReplyClass = z.enum(['interested', 'not_now', 'opt_out', 'wrong_number', 'complaint']);
export const ConversationStage = z.enum([
  'new',
  'qualifying',
  'offering_slots',
  'booked',
  'handoff',
  'emergency',
  'opted_out',
  'closed',
]);

/** ACMA's reserved mobile numbers for creative works (verified 2026-11-28,
 *  https://www.acma.gov.au/phone-numbers-use-tv-shows-films-and-creative-works). Every mobile number in the
 *  demo data must come from this list; landlines use (0X) 5550 xxxx or (0X) 7010 xxxx. */
export const ACMA_FICTITIOUS_MOBILES = [
  '0491570006',
  '0491570156',
  '0491570157',
  '0491570158',
  '0491570159',
  '0491570110',
  '0491570313',
  '0491570737',
  '0491571266',
  '0491571491',
  '0491571804',
  '0491572549',
  '0491572665',
  '0491572983',
  '0491573770',
  '0491573087',
  '0491574118',
  '0491574632',
  '0491575254',
  '0491575789',
  '0491576398',
  '0491576801',
  '0491577426',
  '0491577644',
  '0491578957',
  '0491578148',
  '0491578888',
  '0491579212',
  '0491579760',
  '0491579455',
].map((n) => `+61${n.slice(1)}`);
export const ACMA_FICTITIOUS_LANDLINE = /^\+61[2378](5550|7010)[0-9]{4}$/;
