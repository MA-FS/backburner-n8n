#!/bin/sh
# `bootstrap` runs the one-shot bootstrap (Fly release_command); otherwise defer to the upstream entrypoint.
if [ "${1:-}" = "bootstrap" ]; then exec sh /bootstrap/bootstrap.sh; fi
exec /docker-entrypoint.sh "$@"
