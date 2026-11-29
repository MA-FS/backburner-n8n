# Handover: Stringybark Plumbing & Gas

> Fictional client. This is the document the owner and office keep after go-live: what is running, how to
> change the everyday things, what to watch, and how to switch it all off. The technical half at the end is
> for whoever maintains the workflows next.

## What's running

| What | Where it lives | What it does |
|---|---|---|
| Sam, the SMS assistant | n8n: `in-ghl-inbound-message`, `in-missed-call`, `in-lead-form`, `sub-agent-turn` | Texts back missed calls and web enquiries, qualifies, books real slots, hands off to the office |
| Emergency escalation | inside `sub-agent-turn`, before the AI | Approved safety message to the customer, SMS and GHL task to the on-call plumber |
| Quote follow-up | `campaign-reactivation-enqueue`, `campaign-outbox-drain`, `campaign-reply-classify` | Three polite touches to stale quotes, Tue to Thu 09:00 to 17:00, replies sorted automatically |
| Closed loop | `sync-servicem8-job-completed` | Paid ServiceM8 job → GHL opportunity Won with the invoiced amount → check-in and review link |
| Safety net | `ops-error-handler` | Any failure raises an alert and an incident; nothing fails silently |

Everything Sam sends goes through one workflow, `sub-send-sms`, which checks consent, opt-outs, sending
hours and length, and writes the compliance ledger.

## Changing the everyday things

All of these live in one row of settings for your business (`client_config`). Message us the change; it
takes effect on the next message, with no workflow edits.

| Change | Field | Example |
|---|---|---|
| Who's on call this week | `on_call.name`, `on_call.mobile` | Dan, 0491 570 313 |
| A price | `price_book` | Call-out and first 30 minutes, $129 |
| Suburbs you cover | `service_area` | add Reservoir, 3073 |
| Safety wording | `on_call.safety_scripts` | the burst pipe message, word for word |
| Sending hours | `hours` | replies 08:00 to 20:00; campaigns Tue to Thu 09:00 to 17:00 |
| Campaign brakes | `limits` | 2 marketing messages a week; pause above 2.5% opt-outs or 85% booked |

**Pausing things yourself:** in n8n, switch a workflow to inactive. Deactivating `in-ghl-inbound-message`
stops Sam (your GHL inbox keeps working as before); deactivating `campaign-outbox-drain` pauses the
campaign with nothing lost. GO-LIVE.md has the full rollback table.

## What to watch

- **Hand-offs** arrive as GHL tasks assigned to the office. Aim to pick them up within the business day.
- **Incidents** (vendor outages, expired tokens) alert the agency first. You'll hear from us if anything
  needs you.
- **Weekly numbers**: enquiries, first reply time, bookings, campaign replies, opt-outs. Sent every Monday
  for the first month, then monthly with the ROI report.

## Credentials and when to rotate them

| Credential | Owner | Rotate |
|---|---|---|
| GHL Private Integration token | Your agency admin | Every 90 days (HighLevel's recommendation); immediately if anyone with access leaves |
| ServiceM8 API key | ServiceM8 account owner | Yearly, or when staff with access leave |
| Email sending credentials | Whoever manages email | Yearly |
| AI model API key | The agency | Managed by us; spend capped per month |

Revoking any of them stops the related automation straight away, which is also the fastest off switch.

## Your data

- **What leaves Australia:** the text of SMS conversations goes to the AI model provider to draft replies
  (Privacy Act, APP 8), with the customer's first name and the job details Sam has collected (job type,
  suburb, preferred time). Phone numbers, street addresses, payment details and ServiceM8 job notes from your
  records are not sent. Your privacy policy says so (wording supplied at kick-off).
- **What is kept, and for how long:** messages, consent and opt-out history, and the compliance ledger stay
  in the app database for the life of the engagement. n8n execution logs, which also contain message text,
  are deleted automatically after 72 hours.
- **Opt-outs are permanent** and apply to SMS and email. They are kept even after other data is deleted,
  so nobody is contacted again by mistake.

## Ending the engagement

1. We deactivate every workflow for your business and confirm in writing.
2. You revoke the GHL token, the ServiceM8 API key and the email credentials (and uninstall the Marketplace
   app, if used).
3. We export what you want to keep (conversations, bookings, consent and opt-out records) as CSV.
4. We delete your data from the app database and n8n within 30 days and confirm in writing (APP 11). The
   opt-out list is handed to you, so your next provider can honour it.

## For the next builder

- Start with `README.md`, then `docs/ARCHITECTURE.md` and `workflows/workflows.md` (every workflow, its
  webhook path and sub-workflow inputs and outputs).
- This client is one `client_config` row: `client_id = 'stringybark-plumbing'`, GHL for SMS and CRM,
  ServiceM8 for jobs, prompt pack `plumbing@1`. A new client is `npm run new-client` plus credentials.
- Run the whole stack locally with `docker compose up`; the eight scenarios in the demo console replay
  this client's key flows end to end without touching real accounts.
- Never edit production workflows in place: change the JSON in the repo, run the tests and lint, then
  re-import (CONTRIBUTING.md).
