# Backburner: repo conventions

- **n8n first.** Business logic (routing, qualification, compliance gates, throttling, CRM mapping, error
  routing) lives in n8n workflows. Code nodes hold small pure functions only; their source lives in
  `src/code-nodes/` with unit tests and is synced into the workflow JSON.
- **One workflow per file** in `workflows/`, with fixed ids and sanitised exports (no `pinData`,
  `versionId` or instance metadata). Nodes are named for what they do, laid out left to right, with a
  sticky note per stage. Every workflow sets `settings.errorWorkflow` to `ops-error-handler`.
- **Only `sub-send-sms` talks to an SMS carrier.** CI fails any other workflow that calls a messaging
  endpoint.
- **Vendor mocks follow the published APIs.** Each route cites its documentation URL; differences are
  listed in `docs/INTEGRATIONS.md`.
- **Synthetic data only.** Fictional businesses, people and figures; phone numbers come from ACMA's
  fictitious ranges.
- **Replay by default.** Tests and CI never need an API key. Live model calls need `ANTHROPIC_API_KEY`.
- New client: run the `new-client` command (`.claude/commands/new-client.md`).
