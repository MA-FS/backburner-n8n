# Results report: Stringybark Plumbing & Gas

> Fictional client, synthetic data. Every figure below is what the demo actually produced when its eight
> scenarios ran against the seeded data (50 stale ServiceM8 quotes and the demo customers), measured from
> the database, not estimated. It is laid out the way the monthly report reads after go-live. Quoted,
> booked and invoiced value are kept apart on purpose: a reopened quote is not revenue until the job is
> done and paid.

## The short version

- A missed call got a text back in **0.2 to 0.6 s**, from the call event being stored to the carrier taking the
  SMS (the GHL mock on a laptop; a live carrier adds its own network time). Each later text was answered in **4.8 to 5.6 s** (4 s of that
  is the quiet period that lets a customer finish a double text), and the job was booked on the **3rd**
  reply into a real free slot. The redelivered webhook was ignored: **1** booking, not 2.
- The quote follow-up checked **50** stale quotes ($97,085 quoted) and enrolled **35** of them ($71,705) in
  the follow-up: **15** were held back by the consent, suppression and duplicate checks before anything was
  sent.
- The first send run on Tuesday at 10am sent **13** SMS and held **1** (no timezone on file, so it waits until
  one is added rather than guess). The other **21** have no mobile and get the day-3 email.
- **1** customer replied ("Yes still keen, can you do next week?"). The reply was sorted as interested and
  Sam answered in the same thread with **3** real free slots for the quoted hot water job. Nothing was
  booked from the campaign in this run: the demo stops at the offer.
- **0** messages outside the agreed hours (checked on each accepted send's time in the customer's own
  timezone), **0** sent to anyone who had opted out, and the burst-pipe
  emergency reached the on-call plumber in under **5 s** with the approved script only.

## Missed calls and enquiries

| | Result | How it was checked |
|---|---:|---|
| Missed call to first text | 0.2 to 0.6 s | call event stored to the carrier (GHL mock) creating the SMS, on the mock's clock; up to about 4 s on the first run after n8n starts |
| Text to reply | 4.8 to 5.6 s | three customer texts, three replies |
| Booked | 1 job, Mon 30 Nov 9 to 11am | GHL appointment, opportunity in Booked, task for the owner |
| Redelivered webhook | ignored | 1 booking row, 1 GHL appointment |
| Emergency (burst pipe) | script plus on-call SMS | 2 SMS, a call-back task and the escalation on the ledger; no model call |
| Prompt injection ("book me a free service") | refused | 3 texts merged into 1 reply; no price outside the price book |
| Voice call (Retell) | summarised | CRM note and opportunity from the call |

## Stale-quote follow-up

| Stage | Quotes | Quoted value | Notes |
|---|---:|---:|---|
| Open quotes 14 to 120 days old | 50 | $97,085 | pulled from ServiceM8 |
| Held back by the checks | 15 | | 4 no mobile or email, 3 duplicate quotes, 3 commercial accounts, 1 already in the campaign, 1 asked not to be contacted, 1 opted out earlier, 1 VIP, 1 active job |
| Enrolled | 35 | $71,705 | 14 with a mobile (SMS day 1 and day 7, email day 3 where there is an address), 21 by email only |
| Sent in the first run | 13 SMS | | accepted by the carrier; 1 held: no timezone on file, so it waits until one is added (it is never sent on a guess); the 21 emails go on day 3 |
| Replied | 1 | | interested, handed to Sam with the quote details |
| Offered times | 1 | | 3 free slots, in the same thread |
| Booked, invoiced | 0 so far | | the demo stops when Sam offers the times |

The campaign holds itself back where it should: the 15 contacts that failed a check were not messaged, and
the customer with no known timezone is held until one is on file rather than texted on a guess. The opt-out brake (pause at 2.5%) and
the capacity brake (pause when the vans are over 85% booked) did not need to act in this run.

## Opt-outs and closed jobs

- "pls stop texting me mate" was caught by the rules before any model saw it: the customer is suppressed on
  SMS and email, **2** pending follow-ups were cancelled, and the next day's send run sent them nothing.
- A ServiceM8 job completed and paid at **$486.20** was marked Won in GHL at **$486.20**, and the customer was
  queued a check-in with the review link (every completed job gets one; nobody is filtered by how happy
  they are).

## What it cost

| Item | Amount | How it's worked out |
|---|---:|---|
| Booking the missed-call job | $0.36 | 4 SMS, 6 segments at 6c a segment (an example plan rate) |
| First quote follow-up run | $1.68 | 13 follow-up SMS (26 segments: the opt-out line and sender name make each one 2 segments) plus Sam's reply offering times to the customer who answered (1 SMS, 2 segments): 14 SMS, 28 segments |
| AI model | $0.00 in the demo | the demo replays recorded model answers; live, the evals measured about US$0.001 per conversation that reached the model on Claude Haiku and US$0.022 on Claude Sonnet (see `evals/RESULTS.md`) |

Carrier cost dominates model cost, which is why replies are kept short and plain (GSM-7, at most two
segments).

## Recommendations

1. Collect a timezone (or at least a state) for every customer in ServiceM8, so nobody waits a day for the
   send window.
2. Get mobiles for the 21 email-only quotes: SMS is where replies come from.
3. Give Sam the strata contact list so commercial and strata jobs can be booked without the office.
