# shellcheck shell=bash
# Host ports and compose project for one local stack, sourced by the shell entry points in scripts/.
# PORT_OFFSET shifts every default so several stacks run side by side; an explicit CONSOLE_PORT, N8N_PORT or
# MAILPIT_PORT wins. compose.yaml binds the same variables, with the same defaults, to 127.0.0.1.
off="${PORT_OFFSET:-0}"
case "$off" in ''|*[!0-9]*) echo "PORT_OFFSET must be a non-negative integer" >&2; exit 2;; esac
export CONSOLE_PORT="${CONSOLE_PORT:-$((3000 + off))}"
export N8N_PORT="${N8N_PORT:-$((5678 + off))}"
export MAILPIT_PORT="${MAILPIT_PORT:-$((8025 + off))}"
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-backburner}"
