# Go-live checklist: Stringybark Plumbing & Gas

> Fictional client. Run top to bottom on go-live day. Inbound goes live first; the quote campaign 48 hours
> later, once inbound has run clean.

## The week before: compatibility checks

The workflows have run only against the vendor mocks. Run these against the client's real accounts (a GHL
test sub-account, a ServiceM8 test job) and record each result in [HANDOVER.md](../HANDOVER.md):

- [ ] GHL conversation lookups: `GET /conversations/search` and `GET /conversations/{id}/messages` answer
      with `Version: 2021-04-15`, the value `Find GHL conversation` and `Fetch GHL messages` in
      `sub-send-sms` send. GHL's current reference pages list `v3` only; if either lookup refuses
      `2021-04-15`, change those two nodes before go-live (they reconcile a send whose answer was lost).
- [ ] GHL send: `POST /conversations/messages` to a test contact succeeds, and to a contact with DND on is
      refused (the mock answers 400; the real status is unverified).
- [ ] GHL booking: booking a slot that was just taken is refused, and a second open opportunity for the same
      contact and pipeline is refused (both 400 in the mock, unverified).
- [ ] Every other row marked **unverified** in [INTEGRATIONS.md](../INTEGRATIONS.md) for the vendors this
      client uses: confirmed, or the workflow changed to match.

## The day before

- [ ] UAT signed (SCOPE.md, six checks).
- [ ] Price book, service area, safety scripts and the on-call mobile in the client's `client_config` row
      match what the owner approved in writing (diff against the signed copy).
- [ ] Production credentials in n8n: GHL token, ServiceM8 API key, SMTP. No test keys left in production.
- [ ] `client_config.settings.vendor_base_urls` point at the real hosts (`services.leadconnectorhq.com`,
      `api.servicem8.com`), not the sandbox.
- [ ] Webhook signing secrets are the client's real ones; a tampered test request is rejected (401).
- [ ] Every workflow has the error workflow set; the alert goes to the agency channel and the incident list.
- [ ] Execution data pruning is on (execution data holds customer messages).

## Go live: inbound (morning, office open)

- [ ] Publish the inbound workflows; point the GHL webhook (or Marketplace app) and the website form at the
      production URLs.
- [ ] Test from a team mobile: missed call → text back in under 60 s → books a real slot → opportunity at
      Booked with an owner and a task. Then cancel the test booking.
- [ ] Test "burst pipe": approved script to the customer, SMS to the on-call mobile, GHL task.
- [ ] Test "stop": contact suppressed on SMS and email; the ledger shows it.
- [ ] Send the go-live message to the owner (PROGRESS-UPDATES.md).
- [ ] Watch the trace for the first 10 real enquiries.

## Go live: quote campaign (48 hours later, a Tuesday)

- [ ] Dry run: enqueue only, no drain. Check the eligibility report: who is held back and why (consent age,
      opted out, active job, commercial).
- [ ] Spot-check 10 messages: sender name, the customer's first name, the quote, "Reply STOP to opt out".
- [ ] Turn on the drain. First batch inside 09:00 to 17:00 in each contact's timezone.
- [ ] Confirm the brakes: opt-out rate under 2.5%, next five business days under 85% booked.

## Rollback

Each step undoes on its own, in under five minutes:

| Problem | Do this |
|---|---|
| Sam replies badly | Deactivate `in-ghl-inbound-message`; the GHL inbox still works as before and the office replies by hand |
| Campaign misbehaves | Deactivate `campaign-outbox-drain`; pending touches stay in the outbox and go out when it is switched back on (each still passes the send-time checks) |
| Wrong CRM updates | Deactivate `sync-servicem8-job-completed`; re-run the affected jobs once fixed (updates are idempotent) |
| Vendor outage | Nothing: retries, then an incident and an alert. Re-send from the incident list when the vendor is back |

## First week

- [ ] Day 1, 3 and 7: read every handoff and every guard event; tune prompts or rules if needed.
- [ ] Day 7: first weekly update to the owner with numbers.
- [ ] Day 30: ROI-REPORT.md.
