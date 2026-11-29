# Compliance

How Backburner handles Australian marketing, telemarketing, privacy and review rules, and where each rule is
enforced in the workflows. This is an engineering document, not legal advice: every client signs off their own
consent basis, copy and windows before go-live (see `docs/client/`).

**Sources.** Each claim below links the primary source it was checked against on **28 November 2026**:

- ✅ **checked**: read on the source page itself.
- 🔎 **checked via search index**: the regulator's site refuses automated reads (OAIC, ACCC). The claim was
  confirmed from the regulator's own indexed pages; re-read the page before relying on it.
- ⚠️ **not verified**: our policy or our interpretation, not a statement of the law.

## At a glance

| Rule | What Backburner does | Where |
|---|---|---|
| Consent before commercial messages | Consent evidence per contact and channel; express consent unless the client records an inferred basis for the campaign; eligibility gates on basis and age, re-checked at send time | `campaign-reactivation-enqueue` "Apply eligibility gates", `campaign-outbox-drain` "Apply send gates" |
| Sender identification | Every touch names the business and comes from its dedicated number; emails carry name, phone and ABN when set | `campaign-outbox-drain` "Render message" |
| Functional unsubscribe | "Reply STOP to opt out" on every touch; natural-language opt-outs caught by rules before any model; applied on arrival on every channel, and serialised against sends | inbound webhooks "Apply opt-out at intake", `campaign-reply-classify` "Check opt-out rules", `sub-send-sms` "Begin dispatch" |
| Quiet hours | Client policy, in the recipient's timezone (DST-aware); unknown timezone holds | `campaign-outbox-drain` "Apply send gates" |
| Telemarketing (voice) | Calling hours and DNCR wash documented for the voice adapter | below |
| Sender ID Register | Two-way agents use a dedicated mobile number, not an alphanumeric sender ID | below |
| Privacy Act | Data minimisation to the model, per-tenant deletion, automated-decision disclosure | below |
| Reviews | Every completed, paid job gets the same check-in; no satisfaction filter | `sync-servicem8-job-completed` "Queue check-in" |

## Spam Act 2003

### Consent

- Commercial electronic messages (SMS and email) need the recipient's consent, which is either **express** or
  **inferred** (Spam Act s 16 and Schedule 2). ✅
  [legislation.gov.au, C2004A01214](https://www.legislation.gov.au/C2004A01214/latest/text) ·
  [ACMA: Avoid sending spam](https://www.acma.gov.au/avoid-sending-spam)
- The sender has to prove consent, and ACMA says to keep a record of who gave it, when and how. ✅
  [ACMA](https://www.acma.gov.au/avoid-sending-spam)
- ACMA describes inferred consent as applying where the person "has knowingly and directly given their address
  and it is reasonable to believe they would expect to receive marketing", usually a "provable, ongoing
  relationship", and says it "does not cover sending messages after someone has just bought something from
  your business". It also says inferred consent "is not as reliable as getting someone's express consent". ✅
  [ACMA](https://www.acma.gov.au/avoid-sending-spam)
- You cannot send an electronic message to ask for consent. ✅ [ACMA](https://www.acma.gov.au/avoid-sending-spam)

**What Backburner does**

- `consent_events` is an append-only history per contact and channel (`express`, `inferred`, `withdrawn`), with
  the source and the date. Each consent change is also written to the `ledger`.
- A quote request or a completed job is recorded as **inferred** evidence dated to that record. A client export
  (the dental recall CSV) can carry express consent or a withdrawal, which is recorded as given.
- Eligibility treats the bases differently. **Express** consent does not decay. **Inferred** consent decays
  after `limits.inferred_consent_max_age_days`: 180 days after a quote and 548 days (18 months) after a
  service by default. A **withdrawal** is final unless there is newer express consent.
- **Campaigns use express consent by default.** Inferred consent counts for a campaign only when the client's
  config says so and records the basis: `settings.campaigns.<campaign>.allow_inferred_consent = true` together
  with `inferred_consent_basis` (for example "quote requested in the last 180 days, customer told the quote
  would be followed up"). Without both, a contact whose only consent is inferred is not enrolled, and a touch
  already queued is cancelled at send time (`consent_express_required`). `require_express_consent = true`
  forces express consent even where inferred is allowed. Given ACMA's guidance above, **we recommend express
  consent for any ongoing campaign**: a "keep me posted about this quote and service reminders" tick-box on the
  quote form or job sheet. ⚠️ Which basis a client relies on is the client's decision, made at discovery and
  written into its config.
- **Demo setting.** The fictional demo clients allow inferred consent for their campaigns (labelled "Demo
  setting" in `db/seed/10-clients.sql`) so the consent-age gate can be seen working on synthetic quotes and
  jobs. It is not a recommendation.
- Web forms: a lead form may record express consent only if it is registered with an opt-in checkbox
  (`settings.lead_forms.<form_id>.consent = "express_checkbox"`), and the form post is signed by the client's
  site. Anything else the form asserts about consent is ignored.
- Consent is checked twice: when the contact is enrolled, and again in the drain just before each touch.

### Sender identification

- Every commercial message must identify the individual or organisation that authorised it and include
  accurate contact details (Spam Act s 17). ✅
  [legislation.gov.au](https://www.legislation.gov.au/C2004A01214/latest/text)
- ACMA: identify your name or business name and include correct contact details; when someone sends on your
  behalf, use the correct legal name of the business, or your name and ABN; the information must stay correct
  for at least 30 days after sending. ✅ [ACMA](https://www.acma.gov.au/avoid-sending-spam)

**What Backburner does.** Every template names `sender_name` and the agent ("Sam here, the automated assistant
at Stringybark Plumbing"). SMS comes from the client's own two-way mobile number, which the customer can reply
to or call. Email footers carry `settings.legal_name` (falling back to the display name), `settings.abn` when
set, and the phone number. ⚠️ For production, set `legal_name` and `abn` on every client row. The demo clients
are fictional, so they have no ABN.

### Unsubscribe

- Every commercial message must contain a functional unsubscribe facility (Spam Act s 18). Withdrawal takes
  effect within five working days (Schedule 2, clause 6). ✅
  [legislation.gov.au](https://www.legislation.gov.au/C2004A01214/latest/text)
- ACMA: the unsubscribe option must be clearly presented and honoured within five working days. It must not
  cost a fee or more than the usual cost of using the address, must work for at least 30 days, and must not
  require extra personal information, a login or a new account. "Reply STOP" is ACMA's own SMS example. ACMA
  also warns that alphanumeric SMS headers generally cannot receive replies. ✅
  [ACMA](https://www.acma.gov.au/avoid-sending-spam)

**What Backburner does**

- Every SMS touch ends "Reply STOP to opt out"; emails say to reply "unsubscribe" or text STOP. Unit tests check
  every template (`tests/campaigns/rules-and-copy.test.ts`).
- Opt-outs are applied **at once**, not within five days. Carrier keywords (STOP, UNSUBSCRIBE, ...) and
  plain-English requests ("pls stop texting me mate", "don't text me again", "remove my number") are caught by
  deterministic rules **before any model call**. One transaction then does all of the following: suppresses
  the contact on every channel, records the withdrawal of consent, cancels every pending touch (including one
  already in flight) and closes the enrolment, all on the ledger (scenario 4).
- The opt-out is applied **when the message arrives**, before the webhook is acknowledged and independently
  of the conversation turn (`in-ghl-inbound-message` / `in-twilio-inbound-sms` "Apply opt-out at intake"), so
  a crash after the acknowledgement does not undo it (a crash before it means the vendor redelivers).
- No send is authorised after an opt-out is stored. Immediately before every carrier or SMTP attempt, retries
  included, the sender takes a per-contact lock and re-reads suppression, consent and the outbox lease ("Begin
  dispatch"); every opt-out takes the same lock and waits for any attempt to that contact already in flight,
  up to that attempt's 25 s deadline. What this does not cover: a request already on the wire can still be
  accepted by the provider after the wait (SMTP in particular sets no upper bound on its answer). Such a send
  is recorded next to the cancellation.
- ⚠️ **Email replies.** The demo has no inbound mailbox: Mailpit catches outbound mail only. In production,
  route the reply-to address into `campaign-reply-classify` (or add a one-click unsubscribe link) before turning
  on email touches.

### Sending hours

⚠️ Neither the sections of the Act reviewed above nor ACMA's spam guidance set hours for commercial SMS or
email. Backburner's windows are **client policy**: reactivation Tue-Thu 09:00-17:00, conversational replies
08:00-20:00. Both are evaluated in the **recipient's** timezone, taken from their state (Queensland has no
daylight saving; Broken Hill keeps South Australian time). A contact whose timezone is unknown is held, not
guessed. Tests pin the clock either side of every boundary and across both daylight-saving changes
(`tests/campaigns/send-window.test.ts`).

### Unit economics guards (not law)

- GSM-7 copy, two SMS segments at most, checked in tests.
- At most **2 marketing touches per contact per rolling week** (`limits.marketing_touches_per_week`, 1 for the
  dental client), counting touches in the same batch.
- **Opt-out circuit breaker**: a campaign pauses if more than 2.5% of the contacts it has touched opt out (at
  least 20 touched; `limits.optout_circuit_breaker_rate`, `limits.optout_circuit_breaker_min_sample`).
- **Capacity throttle**: reactivation pauses when the next five business days are more than 85% booked in
  ServiceM8 (`limits.capacity_pause_utilisation`). There is no point reopening quotes nobody can attend.

## SMS Sender ID Register

- **From 1 July 2026**, branded (alphanumeric) sender IDs must be registered through the telco or message
  provider. Unregistered ones are replaced with "Unverified" and grouped with other unverified messages. ✅
  [ACMA: SMS Sender ID Register](https://www.acma.gov.au/sms-sender-id-register) · [ACMA: Sending text
  messages with your business
  name](https://www.acma.gov.au/sending-text-messages-your-business-or-organisation-name)
- "If you don't use a sender ID, or you send messages from a phone number, you don't need to do anything." ✅
  [ACMA](https://www.acma.gov.au/sending-text-messages-your-business-or-organisation-name)

**What Backburner does.** Two-way agents need replies, and alphanumeric IDs cannot receive them, so every
client sends from a dedicated +614 mobile number (`client_config.sms_number`). If a client also sends one-way
branded notices, register that sender ID before using it.

⚠️ US numbers are a separate regime: A2P 10DLC registration with The Campaign Registry before sending
application-to-person SMS on US long codes. This is not verified here; the demo is Australia-only.

## Telemarketing (voice adapter)

These rules apply only if a client turns on outbound calling. The Retell integration in the demo handles
inbound calls only.

- Numbers on the Do Not Call Register for 30 days can only be called with consent or by an exempt organisation.
  ✅ [ACMA: Do Not Call Register](https://www.acma.gov.au/do-not-call-register)
- Telemarketing calls are allowed **9am-8pm Monday to Friday** and **9am-5pm Saturday**, **not on Sunday** and
  not on national public holidays. Callers must give their name and employer (and the client they call for),
  say why they are calling, end the call when asked, and show a caller ID with a return number. ✅ [ACMA: Say
  no to telemarketers](https://www.acma.gov.au/say-no-to-telemarketers)
- ⚠️ These obligations come from the Do Not Call Register Act 2006 and the Telecommunications (Telemarketing and
  Research Calls) Industry Standard 2017. The rules above were checked on ACMA's summary page, not in the
  instruments themselves.
- ⚠️ **AI disclosure.** A voice agent that let a caller believe they were speaking to a person could be
  misleading conduct under the Australian Consumer Law (s 18). Backburner's prompts tell the agents to say
  they are automated, and the reply checks refuse a draft that claims to be a person. This is our
  interpretation, not a cited rule.

## Privacy Act 1988 and the APPs

- **Health service providers.** The small business exemption (turnover of $3 million or less, s 6D) does not
  cover an organisation that provides a health service and holds health information (s 6D(4)(b)). The OAIC
  says the Act applies to organisations that provide a health service regardless of turnover. 🔎 [Privacy Act,
  C2026C00227](https://www.legislation.gov.au/C2004A03712/latest/text) (s 6D heading checked) · [OAIC APP
  guidelines, Chapter
  B](https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-b-key-concepts)
  - This is why the dental pack is stricter. Sam is told not to ask for or repeat clinical detail by SMS (the
    reply checks refuse a draft that asks), recall copy
    says only "check-up and clean", and tests check the copy (`rules-and-copy.test.ts`).
- **APP 8: cross-border disclosure.** Sending personal information to an overseas recipient (here, customer
  message text to a model provider) is generally a disclosure. The entity must take reasonable steps (usually
  an enforceable contract) and, under s 16C, can be accountable for what the recipient does with it. 🔎 [OAIC
  APP guidelines, Chapter
  8](https://www.oaic.gov.au/privacy/australian-privacy-principles/australian-privacy-principles-guidelines/chapter-8-app-8-cross-border-disclosure-of-personal-information)
  · [OAIC: Sending personal information
  overseas](https://www.oaic.gov.au/privacy/privacy-guidance-for-organisations-and-government-agencies/handling-personal-information/sending-personal-information-overseas)
  - **Minimisation.** The classifier sees one reply and the business name and trade, nothing else: no name,
    number or history. The agent sees the conversation it is answering, the customer's first name when it is
    known, and the job details collected so far (job type, suburb, urgency, owner or tenant, preferred time).
    Nothing else from the contact record is sent (no phone number, street address or payment detail); what the
    customer writes is sent as written. Every model call goes through one gateway, which
    records model, tokens and cost in `llm_calls`, never message text. Outside hosted mode it also keeps the
    last 25 request bodies in memory for debugging; hosted mode switches that off.
  - ⚠️ Each client must name the provider, the processing region and the retention terms in their privacy
    policy and contract. Confirm the model provider's current data-retention and region options at go-live.
- **APP 11: security and deletion.** Every row of customer data carries `tenant_id` and cascades from
  `tenants`, so deleting a client's tenant removes their contacts, conversations, outbox, ledger and trace in
  one statement. The model-spend ledger (`llm_calls`, no message text) is kept for the daily cap. n8n prunes
  execution data, which holds message content, after `EXECUTIONS_DATA_MAX_AGE` (72 hours in `compose.yaml`,
  24 on the hosted demo).
  Credentials live in n8n's encrypted credential store, never in workflow JSON. ⚠️ The deletion design is ours;
  APP 11's wording was not re-read for this document.
- **Automated decisions (APP 1.7-1.9).** From **10 December 2026**, an APP entity's privacy policy must say
  when a computer program makes, or does something substantially and directly related to making, a decision
  that could reasonably be expected to significantly affect an individual's rights or interests using their
  personal information (Privacy and Other Legislation Amendment Act 2024, Schedule 1 Part 15). ✅ Commencement
  and text read in the Act: [legislation.gov.au,
  C2024A00128](https://www.legislation.gov.au/C2024A00128/asmade/2024-12-10/text/original/epub/OEBPS/document_1/document_1.html)
  - Backburner's automated steps are classifying a reply, choosing which follow-ups a contact receives, and the
    agent offering booking slots. ⚠️ Whether any of these "significantly affects" someone is a judgement for each
    client, who needs a privacy-policy paragraph describing them. Every one of these decisions is traceable in
    `events` and `ledger`, so the paragraph can be written from what the system actually does.

## Reviews

- Google does not allow businesses to "discourage or prohibit negative reviews, or selectively solicit
  positive reviews from customers", or to offer incentives for reviews. ✅ [Google Maps user-contributed
  content policy](https://support.google.com/contributionpolicy/answer/7400114?hl=en)
- The ACCC has flagged "review gating" in its online reviews sweep: asking customers whether their experience
  was positive or negative, sending only the happy ones to post a review and routing the rest privately. Its
  business guidance says selectively removing or hiding negative reviews may mislead consumers. 🔎 [ACCC:
  Online reviews and testimonials
  sweep](https://www.accc.gov.au/about-us/publications/online-reviews-and-testimonials) · [ACCC: Managing
  online
  reviews](https://www.accc.gov.au/business/advertising-promoting-your-business/managing-online-reviews)

**What Backburner does.** When ServiceM8 shows a job completed and paid in full, the customer always gets the
same check-in: thanks, the review link, and an invitation to reply privately if anything was not right. The
private reply is offered **as well as** the review link, never instead of it. There is no satisfaction question
in front of the link and no incentive. A suppressed customer gets nothing (the job is still marked Won in the
CRM). Each request is on the ledger with `gated: false` (scenario 5).

## Go-live checklist (compliance items)

1. Choose the consent basis per campaign; switch on `require_express_consent` where the basis is not provably
   inferred, and add the tick-box to quote forms and job sheets.
2. Set `legal_name` and `abn` in `client_config.settings`.
3. Route email replies (or a one-click unsubscribe) into opt-out handling before enabling email touches.
4. Confirm the sending number is a dedicated mobile, or register any branded sender ID.
5. Publish the privacy-policy wording for cross-border disclosure and automated decisions.
6. Agree the windows, weekly cap, circuit breaker and capacity threshold with the client, in writing.
