#!/usr/bin/env bash
# End-to-end run on a real stack, the same locally and in CI:
#   1. cold boot on empty volumes (zero clicks, no API key, replay mode)
#   2. platform smoke (a signed GHL intake and one replayed agent turn, so those workflows have run once
#      before the scenarios); the eight scenarios through the console, eight visitors at once (first straight
#      after boot for their outcomes, late by no more than a first-run allowance, then on fresh tenants for
#      their deadlines); console isolation; the shared sub-workflow checks (against a recording vendor stub);
#      the campaign and sync suites, the race and failure suite, send outcomes, conversation turns and
#      bookings, and the hosted limits (budget reservation, admission, allowances, private routes) against the
#      real mocks; the agent e2e; then crash recovery (n8n is killed and restarted, so it runs last on its own)
#   3. warm restart (volumes kept, bootstrap re-runs) and the smoke and the eight scenarios again, the same way
# Every vitest suite here must run in full: a skipped or pending test fails the run (scripts/require-all-ran.mjs).
# Usage: COMPOSE_PROJECT_NAME=bb-e2e PORT_OFFSET=0 ./scripts/e2e.sh [--keep]
set -euo pipefail
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-bb-e2e}"
export PORT_OFFSET="${PORT_OFFSET:-0}"
# Ports as stack.sh and smoke.sh resolve them (PORT_OFFSET, or an explicit CONSOLE_PORT / N8N_PORT /
# MAILPIT_PORT), exported so the stack and every suite use the same ones.
. scripts/lib/ports.sh
export CONSOLE_URL="http://127.0.0.1:$CONSOLE_PORT"
N8N="http://127.0.0.1:$N8N_PORT"
keep=false
[ "${1:-}" = "--keep" ] && keep=true

step() { printf '\n== %s (%s)\n' "$1" "$(date +%H:%M:%S)"; }
reports="$(mktemp -d)"
# vitest with a JSON report next to the console output; the report is checked for skipped tests.
required() {
  local name="$1"; shift
  npx vitest run "$@" --reporter=default --reporter=json --outputFile.json="$reports/$name.json"
  node scripts/require-all-ran.mjs "$reports/$name.json"
}
# The JSON reports are scratch: removed on exit. --keep keeps the stack (CI collects its logs on failure).
cleanup() {
  rm -rf "$reports"
  $keep || ./scripts/stack.sh down -v >/dev/null 2>&1 || true
}
trap cleanup EXIT

# After a (re)bootstrap n8n registers production webhooks a few seconds after it reports ready.
wait_for_webhooks() {
  for _ in $(seq 1 60); do
    # The ops webhook refuses a request without its token and does nothing; 404 means not registered yet.
    code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$N8N/webhook/ops/call-workflow" \
      -H 'content-type: application/json' -d '{}' || true)
    [ "$code" != "404" ] && [ "$code" != "000" ] && return 0
    sleep 2
  done
  echo "production webhooks never registered" >&2
  return 1
}

suites() {
  step "smoke"
  ./scripts/smoke.sh
  step "eight scenarios through the console"
  # --silent=false: the run report and the first-text figures are printed on success too.
  required "scenarios-$1" tests/e2e/scenarios.test.ts --silent=false
}

step "cold boot on empty volumes"
./scripts/stack.sh down -v >/dev/null 2>&1 || true
./scripts/stack.sh up -d --build --wait
wait_for_webhooks
suites cold
step "console sessions stay isolated"
required console tests/console/stack.test.ts
step "shared sub-workflows (headless, against a recording vendor stub)"
npm run checks:sub-workflows
step "campaigns, sync, races, failures, send outcomes, turns and hosted limits (against the real mocks)"
STACK_TESTS=1 required stack tests/campaigns tests/e2e/races.test.ts tests/e2e/outcomes.test.ts \
  tests/e2e/turns.test.ts tests/e2e/hosted-limits.test.ts --no-file-parallelism
step "agent scenarios, headless"
E2E=1 required agent tests/agent/scenarios.e2e.test.ts
step "crash recovery (kills and restarts n8n)"
STACK_TESTS=1 CRASH_TESTS=1 required recovery tests/e2e/recovery.test.ts
wait_for_webhooks

step "warm restart (volumes kept)"
./scripts/stack.sh down
./scripts/stack.sh up -d --wait
wait_for_webhooks
suites warm

step "done"
