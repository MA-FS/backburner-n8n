# Prompt packs

One Markdown file per versioned pack. `client_config.prompt_pack` picks the pack for a client (`plumbing@1`,
`dental@1`), so a new vertical is a new file plus a config row, not a new workflow.

| Pack | Used by | Templates |
|---|---|---|
| `plumbing@1` | `sub-agent-turn` for plumbing and gas clients | `system`, `opener_missed_call`, `canned_handoff`, `slot_offer`, `on_call_alert` |
| `dental@1` | `sub-agent-turn` for dental clinics (no clinical questions over SMS, books consults only) | same |
| `rewrite@1` | `sub-agent-turn`, at most once per turn, when a draft fails a post-check | `system`, `request` |
| `voice-summary@1` | `in-retell-call-analyzed`: transcript to CRM note and qualified fields | `system`, `request` |
| `platform-check@0` | the platform smoke test only | `system`, `canned_handoff` |

The reply classifier's prompt (`classify@1`, `campaign-reply-classify`) is not a pack: it is a short
instruction inside that workflow's Messages API request body, next to the JSON-schema output format it
belongs with.

## Format

Templates are separated by `<!-- template: <name> -->` lines; `{{name}}` placeholders are filled by
[`src/code-nodes/agent-prompt.ts`](../src/code-nodes/agent-prompt.ts) (business name, service area, price list,
hours, today's date and what is already known about the job). The `system` template's first line is
`prompt_version: <pack>`. The sandbox's replay gateway keys recordings on it, and the renderer refuses a pack
whose first line does not match its name.

The packs are synced into the workflow Code nodes that render them (`tests/workflows/code-node-sync.test.ts`
fails if a workflow carries a stale copy), and the eval harness reads these files directly, so the model sees
the same prompt in n8n and in `evals/`.

## Changing a pack

Wording that reaches the model is a new version: copy `plumbing@1.md` to `plumbing@2.md`, edit, re-record the
replay fixtures (`fixtures/llm/`) and the eval run (`evals/`), compare `evals/RESULTS.md`, then point the
client's `prompt_pack` at the new version. The old version stays until no client uses it.

## What the prompt does not have to do

Anything that must never go wrong is enforced in code around the model, not by asking nicely:

- **Before the model:** opt-out (carrier keywords and natural language), emergencies (the client's approved
  safety script plus an on-call page), autoresponders and loops, the turn cap, and conversations a person owns.
- **After the model:** offered times must come from a calendar tool result, prices from the price book; no
  free work or discounts, no claim to be human, no safety or medical advice, no clinical questions for dental,
  no markdown or links, at most two GSM-7 segments. One rewrite; if that fails too, or the agent hits its
  tool-call cap, a turn whose calendar lookup found free slots sends the pack's `slot_offer` with up to three of
  them (written from the calendar answer, not by the model), and any other turn gets the canned reply and a
  hand-off.
