# Postgres 17 for Fly.io: the same pinned image and init script as compose.yaml (two databases, two roles).
FROM postgres:17-alpine@sha256:f9cf3e1f0066f0eb0c48707d864f0ac5941e9ff454a072077d97a4d278d07d73
COPY n8n/postgres/init-databases.sh /docker-entrypoint-initdb.d/10-init-databases.sh
