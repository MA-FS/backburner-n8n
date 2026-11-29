# Access checklist: Stringybark Plumbing & Gas

> Fictional client. Send this after the scope is signed. Each line says what we need, the kind of credential,
> and who on your side can grant it. Vendor facts were checked against each vendor's documentation on
> 28 Nov 2026 (links below); anything we couldn't confirm is marked **confirm at kick-off**.

**How we handle access:** every credential goes into the agency's password manager and the n8n credential
store, never into email, chat or code. We ask for the narrowest scope that does the job, and we tell you
when to rotate or revoke at handover (HANDOVER.md).

## GoHighLevel (SMS, pipeline, calendar)

| Need | Credential | Who grants it | Notes |
|---|---|---|---|
| Read and write contacts, opportunities, conversations, calendar | **Private Integration token** for your sub-account, with only the scopes listed below | An agency admin (by default every agency admin can create one) | Created under Settings → Private Integrations. Shown once; stays valid until rotated or revoked. HighLevel recommends rotating every 90 days, and "rotate and expire later" gives a 7-day overlap |
| Inbound messages and missed calls (InboundMessage events) | Webhook from a **Marketplace app** (OAuth) installed on your sub-account | An agency admin approves the install | HighLevel's docs point webhook use cases to OAuth apps, not private integration tokens. OAuth access tokens last about 24 h; the refresh token rotates on every use. **Confirm at kick-off** whether you'd rather use a GHL Workflow webhook action instead |
| Two-way SMS | A **dedicated Australian mobile number (+614)** on LC Phone | Account owner (billing) | Alphanumeric sender IDs can't receive replies |
| Calendar and pipeline ids | The "Service" calendar and the "Jobs" pipeline with stages New, Qualified, Booked, Won, Lost | Office manager | We read the ids; no extra access |
| Location id and user ids | The sub-account's location id, and the GHL user id of each person tasks are assigned to (on call, office) | Office manager | Webhooks are only accepted for this location id; `assignedTo` takes a user id, never a name |
| Webhook public key | The Ed25519 public key GHL publishes for webhook signatures | Us (from GHL's docs) | Goes in the client config; the demo's fixture key is accepted only while `settings.webhook_sandbox` is on, and that stays off for a real client |

Scopes for the token: contacts (read, write), opportunities (read, write), conversations and messages
(read, write), calendars and events (read, write), users (read, to assign owners).

Sources: [Private Integrations (help centre)](https://help.gohighlevel.com/support/solutions/articles/155000003054-private-integrations-everything-you-need-to-know),
[Private Integration token](https://marketplace.gohighlevel.com/docs/Authorization/PrivateIntegrationsToken),
[Authorization overview](https://marketplace.gohighlevel.com/docs/Authorization/authorization_doc),
[OAuth 2.0](https://marketplace.gohighlevel.com/docs/Authorization/OAuth2.0).

## ServiceM8 (jobs, quotes, invoices)

| Need | Credential | Who grants it | Notes |
|---|---|---|---|
| Read quotes and jobs, read invoice totals, add job notes | **API key** (a private application; no developer account needed) | A ServiceM8 user with access to Settings → API Keys (**confirm at kick-off** which role is required) | Sent in the `X-API-Key` header |
| Job completed and paid events | **Webhook subscription** created through the API | We create it with the API key | Notifications are thin (the job id and changed fields), so we always re-fetch the job. ServiceM8 retries failed deliveries for up to 72 hours |

Sources: [Authentication](https://developer.servicem8.com/docs/authentication.md),
[Webhooks overview](https://developer.servicem8.com/docs/webhooks-overview.md).

## Your website form

| Need | Credential | Who grants it | Notes |
|---|---|---|---|
| Send new enquiries to the automation | The form's "send to webhook" setting pointed at the URL we give you | Whoever manages the website | No login needed by us |

## Email (quote follow-up, day 3)

| Need | Credential | Who grants it | Notes |
|---|---|---|---|
| Send plain-text follow-up emails from the office address | SMTP credentials or an app password for that mailbox | Whoever manages email | SPF and DKIM must include the sending service so follow-ups don't land in spam |

## Not needed for this engagement

Kept here so the same checklist works for the next client.

| System | Credential | Who grants it | Notes |
|---|---|---|---|
| Twilio (if SMS runs on Twilio instead of GHL) | **API key** (SID + secret); Twilio calls API keys the preferred way to authenticate | Twilio account owner | Inbound webhook signatures are checked with the **Auth Token** (or a webhook shared key), not the API key secret; webhooks are accepted only for this Account SID and the client's own number |
| HubSpot (if the CRM is HubSpot) | An app access token with only the CRM scopes needed | A HubSpot **super admin** | Legacy private apps can no longer be created as of 26 Oct 2026; new integrations use HubSpot's current developer platform. Webhook signatures (v3) use the app's client secret |
| Retell (voice agent) | Retell API key and the agent id | Retell account owner | Webhooks carry `x-retell-signature`, verified with the API key against the raw body, and are accepted only for this agent id |
| Website lead form | A shared secret the site signs form posts with | Whoever runs the website | Each post carries `x-backburner-signature`; tell us whether the form has an SMS opt-in tick-box (only then is a tick recorded as consent) |

Sources: [Twilio API keys](https://www.twilio.com/docs/iam/api-keys),
[Twilio webhook security](https://www.twilio.com/docs/usage/webhooks/webhooks-security),
[HubSpot private apps](https://developers.hubspot.com/docs/apps/legacy-apps/private-apps/overview.md),
[HubSpot request validation](https://developers.hubspot.com/docs/apps/legacy-apps/authentication/validating-requests.md),
[Retell webhooks](https://docs.retellai.com/features/webhook-overview.md).

## Sign-off

- [ ] GHL token created and shared through the password-manager link we send
- [ ] Marketplace app installed (or Workflow webhook agreed)
- [ ] +614 number live on LC Phone and tested
- [ ] ServiceM8 API key created
- [ ] Form webhook pointed at the URL we provide
- [ ] Email sending credentials shared
