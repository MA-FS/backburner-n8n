# Client-facing engagement templates

How an engagement runs, from the first call to handover, filled in for the fictional client "Stringybark
Plumbing & Gas". Figures are synthetic and match the demo: the price book, hours and limits are the ones
in the client's `client_config` row, and the results figures (50 stale quotes, 35 enrolled, 13 SMS sent in
the first run, 15 held back, first text at the carrier 0.2 to 0.6 seconds after the missed call) are the
ones the seeded demo run produces. `tests/console/client-docs.test.ts` keeps them in step.

| Document | Used when | Written for |
|---|---|---|
| [DISCOVERY-NOTES.md](DISCOVERY-NOTES.md) | After the 45-minute discovery call | The agency, shared with the owner |
| [SCOPE.md](SCOPE.md) | Within 24 hours of discovery: one page to sign | The owner |
| [ACCESS-CHECKLIST.md](ACCESS-CHECKLIST.md) | Straight after signing | The owner and whoever administers each system |
| [PROGRESS-UPDATES.md](PROGRESS-UPDATES.md) | Day 3, feedback, go-live, week 2, and when something breaks | The owner, by WhatsApp or SMS |
| [GO-LIVE.md](GO-LIVE.md) | Go-live day, with rollback | The agency |
| [ROI-REPORT.md](ROI-REPORT.md) | Day 30 | The owner |
| [../HANDOVER.md](../HANDOVER.md) | At go-live, kept up to date | The owner, the office, and the next builder |

A new client starts with `npm run new-client` (see [CONTRIBUTING.md](../../CONTRIBUTING.md)), which writes
the config row and a checklist that points back to these documents.
