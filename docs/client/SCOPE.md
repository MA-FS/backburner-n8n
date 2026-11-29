# Scope: Stringybark Plumbing & Gas, SMS agent and quote follow-up

> Fictional client, synthetic figures. One page, written to be signed.

## Outcomes

| # | Outcome | How we'll know |
|---|---|---|
| 1 | Missed calls and web enquiries get a text back, day or night | First reply in under 60 seconds (target 10 s) on 95% of enquiries |
| 2 | Sam qualifies and books into real free slots in GHL | Booked jobs appear in the GHL calendar and the "Jobs" pipeline at **Booked**, with an owner and a task |
| 3 | Emergencies reach the on-call plumber in seconds, with a fixed safety message to the customer | Every burst pipe, gas smell or sewage message triggers the on-call SMS and a GHL task; the AI is not asked |
| 4 | Stale quotes (14 to 120 days) and overdue annual services are followed up, politely and legally | Quoted pipeline reopened and jobs booked from the campaign, reported at 30 days |
| 5 | Completed, paid ServiceM8 jobs close the loop | GHL opportunity at **Won** with the invoiced amount; a check-in and review link to every customer |

## Guardrails Sam works within

- **Quoting:** only prices from the price book: call-out **$129** fixed; hot water service from **$220**,
  blocked drain from **$260**, tap washer or cartridge from **$159**. No discounts, no free work, no promises
  of arrival times that the calendar doesn't show.
- **Honesty:** Sam says it is an automated assistant if asked; a draft that claims to be a person is refused
  before it is sent.
- **Length:** plain characters only (GSM-7), at most two SMS segments per message.
- **Safety:** emergency keywords are caught before the AI. The customer gets the owner-approved script; the
  on-call plumber gets an SMS. Safety advice comes only from that script: a draft from Sam that gives any is
  refused before it is sent.
- **Contact rules:** conversational replies any day 08:00 to 20:00; campaign messages Tuesday to Thursday
  09:00 to 17:00 in the customer's timezone; no more than **2** marketing messages per person per week;
  every campaign message says "Reply STOP to opt out", and any opt-out in any wording is applied instantly
  on SMS and email.
- **Automatic brakes:** the campaign pauses if opt-outs pass **2.5%** of sends, or if the next five business
  days are more than **85%** booked.

## Handover triggers (Sam stops and creates a GHL task for the office)

The customer asks for a person; a complaint; a commercial or strata job; anything outside the service area;
a price question the price book can't answer; Sam can't book after **8** turns; any reply that fails a safety
or pricing check twice.

## Prerequisites (client)

1. A **dedicated Australian mobile number (+614)** on GHL LC Phone for two-way SMS. Alphanumeric sender IDs
   can't receive replies and are not used.
2. Access per ACCESS-CHECKLIST.md (GHL, ServiceM8).
3. Price book, service-area suburbs, safety scripts and the on-call roster, approved in writing.
4. Privacy policy updated to mention SMS automation and offshore AI processing (we supply wording).

## Out of scope

Voice agents and call answering; changes to the website beyond the existing form; HubSpot or other CRMs;
paid ads; review responses; payments and invoicing changes in ServiceM8; staff training beyond one
30-minute handover call.

## Timeline

| When | What |
|---|---|
| Day 1 | Kick-off, access confirmed, config pack drafted |
| Day 3 | Test link: you text Sam on a test number and try to break it |
| Day 5 | Your feedback in; prompts, scripts and rules adjusted |
| Day 8 | UAT: we run the scenarios below with you on the live accounts in test mode |
| Day 10 | Go live (inbound first, campaign 48 hours later) |
| Day 40 | 30-day results report and review call |

## Acceptance (UAT sign-off)

Live is approved when each of these passes once, with you watching:

- [ ] A missed call gets a text back within 60 seconds and books a real slot; a redelivered webhook does not
      double-book.
- [ ] "Burst pipe" and "smell gas" messages send the approved script and alert the on-call mobile.
- [ ] "pls stop texting me" opts the contact out of SMS and email and cancels anything scheduled.
- [ ] A campaign message outside Tuesday to Thursday 09:00 to 17:00 is held, not sent.
- [ ] A completed, paid ServiceM8 job marks the GHL opportunity Won with the invoiced amount.
- [ ] A provider outage produces an alert and an incident, and nothing is silently lost.

Signed for Stringybark Plumbing & Gas: ____________________  Date: __________

Signed for the agency: ____________________  Date: __________
