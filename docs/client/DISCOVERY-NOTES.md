# Discovery notes: Stringybark Plumbing & Gas

> Fictional client, synthetic figures. This is the template filled in for the demo engagement.

**Call:** 45 minutes, video. **With:** the owner (runs the business, signs off spend) and the office manager
(lives in GoHighLevel and ServiceM8 all day). **Goal of the call:** find where leads leak, agree what "fixed"
looks like in numbers, and leave with a scope we can quote.

## The business in one paragraph

Six vans across Melbourne's inner north (Brunswick, Coburg, Northcote, Thornbury, Preston, Fitzroy North).
About $2.4M a year, mostly hot water, blocked drains, leaks and gas fitting. Jobs, quotes and invoices live in
**ServiceM8**. Leads, SMS and the pipeline live in **GoHighLevel** (GHL). One office manager, one on-call
plumber rostered after hours.

## Where the money leaks

| Leak | What they said | What it costs them (their estimate) |
|---|---|---|
| Missed calls | "If the boys are on the tools, nobody answers. People ring the next plumber on Google." | 15 to 20 missed calls a week, maybe 1 in 3 was a real job |
| Slow replies to web enquiries | "The form goes to an inbox I check at lunch." | Same-day jobs lost to whoever replied first |
| Quotes that go quiet | "We quote, they say they'll think about it, we never chase." | About 50 open quotes older than two weeks at any time |
| Annual services | "Hot water services are due every year. We don't remind anyone." | Repeat work that walks to whoever turns up first |
| Reviews | "We ask the happy ones when we remember." | A thin Google profile next to competitors |

## What "fixed" looks like (agreed on the call)

1. Every missed call and web enquiry gets a text back **within a minute**, day or night, from "Sam from
   Stringybark", who is clearly automated.
2. Sam qualifies (job type, suburb, urgency, owner or tenant, preferred time) and **books into real free
   slots** in the GHL calendar. Anything it can't handle goes to the office as a GHL task.
3. **Emergencies do not wait for the AI**: burst pipes, gas smells and sewage get a fixed, approved safety
   message and an SMS to the on-call plumber within seconds.
4. Stale quotes (14 to 120 days old) get a short, polite three-touch follow-up: SMS, then a plain email,
   then a last SMS. Replies are sorted automatically, and the keen ones go straight to Sam to book.
5. When a job is completed and paid in ServiceM8, the GHL opportunity is marked **Won with the invoiced
   amount**, and **every** customer gets a check-in with a review link.
6. A 30-day report: quoted pipeline reopened, jobs booked, invoiced value, and what it all cost.

## Rules the owner cares about

- **Prices:** Sam may only quote from the price book. Call-out and first 30 minutes is **$129**; everything
  else is a "from" price (hot water service from **$220**, blocked drain from **$260**, tap washer or
  cartridge from **$159**). No discounts, no promises outside the book.
- **Tone:** "Sounds like Jess in the office, not a call centre." Short, local, no American phrasing, no emoji.
- **Hours:** replies to people who contacted us any day 08:00 to 20:00. Follow-ups to old quotes only Tuesday
  to Thursday, 09:00 to 17:00, in the customer's own timezone.
- **Never pester:** at most two marketing messages a week to anyone, and "stop" in any wording ends it
  everywhere, instantly.
- **Don't flood the vans:** if the next five business days are more than 85% booked, pause the old-quote
  campaign until there's room.
- **Reviews:** ask everyone, not just the happy ones (review gating breaks Google's rules).

## Systems and access (detail in ACCESS-CHECKLIST.md)

- GHL: one sub-account, the "Service" calendar, a "Jobs" pipeline. Two-way SMS needs a dedicated Australian
  mobile number (+614) on the account; an alphanumeric sender ID cannot receive replies.
- ServiceM8: owner account; quotes are jobs with status Quote.
- No website changes needed: the existing form posts to a webhook.

## Risks and unknowns

| Item | Plan |
|---|---|
| Consent for old quotes is mostly inferred (they asked for a quote) | Only contact quotes under 180 days old, and services under 18 months; older ones are held back unless there is express consent |
| Customer texts go to an offshore AI model (Privacy Act, APP 8) | Send the conversation, the first name and the job details Sam collects, never phone numbers, street addresses or payment details from the records; say so in the privacy policy; retention limits in HANDOVER.md |
| The on-call roster changes weekly | On-call mobile lives in one config field the office can update |
| GHL webhooks occasionally redeliver | Every inbound event is deduplicated before anything runs |

## Next steps

- [ ] We send the one-page scope (SCOPE.md) within 24 hours.
- [ ] They grant access per ACCESS-CHECKLIST.md.
- [ ] Kick-off as soon as the +614 number is live on GHL.
