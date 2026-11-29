#!/bin/sh
# Runs once, on an empty data volume. Two databases with their own roles:
#   n8n  - n8n's internal state (workflows, credentials, executions)
#   app  - Backburner's tenant-scoped application schema (see db/migrations)
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<SQL
CREATE ROLE n8n LOGIN PASSWORD '${N8N_DB_PASSWORD}';
CREATE DATABASE n8n OWNER n8n;
CREATE ROLE app LOGIN PASSWORD '${APP_DB_PASSWORD}';
CREATE DATABASE app OWNER app;
SQL
