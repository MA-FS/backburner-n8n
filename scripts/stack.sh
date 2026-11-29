#!/usr/bin/env bash
# Thin wrapper around `docker compose` that turns PORT_OFFSET into host ports, so several stacks can run
# side by side on one machine:
#   COMPOSE_PROJECT_NAME=bb-a PORT_OFFSET=100 ./scripts/stack.sh up -d --build
#   -> console :3100, n8n editor :5778, Mailpit :8125 (all bound to 127.0.0.1)
# Explicit CONSOLE_PORT / N8N_PORT / MAILPIT_PORT still win.
set -euo pipefail
cd "$(dirname "$0")/.."
. scripts/lib/ports.sh
if [ "${1:-}" = "ports" ]; then
  echo "project=$COMPOSE_PROJECT_NAME console=$CONSOLE_PORT n8n=$N8N_PORT mailpit=$MAILPIT_PORT"; exit 0
fi
exec docker compose "$@"
