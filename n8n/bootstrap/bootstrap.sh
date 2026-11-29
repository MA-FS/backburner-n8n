#!/bin/sh
# One-shot bootstrap, run by the `bootstrap` compose service before n8n starts (and as the Fly release
# command). Idempotent: safe on every `up`, cold or warm.
#   1. make this install's n8n editor login (once; kept in the n8nowner volume)
#   2. apply app-schema migrations (db/migrations) and the seeds to the `app` database
#   3. import credential stubs with fixed ids (secrets come from the environment, never from files)
#   4. import every workflow in /workflows with its fixed id
#   5. publish workflows in dependency order (manifest.json: sub-workflows before their callers)
# The n8n owner account is created by n8n itself at start-up from N8N_INSTANCE_OWNER_* variables.
set -eu
log() { printf '[bootstrap] %s\n' "$*"; }
start=$(date +%s)

# Rendered credentials carry secrets from the environment. Stage them, and the workflow copies, in a private
# directory that is removed however the script ends.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

node /bootstrap/owner-credential.mjs /home/node/.n8n

log "applying app migrations"
node /bootstrap/migrate.mjs /db/migrations

log "importing credential stubs"
node /bootstrap/render-credentials.mjs /bootstrap/credentials.json > "$work/credentials.json"
n8n import:credentials --input="$work/credentials.json"
rm -f "$work/credentials.json"

log "importing workflows"
mkdir "$work/workflows"
cp /workflows/*.json "$work/workflows/"
n8n import:workflow --separate --input="$work/workflows"

log "publishing workflows in dependency order"
node /bootstrap/publish.mjs /bootstrap/manifest.json "$work/workflows"

log "done in $(( $(date +%s) - start ))s"
