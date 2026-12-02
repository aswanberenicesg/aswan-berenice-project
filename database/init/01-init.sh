#!/bin/sh
# Runs once, on the first start of an empty PostgreSQL volume (docker-entrypoint-initdb.d).
# Creates two isolated databases with their own roles:
#   n8n    - n8n's internal database (workflows, encrypted credentials, executions)
#   aswan  - application data (events, cursors, deliveries); n8n connects as aswan_app
set -eu

: "${N8N_DB_PASSWORD:?N8N_DB_PASSWORD must be set}"
: "${ASWAN_DB_PASSWORD:?ASWAN_DB_PASSWORD must be set}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres \
  -v n8n_pw="$N8N_DB_PASSWORD" -v app_pw="$ASWAN_DB_PASSWORD" <<'SQL'
CREATE ROLE n8n LOGIN PASSWORD :'n8n_pw';
CREATE DATABASE n8n OWNER n8n;
REVOKE ALL ON DATABASE n8n FROM PUBLIC;

CREATE ROLE aswan_app LOGIN PASSWORD :'app_pw';
CREATE DATABASE aswan;
REVOKE ALL ON DATABASE aswan FROM PUBLIC;
GRANT CONNECT ON DATABASE aswan TO aswan_app;
SQL

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname aswan <<'SQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL

echo "aswan: databases n8n and aswan created"
