# Vendor fixtures

Webhook payloads exactly as each vendor sends them, and seed packs that put the vendor mocks into a known
state. All people, businesses, addresses and amounts are synthetic. Mobile numbers come from ACMA's range
reserved for creative works, and landlines from `(03) 5550 xxxx` / `(03) 7010 xxxx`
([`tests/contracts/fixtures.test.ts`](../../tests/contracts/fixtures.test.ts) enforces this).

| File | Vendor event | Contract |
|---|---|---|
| `ghl/inbound-sms.json` | GoHighLevel `InboundMessage`, SMS | `GhlInboundMessage` |
| `ghl/inbound-call-voicemail.json` | GoHighLevel `InboundMessage`, unanswered call (`CALL` / `voicemail`) | `GhlInboundMessage` |
| `twilio/inbound-sms.form` | Twilio inbound SMS (form-encoded) | `TwilioInboundSms` |
| `twilio/inbound-stop.form` | Twilio inbound `STOP` | `TwilioInboundSms` |
| `twilio/voice-status-no-answer.form` | Twilio voice status callback, `no-answer` | `TwilioVoiceStatus` |
| `twilio/message-status-delivered.form` | Twilio message status callback, `delivered` | `TwilioMessageStatus` |
| `servicem8/job-completed-webhook.json` | ServiceM8 thin job webhook (scenario 5) | `ServiceM8WebhookEvent` |
| `retell/call-analyzed.json` | Retell `call_analyzed` (scenario 8) | `RetellCallAnalyzed` |

Contracts are in [`contracts/vendors.ts`](../../contracts/vendors.ts).

## Sending one

Through the sandbox, which signs the payload and applies the vendor's own side effects first (for example,
Twilio recording a STOP):

```sh
curl -s localhost:3000/vendors/_admin/deliver -H 'content-type: application/json' \
  -d '{"vendor":"ghl","path":"ghl/inbound-message","fixture":"ghl/inbound-sms.json"}'
```

Or from the host, straight to n8n:

```sh
npm run fixture -- --vendor twilio --path twilio/inbound-sms --file fixtures/vendors/twilio/inbound-stop.form
```

## Placeholders

Filled in at send time, using the tenant's demo clock:

| Token | Becomes |
|---|---|
| `{{now}}`, `{{now+90s}}`, `{{now-14d}}` | ISO 8601 UTC (units `s`, `m`, `h`, `d`) |
| `{{now\|ms}}`, `{{now-2h\|ms}}` | epoch milliseconds. A JSON string that is only this token becomes a number |
| `{{now\|utc}}` | `YYYY-MM-DD HH:MM:SS` in UTC (ServiceM8 webhook `time`) |
| `{{now-30d\|local}}`, `{{now+1d\|date}}` | account-local timestamp or date (Australia/Melbourne) |
| `{{now\|rfc2822}}` | `Tue, 01 Dec 2026 10:00:00 +0000` (Twilio) |
| `{{sid}}`, `{{uuid}}` | 32 random hex characters, or a UUID; the same value everywhere in one payload |
| `{{tenant_id}}` | the tenant the fixture is sent for |
| `{{anything}}` | a value passed in `vars` (or a seed pack's `vars` / the seed request) |

## Seed packs

`POST /vendors/_admin/seed {"pack": "<name>", ...args}` (or a scenario `seed` step) loads a pack into the calling
tenant: the vendor records into the mocks and the business's own rows (consent, earlier opt-outs, campaign
state) into the app database, all dated relative to the tenant's demo clock. The packs are built from the
synthetic customer lists in [`fixtures/seed/`](../seed/README.md) by `fixtures/seed/packs.ts`, so the mocks and
the database always describe the same customers.

| Pack | Sets up |
|---|---|
| `stringybark-quotes` | The Stringybark customer list: stale ServiceM8 quotes 14-120 days old plus quotes outside that window, overdue annual services, a work order, and a normal week of bookings (about 60% booked). Each row is labelled with the eligibility gate it should hit. |
| `stringybark-busy-week` | The same list with enough bookings to cross the 85% capacity throttle. |
| `stringybark-completed-job` | One completed, invoiced and paid job (`args.phone`), its GHL contact and the open opportunity in Booked (scenario 5). |
| `quandong-recall` | Nothing for the mocks: the dental recall list arrives as a CSV upload. |

Tests that build a pack at their own as-of time can post the resolved records instead:
`{"servicem8": {...}, "ghl": {...}}`. JSON packs in `fixtures/seed/<name>.json` are still accepted for ad hoc
data (`vars`, vendor objects keyed by REST resource, and an optional `sql` file relative to `fixtures/`).
