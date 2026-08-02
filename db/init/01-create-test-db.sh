#!/bin/bash
# Runs automatically on first container start (docker-entrypoint-initdb.d).
# The main app/demo database is created via POSTGRES_DB; the test suite gets
# its own separate database so `npm test` can freely drop/recreate schema
# and truncate tables without ever touching seeded demo data.
set -e

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" <<-EOSQL
    CREATE DATABASE stuck_order_triage_test;
EOSQL
