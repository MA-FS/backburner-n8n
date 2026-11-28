# Backburner

**Takes leads off the back burner.** n8n SMS agents, reactivation campaigns and CRM sync for service
businesses, running end to end against faithful mocks of the real vendor APIs (GoHighLevel, ServiceM8,
Twilio, HubSpot, Retell).

> Status: under active development. A live interactive demo, the workflow canvases and a quickstart land here shortly.

## What it does

Demonstrated on fictional clients with synthetic data ("Saltbush Plumbing & Gas", "Wattle Street Dental"):

| Scenario | What happens |
|---|---|
| Missed call → booked job | Unanswered call → instant SMS → two-turn qualification → real calendar slot booked → CRM opportunity assigned. Replayed webhook does not double-book. |
| Emergency | "Burst pipe" or gas smell → fixed safety script + on-call escalation, never model-generated advice |
| Stale-quote reactivation | Unaccepted quotes → consent and capacity gates → throttled SMS + email sequence → replies classified → interested leads handed to the agent |
| Natural-language STOP | Caught before the model, suppresses every channel, cancels pending touches |
| Job completed → closed loop | Field-service job completed → CRM marked Won with the invoiced amount → check-in to the customer |
| Fault injection | Vendor 429/500 → retries with backoff → error workflow → incident |
| Double-text and prompt injection | Burst messages debounced into one turn; off-policy requests refused |
| Voice call analysed | Voice-agent transcript → summary and qualified fields in the CRM |

## Design principles

- **The n8n workflows are the product.** Routing, qualification, compliance gates, throttling and CRM
  mapping are visible on the canvas, not hidden in a service.
- **One path to a carrier.** Every SMS goes through a single sub-workflow that checks consent,
  suppression, sending window, encoding and segment count, and writes the ledger.
- **A template, not a one-off.** A new client is a config row plus credentials.
- **Australian compliance built in.** Spam Act consent and unsubscribe, sender identification, sending
  windows by state timezone, privacy-aware data handling.
- **Runs without accounts or keys.** Replay mode is the default; set `ANTHROPIC_API_KEY` for live model calls.

## Docs

- `docs/client/`: client-facing engagement templates (scope, access checklist, progress updates, ROI report)

## License

MIT for the code and workflows in this repository. n8n itself is pulled as the upstream image and is
licensed separately under its own license.
