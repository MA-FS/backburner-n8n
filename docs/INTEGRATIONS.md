# Integrations

How Backburner talks to each vendor in production, and how the sandbox mocks stand in for them in the
demo. Every mocked route cites the vendor page it was built from (`GET /vendors` lists them, and
[`tests/contracts/catalogue.test.ts`](../tests/contracts/catalogue.test.ts) fails if one is missing).
Shapes were checked against the live vendor documentation on **2026-11-28**. Where the docs were silent
and the mock had to pick a behaviour, the row is marked **unverified**: confirm it against a real account
before go-live.

- [How the mocks are wired](#how-the-mocks-are-wired)
- [GoHighLevel (LeadConnector) API v2](#gohighlevel-leadconnector-api-v2)
- [ServiceM8](#servicem8)
- [Twilio Programmable Messaging](#twilio-programmable-messaging)
- [HubSpot CRM v3](#hubspot-crm-v3)
- [Retell AI](#retell-ai)
- [Native n8n node or HTTP Request?](#native-n8n-node-or-http-request)
- [Sandbox controls](#sandbox-controls)

## How the mocks are wired

Each mock is mounted below `<sandbox>/vendors/<vendor>` and mirrors the real path below the vendor's base
URL:

| Vendor | Production base URL | Demo base URL |
|---|---|---|
| GoHighLevel | `https://services.leadconnectorhq.com` | `http://sandbox:3000/vendors/ghl` |
| ServiceM8 | `https://api.servicem8.com` | `http://sandbox:3000/vendors/servicem8` |
| Twilio | `https://api.twilio.com` | `http://sandbox:3000/vendors/twilio` |
| HubSpot | `https://api.hubapi.com` | `http://sandbox:3000/vendors/hubspot` |
| Retell | `https://api.retellai.com` | `http://sandbox:3000/vendors/retell` |

Workflows read the base URL from `client_config.settings.vendor_base_urls`, so pointing a client at the
real vendor is a row change, not a workflow change. n8n credentials carry the auth (`cred-ghl`,
`cred-servicem8`, `cred-twilio`, `cred-hubspot`); the demo values are stubs the mocks accept.

What every mock does, per request, in this order:

1. **Injected faults** (`X-Sandbox-Fault` header or an armed sequence, see [Sandbox controls](#sandbox-controls)).
2. **Auth** exactly as the vendor documents it, with the vendor's 401 body.
3. **Vendor preflight** (GoHighLevel's `Version` header).
4. **Documented rate limits**, counted per tenant (each demo visitor is a separate vendor account), with
   the vendor's limit headers and 429 body.
5. The route itself: documented request validation, status codes, response shapes and error bodies.

State is in memory and keyed by the `x-backburner-tenant` header (default `local`). Restarting the sandbox
returns every mock to its baseline.

## GoHighLevel (LeadConnector) API v2

Docs: <https://marketplace.gohighlevel.com/docs/> and the OpenAPI specs in
[GoHighLevel/highlevel-api-docs](https://github.com/GoHighLevel/highlevel-api-docs) (`apps/*.json`).

**Auth.** `Authorization: Bearer <token>` on every call.

- **Private Integration token** (what one sub-account uses): static, not refreshed. GHL recommends
  rotating it every 90 days, and after a rotation the old and new tokens both work for 7 days.
  <https://marketplace.gohighlevel.com/docs/Authorization/PrivateIntegrationsToken>
- **OAuth 2.0** (marketplace apps, agency-wide installs): `POST /oauth/token`, form-encoded
  `client_id`, `client_secret`, `grant_type=refresh_token`, `refresh_token`, `user_type`
  (`Company` | `Location`). Access tokens last about 24 hours (`expires_in` 86399).
  **Refresh tokens rotate:** each one works once, and the response carries a new one. Store it before
  using the access token, and serialise refreshes (two concurrent refreshes with the same token: one
  fails). <https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0>

**Version header.** Every call needs `Version`. The specs document **`2021-07-28` for contacts and
opportunities** and **`2021-04-15` for conversations and calendars**. The mock rejects a missing or
unknown version (400). It accepts the other known version on any route but adds an
`x-sandbox-warning` header; with `SANDBOX_STRICT_GHL_VERSION=1` (the compose default) that is a 400 as well.
The workflows send `2021-04-15` on `POST /conversations/messages`, the conversation lookups and the calendar
calls (`settings.ghl_calendar_api_version`) and `2021-07-28` everywhere else. The current pages for the two
conversation lookups list `v3` as the only `Version` option; the mock follows the per-family versions in the
specs (**unverified** which value GHL enforces on those two routes). Those lookups (`Find GHL conversation`
and `Fetch GHL messages` in `sub-send-sms`) are how an unanswered send is reconciled, so the go-live checklist
([client/GO-LIVE.md](client/GO-LIVE.md)) tests them against a real account first.

**Endpoints used**

| Method | Path | Used for | Doc |
|---|---|---|---|
| POST | `/contacts/upsert` | create or update the lead (matched on phone or email) | [upsert-contact](https://marketplace.gohighlevel.com/docs/ghl/contacts/upsert-contact) |
| GET | `/contacts/{contactId}` | contact details for a conversation | [get-contact](https://marketplace.gohighlevel.com/docs/ghl/contacts/get-contact) |
| POST | `/contacts/{contactId}/tasks` | owner follow-up (`title`, `dueDate`, `completed` required; `assignedTo` is a **user id**) | [create-task](https://marketplace.gohighlevel.com/docs/ghl/contacts/create-task) |
| POST | `/contacts/{contactId}/notes` | call summaries, handoff notes (`body` up to 5000 chars) | [create-note](https://marketplace.gohighlevel.com/docs/ghl/contacts/create-note) |
| GET | `/opportunities/pipelines` | stage ids by name | [get-pipelines](https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-pipelines) |
| POST | `/opportunities/` | new opportunity (`pipelineId`, `locationId`, `name`, `status`, `contactId`; `assignedTo` is a user id) | [create-opportunity](https://marketplace.gohighlevel.com/docs/ghl/opportunities/create-opportunity) |
| GET | `/opportunities/search` | find the contact's open opportunity (`location_id`, `contact_id`, `page`, `limit` up to 100) | [search-opportunity](https://marketplace.gohighlevel.com/docs/ghl/opportunities/search-opportunity) |
| GET | `/opportunities/{id}` | read back | [get-opportunity](https://marketplace.gohighlevel.com/docs/ghl/opportunities/get-opportunity) |
| PUT | `/opportunities/{id}` | stage, value, owner | [update-opportunity](https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-opportunity) |
| PUT | `/opportunities/{id}/status` | Won / Lost | [update-opportunity-status](https://marketplace.gohighlevel.com/docs/ghl/opportunities/update-opportunity-status) |
| POST | `/conversations/messages` | send the SMS (`type: SMS`, `contactId`, `message`) | [send-a-new-message](https://marketplace.gohighlevel.com/docs/ghl/conversations/send-a-new-message) |
| GET | `/conversations/search` | find the contact's conversation (`locationId`, `contactId`; list under `conversations`) when a send's answer was lost | [search-conversation](https://marketplace.gohighlevel.com/docs/ghl/conversations/search-conversation) |
| GET | `/conversations/{conversationId}/messages` | look for that send (`limit`, `lastMessageId`; `{ messages: { lastMessageId, nextPage, messages: [...] } }`) | [get-messages](https://marketplace.gohighlevel.com/docs/ghl/conversations/get-messages) |
| GET | `/calendars/{calendarId}/free-slots` | real availability (`startDate`/`endDate` epoch ms, max 31 days, `timezone`) | [get-slots](https://marketplace.gohighlevel.com/docs/ghl/calendars/get-slots) |
| POST | `/calendars/events/appointments` | book the offered slot | [create-appointment](https://marketplace.gohighlevel.com/docs/ghl/calendars/create-appointment) |
| GET | `/calendars/events/appointments/{eventId}` | read back (`{event}`) | [get-appointment](https://marketplace.gohighlevel.com/docs/ghl/calendars/get-appointment) |
| POST | `/oauth/token` | OAuth refresh (rotating) | [get-access-token](https://marketplace.gohighlevel.com/docs/ghl/oauth/get-access-token) |

Free slots come back keyed by local date, each value `{ "slots": ["2026-12-02T09:00:00+11:00", ...] }`.
Offer only slots that appear in this response, and book with the same `startTime` string.

**Webhooks.** `InboundMessage` (SMS replies, and unanswered calls as `messageType: CALL`,
`status: voicemail`) is signed with **Ed25519** over the raw body, base64 in `X-GHL-Signature`. The legacy
RSA `X-WH-Signature` was retired on 2026-09-01. Verify against the raw bytes (n8n Webhook node option
*Raw Body*), never re-serialised JSON. Dedupe on `messageId`.
<https://marketplace.gohighlevel.com/docs/webhook/WebhookIntegrationGuide>
The signed `locationId` binds the webhook to the client with that `ghl_location_id`, and only that client's
key verifies it: `settings.ghl_webhook_public_key`, the public key GHL publishes. The committed fixture key is
accepted only for clients in sandbox mode (`settings.webhook_sandbox`).

**Owners.** `assignedTo` takes a GHL user id. Client config names staff (`on_call.name`, `lead_owner`), and
`settings.crm_owner_ids` maps each name to the location's user id; an unmapped name leaves the task or
opportunity unassigned rather than sending a name GHL would refuse.

**Rate limits.** 100 requests per 10 seconds (burst) and 200,000 per day, per app per location. Fixed
windows; rejected requests are not counted. Headers: `X-RateLimit-Max`, `X-RateLimit-Remaining`,
`X-RateLimit-Interval-Milliseconds` (10000), `X-RateLimit-Limit-Daily`, `X-RateLimit-Daily-Remaining`,
`X-RateLimit-Daily-Reset` (ms until reset). 429 body `{"statusCode":429,"message":"Too Many Requests"}`
**with no `Retry-After`**: back off 10 s when `X-RateLimit-Remaining` is 0, or until the daily reset.
<https://marketplace.gohighlevel.com/docs/other/rate-limits>

**Errors.** 400 `{statusCode, message}`; 401 `{statusCode, message, error: "Unauthorized"}`; 422
`{statusCode, message: string[], error: "Unprocessable Entity"}`.

**Mock differences**

| Behaviour | Mock | Status |
|---|---|---|
| Duplicate open opportunity for the same contact and pipeline | 400 `Can not create duplicate opportunity for the contact.` | **unverified**: follows the default "no duplicate opportunities" location setting; not in the spec |
| Booking a slot that is not free | 400 `The slot you have selected is no longer available.` | **unverified**: the spec lists 400 with no message |
| SMS to a contact with DND on | 400 | **unverified** |
| `status` on `POST /conversations/messages` | optional (the spec marks it required) | **unverified** |
| Send response `status` | `pending`; the message is stored as delivered (no outbound webhooks) | simplified |
| Unknown contact on GET | 400 `Contact not found` | **unverified** (the spec lists 400/401/422 only) |
| `assignedTo` that is not a user of the location | 422 | **unverified** status and message; the docs only say it is a user id |
| Message lookups | a just-accepted message is visible at once | simplified (no read-after-write lag) |
| Calendar | one service calendar: Mon-Fri, 2-hour slots 07:00-15:00 starts, 2 h minimum notice | demo configuration |
| 401 message | `Invalid token: access token is invalid` (the spec's example) | schema example, not a captured response |

## ServiceM8

Docs: <https://developer.servicem8.com/docs/rest-overview>, reference per endpoint at
`https://developer.servicem8.com/reference/<operation>`.

**Auth.**

- **API key** (private integration for one account): `X-API-Key: <key>`.
  <https://developer.servicem8.com/docs/authentication>
- **OAuth 2.0** (public add-ons): token endpoint `https://go.servicem8.com/oauth/access_token`, grants
  `authorization_code` and `refresh_token`. Access tokens last 3600 s. **The refresh response includes a new
  refresh token**: persist it on every refresh. The mock serves the token endpoint at
  `/vendors/servicem8/oauth/access_token` and treats refresh tokens as single-use.

**Endpoints used**

| Method | Path | Used for | Doc |
|---|---|---|---|
| GET | `/api_1.0/job.json` | stale quotes: `$filter=status eq 'Quote' and quote_date lt '...'` | [listjobs](https://developer.servicem8.com/reference/listjobs) |
| GET | `/api_1.0/job/{uuid}.json` | re-fetch after a thin webhook | [getjobs](https://developer.servicem8.com/reference/getjobs) |
| POST | `/api_1.0/job.json` | create a job (uuid returned in `x-record-uuid`) | [createjobs](https://developer.servicem8.com/reference/createjobs) |
| GET | `/api_1.0/company/{uuid}.json`, `/api_1.0/company.json` | the client (ServiceM8 calls customers Company) | [getclients](https://developer.servicem8.com/reference/getclients) |
| GET | `/api_1.0/companycontact.json` | mobile and email: `$filter=company_uuid eq '...'` | [listcompanycontacts](https://developer.servicem8.com/reference/listcompanycontacts) |
| GET | `/api_1.0/jobcontact.json` | who to text or email about a job or quote: `$filter=job_uuid eq '...' and active eq 1` (fields `uuid, active, edit_date, job_uuid, first, last, phone, mobile, email, type`; checked 2026-11-28). The docs list `$filter` only; the mock also honours the cursor paging the other list endpoints use | [listjobcontacts](https://developer.servicem8.com/reference/listjobcontacts) |
| GET | `/api_1.0/jobactivity.json` | scheduled bookings (`activity_was_scheduled` = 1) for the capacity throttle | [listjobactivities](https://developer.servicem8.com/reference/listjobactivities) |
| GET | `/api_1.0/staff.json` | bookable staff (capacity) | [liststaffmembers](https://developer.servicem8.com/reference/liststaffmembers) |
| POST | `/webhook_subscriptions/object` | subscribe to job field changes (form-encoded `object`, `fields`, `callback_url`, `unique_id`) | [post_object_webhook_subscription](https://developer.servicem8.com/reference/post_object_webhook_subscription) |
| POST | `/oauth/access_token` | OAuth refresh (rotating) | [authentication](https://developer.servicem8.com/docs/authentication) |

Notes that matter for the workflows:

- Lists are **bare JSON arrays**. Quotes are jobs with `status = 'Quote'` (the others are `Work Order`,
  `Unsuccessful`, `Completed`). Money fields such as `total_invoice_amount` are strings. Deleting sets
  `active` to 0, so filter on `active eq 1`.
- `$filter` supports only `eq`, `ne`, `gt`, `lt`, joined by `and` (max 10 conditions, no `or`, no `ge`/`le`).
  Strings use single quotes. <https://developer.servicem8.com/docs/filtering>
- **Paging:** send `cursor=-1`, then follow the `x-next-cursor` response header until it is absent; `$top`
  (1-999) sets the page size; `$sort` cannot be combined with `cursor`.
  <https://developer.servicem8.com/docs/pagination>
- Record timestamps are in the **account's local timezone** ("YYYY-MM-DD HH:MM:SS"); webhook `time` is
  **UTC**. Mobiles are stored as entered (`0491 570 159`), so normalise to E.164 before matching.

**Webhooks.** Thin: `{"object":"job","entry":[{"uuid","changed_fields":[...],"time"}],"resource_url"}`
with no field values, so the workflow re-fetches `resource_url`. **ServiceM8 does not sign deliveries.**
Backburner registers the callback URL with a per-client secret (`?token=<servicem8_webhook_secret>`) and
compares it in constant time, then re-fetches the job with its own credentials, so a forged call can only
trigger a read. Public (OAuth) apps must answer a subscribe challenge (`mode=subscribe`, echo `challenge`);
API-key subscriptions skip it. Callback responses: 200 ok, 410 unsubscribes, 429 throttles for 15
minutes, other errors retry for up to 72 hours.
<https://developer.servicem8.com/docs/webhooks-overview>

**Rate limits.** 180 requests per minute and 20,000 per day, per application per account. 429 body
`{"errorCode":429,"message":"Number of allowed API requests per minute exceeded"}`; no limit headers are
documented. <https://developer.servicem8.com/docs/http-response-codes>

**Errors.** `{"errorCode": <status>, "message": "..."}`, e.g. 400 `Invalid Record Filter Specified`, 404
`Resource not found. The requested record does not exist or has been deleted.`

**Mock differences**

| Behaviour | Mock | Status |
|---|---|---|
| Body of `POST /api_1.0/job.json` | `{"errorCode":0,"message":"OK"}` | **unverified** (the spec documents only the header) |
| Invalid `cursor` / `$sort` with `cursor` | 400 with a descriptive message | **unverified** message text |
| Schedule | three staff, 8 bookable hours a day, 4 hours booked per person per business day for the next 10 business days (re-derived when the demo clock moves) | demo baseline |
| Webhook challenge | not sent (API-key subscriptions skip it) | as documented |

## Twilio Programmable Messaging

Docs: <https://www.twilio.com/docs/messaging/api/message-resource>

**Auth.** HTTP Basic with the Account SID and auth token (or an API key SID and secret). The Account SID
in the path must match. 401 body `{"code":20003,"message":"Authenticate",...}`. Twilio has no OAuth
refresh flow; rotate auth tokens with the secondary-token procedure.

**Endpoints used**

| Method | Path | Used for | Doc |
|---|---|---|---|
| POST | `/2010-04-01/Accounts/{AccountSid}/Messages.json` | send (form-encoded `To`, `From` or `MessagingServiceSid`, `Body`, `StatusCallback`) | [create](https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource) |
| GET | `/2010-04-01/Accounts/{AccountSid}/Messages/{MessageSid}.json` | status reconciliation | [fetch](https://www.twilio.com/docs/messaging/api/message-resource#fetch-a-message-resource) |
| GET | `/2010-04-01/Accounts/{AccountSid}/Messages.json` | look for a send whose answer was lost (`To`, `From`, `PageSize`; list under `messages`) | [read](https://www.twilio.com/docs/messaging/api/message-resource#read-multiple-message-resources) |

The create response is the Message resource: `sid` (`SM` + 32 hex), `status` `queued` (or `accepted` via a
Messaging Service), RFC 2822 dates, and counters as strings (`num_segments: "1"`). `Body` is capped at
1600 characters. Status callbacks then report `sent`, `delivered` / `undelivered` / `failed` (with
`ErrorCode`). No callback is sent for the initial status. `sub-send-sms` sends `StatusCallback` on every
message, from the client's `settings.twilio_status_callback_url` (the seed points it at n8n's
`twilio/message-status` webhook); a client without one sends an empty value, which the mock ignores. ⚠️ How
Twilio treats an empty `StatusCallback` is not verified; set it, or set the URL on the number or Messaging
Service.
<https://www.twilio.com/docs/messaging/guides/outbound-message-status-in-status-callbacks>

**Webhooks.** Inbound SMS, status callbacks and voice status callbacks are form-encoded POSTs signed with
`X-Twilio-Signature`: base64 HMAC-SHA1 keyed with the auth token, over the **full public URL** followed by
every POST parameter name and value, sorted by name, with no separators. JSON bodies are signed via a
`bodySHA256` query parameter instead. Behind a proxy, rebuild the URL Twilio called (scheme, host, port,
path and query), not the internal one. Reply to inbound SMS with TwiML (`<Response/>` sends nothing).
A webhook is bound to the client whose `settings.twilio_account_sid` is the signed `AccountSid` and whose own
number is `To` (inbound messages and calls) or `From` (delivery receipts), and only that client's auth token
verifies it.
<https://www.twilio.com/docs/usage/security>, <https://www.twilio.com/docs/messaging/guides/webhook-request>

A missed call arrives as a voice status callback with `CallStatus` `no-answer` or `busy` (the values are
`queued`, `ringing`, `in-progress`, `canceled`, `completed`, `busy`, `no-answer`, `failed`); callbacks can
arrive out of order (`SequenceNumber`). <https://www.twilio.com/docs/voice/api/call-resource>

**Opt-out.** With Advanced Opt-Out, Twilio handles STOP-type keywords itself, and a later send to that
recipient fails with error **21610** (attempt to send to unsubscribed recipient). Backburner records the
opt-out in its own suppression list as well, so the same rule holds on the GHL path.

**Rate limits.** Twilio queues messages above the sender's throughput rather than rejecting them. A
REST 429 carries error 20429. No `Retry-After` header is documented.

**Errors.** `{code, message, more_info, status}`.

**Mock differences**

| Behaviour | Mock | Status |
|---|---|---|
| REST error body shape `{code, message, more_info, status}` | as shown | **unverified** against the docs (no schema published); matches the SDKs |
| Codes 21602, 21603, 21604, 21606, 21609, 21617 for missing or invalid fields | returned for those cases | **unverified** mapping (codes from the error dictionary) |
| Opt-out keywords | `STOP`, `STOPALL`, `UNSUBSCRIBE`, `CANCEL`, `END`, `QUIT`; `START` / `UNSTOP` opt back in; whole body, case-insensitive | **unverified** keyword list |
| Delivery | `sent` after about 0.3 s and `delivered` after about 1.2 s; Australian landlines report `undelivered` with error 30006 | simulated |
| `price` | always `null` | simplified |
| Segment count | GSM-7 160/153 and UCS-2 70/67 per segment | carrier rule |
| Message list filters | `To`, `From`, `DateSent` (whole day) and `DateSent>` only, one page | simplified; the `DateSent` filter wording is **unverified** |

## HubSpot CRM v3

Docs: <https://developers.hubspot.com/docs/api/crm/understanding-the-crm>. HubSpot now also publishes dated
paths (`/crm/objects/2026-09/...`); the `/crm/v3/...` paths remain documented and are what the mock serves.

**Auth.**

- **Private app access token:** `Authorization: Bearer pat-...`.
- **OAuth (public apps):** `POST /oauth/v1/token`, form-encoded `grant_type=refresh_token`,
  `refresh_token`, `client_id`, `client_secret`; access tokens last 1800 s. HubSpot does not document
  whether the refresh token changes, so always store the one returned. A 401 alone is not a reason to
  refresh: refresh on `expires_in`. <https://developers.hubspot.com/docs/api/oauth/tokens>

**Endpoints used**

| Method | Path | Used for | Doc |
|---|---|---|---|
| POST | `/crm/v3/objects/contacts/batch/upsert` | upsert by the custom unique property `phone_e164` (max 100 inputs) | [contacts](https://developers.hubspot.com/docs/api/crm/contacts) |
| POST | `/crm/v3/objects/{objectType}` | create deals, tasks, notes (and contacts) with `associations` | [deals](https://developers.hubspot.com/docs/api/crm/deals), [tasks](https://developers.hubspot.com/docs/api/crm/tasks), [notes](https://developers.hubspot.com/docs/api/crm/notes) |
| GET | `/crm/v3/objects/{objectType}/{objectId}` | read back (`properties`, `associations`, `idProperty`) | [deals](https://developers.hubspot.com/docs/api/crm/deals) |
| PATCH | `/crm/v3/objects/{objectType}/{objectId}` | deal stage and amount | [deals](https://developers.hubspot.com/docs/api/crm/deals) |
| POST | `/crm/v3/objects/{objectType}/search` | find the contact's open deal (`associations.contact`, `dealstage`) | [search](https://developers.hubspot.com/docs/api/crm/search) |
| GET | `/crm/v3/pipelines/deals` | stage ids | [pipelines](https://developers.hubspot.com/docs/api/crm/pipelines) |
| GET | `/crm/v3/owners` | owner ids for `hubspot_owner_id` | [owners](https://developers.hubspot.com/docs/api/crm/owners) |
| POST | `/oauth/v1/token` | OAuth refresh | [tokens](https://developers.hubspot.com/docs/api/oauth/tokens) |

Notes that matter for the workflows:

- Association type ids (`associationCategory: HUBSPOT_DEFINED`): deal to contact **3**, task to contact
  **204**, note to contact **202**, task to deal **216**, note to deal **214**.
  <https://developers.hubspot.com/docs/api/crm/associations>
- Tasks and notes require `hs_timestamp`. Deals require `dealname` and `dealstage` (internal stage ids,
  e.g. `appointmentscheduled`, `closedwon`).
- Property values come back as strings. Unknown properties are rejected.
- Search: max 5 filter groups, 6 filters per group, 18 in total; `limit` up to 200; follow
  `paging.next.after`; 10,000 results at most; **5 requests per second**, with no rate-limit headers.

**Webhooks.** HubSpot signs app webhooks and workflow webhook actions with
`X-HubSpot-Signature-v3`: base64 HMAC-SHA256 keyed with the app's client secret, over
`method + URI + body + X-HubSpot-Request-Timestamp`, after decoding a fixed set of percent-escapes in the
URI. Reject timestamps older than 5 minutes. No Backburner workflow consumes a HubSpot webhook;
`sub-verify-signature` implements the scheme (`hubspotSignatureV3` in `src/code-nodes/signatures.ts`) and the
mock's signer is in `src/sandbox/vendors/signing.ts`, for when one does.
<https://developers.hubspot.com/docs/apps/legacy-apps/authentication/validating-requests>

**Rate limits (private apps).** Free and Starter: 100 per 10 s and 250,000 per day; Professional: 190 per
10 s and 625,000 per day; Enterprise: 190 per 10 s and 1,000,000 per day. Headers:
`X-HubSpot-RateLimit-Max`, `-Remaining`, `-Interval-Milliseconds`, `-Daily`, `-Daily-Remaining`. The mock
uses the Starter tier. <https://developers.hubspot.com/docs/api/usage-details>

**Errors.** `{status: "error", message, correlationId, category, errors?}`; 429 adds `errorType:
"RATE_LIMIT"` and `policyName`.

**Mock differences**

| Behaviour | Mock | Status |
|---|---|---|
| Batch upsert response | 200 `{status: "COMPLETE", results: [{id, properties, createdAt, updatedAt, archived, new}], startedAt, completedAt}` | **unverified** (status code and `new` flag not on the fetched pages) |
| Duplicate unique value on create | 409 `CONFLICT`, `Contact already exists. Existing ID: <id>` | **unverified** message text |
| 401 body | `category: INVALID_AUTHENTICATION` | **unverified** message text |
| Burst 429 `policyName` | `TEN_SECONDLY_ROLLING` (search: `SECONDLY`) | **unverified** (named in prose only) |
| Default pipeline stage ids | the standard seven (`appointmentscheduled` ... `closedlost`) | **unverified**: read `GET /crm/v3/pipelines/deals` in the client's portal |
| Refresh token | returned unchanged | rotation not documented |
| Custom properties | `phone_e164` (unique), `backburner_contact_id` (unique), `backburner_source`, `backburner_local_id` | demo portal configuration |

## Retell AI

Docs: <https://docs.retellai.com/features/webhook-overview>

**Auth.** `Authorization: Bearer <api key>`. 401 body `{"status":"error","message":"API key is missing or invalid."}`.

**Endpoints used**

| Method | Path | Used for | Doc |
|---|---|---|---|
| GET | `/v2/get-call/{call_id}` | re-fetch a call (transcript, `call_analysis`) | [get-call](https://docs.retellai.com/api-references/get-call) |

**Webhooks.** `call_started`, `call_ended`, `call_analyzed` (the default set for voice agents). Backburner
uses `call_analyzed`: the full call object including `call_analysis` (`call_summary`, `user_sentiment`,
`call_successful`, `in_voicemail`, `custom_analysis_data`). Signed with
`X-Retell-Signature: v=<epoch ms>,d=<hex HMAC-SHA256(api key, raw body + timestamp)>`; reject timestamps
more than 5 minutes off. Only an API key with the webhook badge can verify. Retell also publishes a source
IP (`100.20.5.228`) for allowlisting. Delivery times out after 10 s and is retried up to 3 times, so dedupe
on `call_id`. <https://docs.retellai.com/features/secure-webhook>
The signed `call.agent_id` binds the webhook to the client with that `settings.retell_agent_id`.

**Mock differences:** the mock stores every `call_analyzed` it delivers and serves it from get-call; there is
no live voice and no other Retell endpoint.

## Website lead forms

Not a vendor API: the client's own site (or its form provider) posts JSON to `forms/lead`. Each post is signed
`x-backburner-signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with the client's
`settings.webhook_secrets.lead_form_secret`, and is refused outside a 5-minute window. The signed `client_id`
picks the client. `form_id` must be registered in `settings.lead_forms`, and only a form registered with an
opt-in checkbox (`consent: "express_checkbox"`) may record express SMS consent.

## Native n8n node or HTTP Request?

Which node each vendor call uses, and why, is tabled in the
[README](../README.md#how-it-connects-to-the-real-thing). What the pinned n8n (2.49.8) ships, from
<https://docs.n8n.io/integrations/builtin/app-nodes/>:

| Vendor | Native node covers | Notes |
|---|---|---|
| GoHighLevel | HighLevel node: contacts (create or update, get, update), opportunities, tasks, calendar (book appointment, get free slots) | No operation for conversations (the SMS send) or notes. Fine for a one-off contact lookup. |
| ServiceM8 | none | |
| Twilio | Twilio node: send SMS/MMS/WhatsApp, make a call. Twilio Trigger: new SMS, new call | The trigger registers its own subscription; the Webhook node gives the raw body for signature checks. |
| HubSpot | HubSpot node: contacts (create/update, search), deals (create, update, search), engagements (tasks, notes via the engagements API), companies, tickets, forms. HubSpot Trigger (one webhook per app) | No batch upsert on a custom unique property, no v3 associations (deal to contact 3, task 204, note 202). |
| Retell | none | |
| Anthropic | Anthropic Chat Model (with the AI Agent node) | Used for the agent turn. Classification calls `/v1/messages` through HTTP Request for `output_config.format`. |

## Sandbox controls

The admin API lives at `<sandbox>/vendors/_admin/*`. It is private-network only, like the mocks, and every
call is scoped to the tenant in `x-backburner-tenant` (or a `tenant` field in the body).

| Call | What it does |
|---|---|
| `POST /action` `{action, args}` | Runs a scenario `sandbox` step as written in `fixtures/scenarios.json` (`fault`, `clock`, `seed`). |
| `POST /fault` `{vendor, route, sequence, retry_after_s?, delay_ms?}` | Arms a fault sequence, e.g. `{"vendor":"ghl","route":"POST /conversations/messages","sequence":[429,500,500,500],"retry_after_s":2}`. Each matching request takes the next step; the vendor's error body is returned. `"timeout"` waits `delay_ms` (default 35 s) and then returns 504. `vendor: "anthropic"` targets the LLM gateway. A step written as `{"status": 504, "after": true}` runs the real handler first and then returns the error: the vendor did the work but the caller never heard (a lost response, used to test ambiguous creates). A step with `"hold": "<name>"` parks the request at that point (before the handler, or after it with `after: true`) until `POST /release`. `vendor: "smtp"` targets the local stack's SMTP relay in front of Mailpit (`{"status": 0, "after": true}` drops the connection after Mailpit took the message). `GET` / `DELETE /faults` list and clear. |
| `GET /holds`, `POST /release` `{hold}` | Which named holds have a request parked; release one (a release that finds nobody waiting lets the next arrival through). Holds on the LLM gateway and the SMTP relay use the tenants `_llm` and `_smtp`. |
| `X-Sandbox-Fault` header | A one-off fault on a single request: `429; retry-after=2`, `503`, `timeout; delay=5000`, `delay=1500` (latency only). Works on the mocks and on `<sandbox>/llm/v1/messages`. |
| `POST /clock` `{now}`, `GET /clock` | Sets demo time for the tenant (free slots, ServiceM8 schedule, fixture timestamps); `null` resets. `GET` reads it. |
| `GET /packs` | The seed packs `POST /seed` accepts. |
| `POST /seed` `{pack, ...args}` | Loads a demo pack from `fixtures/seed/packs.ts`: vendor records into the mocks and the matching app-database rows, dated from the demo clock. See [`fixtures/vendors/README.md`](../fixtures/vendors/README.md#seed-packs). |
| `POST /patch` `{vendor?, resource, uuid, fields}` | Changes one mock record in place, with no vendor side effects (`PATCH /servicem8/job/:uuid` is the variant that fires ServiceM8's webhooks). |
| `POST /limits` `{vendor, name, max, interval_ms}` | Lowers a rate limit for the tenant, to show a real 429 without sending hundreds of requests. |
| `GET /state?vendor=&object=` | The tenant's records, e.g. every GHL appointment. |
| `POST /expect` `{vendor, expect}` | Evaluates a scenario `mock` observation (`{object, count?, ...field: value}`; `"from_invoice"` matches a ServiceM8 job's invoiced total). |
| `GET /requests` | Recent vendor calls with route, status and any fault applied. |
| `POST /deliver` `{vendor, path, payload \| fixture \| raw, ...}` | Renders a fixture, signs it as the vendor would and POSTs it to `<n8n>/webhook/<path>`. Applies the vendor's own side effects first (a Twilio STOP opts the number out; Retell stores the call). `raw` re-sends exact bytes; `tamper` breaks the signature. |
| `POST /sign` | Same, without sending: returns the URL and headers. |
| `POST /contacts` `{phone}` | Registers a contact the vendor already knows about (a free-chat phone number). |
| `PATCH /servicem8/job/{uuid}` | Changes a job and fires ServiceM8's thin webhook to every matching subscription. |
| `GET /servicem8/utilisation` | Booked utilisation over the next 5 business days. |
| `DELETE /tenants/{id}` | Drops a tenant's mock state. |

The LLM gateway (`<sandbox>/llm`) adds `GET /llm/_recordings` (every replay recording with its key and
file), and on a local stack `GET /llm/_debug/requests` (the last 25 request bodies, off when hosted) and
`POST /llm/_debug/reload` (re-read the recordings); all three need the ops token. It honours the same fault controls, returning Messages API errors (`rate_limit_error` 429,
`overloaded_error` 529, `api_error` 500).
