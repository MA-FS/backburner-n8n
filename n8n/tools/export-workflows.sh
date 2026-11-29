#!/usr/bin/env bash
# Exports workflows edited in the running n8n editor back into workflows/, normalised.
#   ./n8n/tools/export-workflows.sh                 # every workflow
#   ./n8n/tools/export-workflows.sh sub-send-sms    # one workflow
# Uses the same COMPOSE_PROJECT_NAME / PORT_OFFSET as scripts/stack.sh.
set -euo pipefail
cd "$(dirname "$0")/../.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
if [ $# -gt 0 ]; then
  for id in "$@"; do
    ./scripts/stack.sh exec -T n8n n8n export:workflow --id="$id" --output="/tmp/export-$id.json" >/dev/null
    ./scripts/stack.sh cp "n8n:/tmp/export-$id.json" "$tmp/$id.json" >/dev/null
  done
else
  ./scripts/stack.sh exec -T n8n sh -c 'rm -rf /tmp/export && n8n export:workflow --all --separate --output=/tmp/export/' >/dev/null
  ./scripts/stack.sh cp n8n:/tmp/export/. "$tmp/" >/dev/null
fi
# --separate names files by id; copy each over its committed counterpart, then normalise.
for f in "$tmp"/*.json; do
  id=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).id)' "$f")
  cp "$f" "workflows/$id.json"
  echo "exported $id"
done
npx --no-install tsx n8n/tools/normalise-workflows.ts
npx --no-install tsx n8n/tools/sync-code-nodes.ts --check || {
  echo "A library block was edited in the editor. Move the change into src/code-nodes and run npm run code-nodes:sync." >&2
  exit 1
}
