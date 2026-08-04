# Stuck-Order Triage MCP

An MCP server that lets a Tier-1/2 Order Operations Agent diagnose stalled
orders and take only policy-safe actions on them: a strictly-gated direct
refund, a manager-approval escalation, or a non-mutating routing ticket. It
never directly touches payment, inventory, fulfillment, or address state.

Implements `spec.md`. TypeScript + `@modelcontextprotocol/sdk` + PostgreSQL,
served over streamable HTTP. Synthetic data only.

## Setup

Requires Node 20+ and Docker (for local Postgres).

```bash
npm install
docker compose up -d          # starts Postgres, creates both databases
cp .env.example .env          # dev/demo database
cp .env.test.example .env.test # separate test database -- see below
npm run db:migrate
npm run db:seed               # optional: 7 illustrative demo orders
npm run build
npm start                     # listens on :3000, POST /mcp
```

Point an MCP client at `http://localhost:3000/mcp` (streamable HTTP,
stateless — no session id needed).

`npm run dev` runs the server with auto-reload via `tsx watch` instead of a
build step.

## Deploying (Neon + Railway)

One Postgres database is enough — you don't need separate databases for
"admin" and "app". What you need is two different **connection strings**
into that one database: the database's default/owner role (used once, to
run migrations) and the `mcp_app` role that `002_roles.sql` creates inside
it (used by the running server). `ADMIN_DATABASE_URL` never gets deployed
anywhere; it only ever runs from your own machine.

1. **Create a Neon project.** Copy the connection string Neon gives you —
   that's your `ADMIN_DATABASE_URL` for the next step.
2. **Run migrations against it, from your local machine**, with a real
   password for the app role:
   ```bash
   MCP_APP_PASSWORD=<generate a strong random password> \
   ADMIN_DATABASE_URL=<neon connection string> \
   npm run db:migrate
   ```
   This also creates the `mcp_app` role inside that same Neon database.
3. **Build `DATABASE_URL`** using Neon's host/database from step 1 but
   swapping in `mcp_app` / the password from step 2, e.g.
   `postgres://mcp_app:<password>@<neon-host>/<dbname>?sslmode=require`
   (Neon requires SSL — append `?sslmode=require` if Neon's own connection
   string doesn't already include it).
4. Optionally seed demo data the same way:
   `ADMIN_DATABASE_URL=<neon connection string> npm run db:seed`.
5. **Push this repo to GitHub** — the whole project root (this is a single
   deployable app; there's no separate "server" subfolder). `.env`,
   `.env.test`, and `node_modules/` are already gitignored, so no secrets
   get committed.
6. **Create a Railway project from that GitHub repo.** `railway.json` in
   the repo root already tells Railway to run `npm run build` and
   `npm start`, and to health-check `/healthz`. In the Railway service's
   variables, set only:
   - `DATABASE_URL` = the `mcp_app` connection string from step 3.
   Do **not** set `ADMIN_DATABASE_URL` or `MCP_APP_PASSWORD` on Railway —
   the deployed app never needs superuser/DDL access, only `mcp_app`'s
   restricted grants. Railway supplies its own `PORT`; `src/index.ts`
   already reads `process.env.PORT`, so leave that unset.
7. Once deployed, point your MCP client at
   `https://<your-railway-domain>/mcp`.

To rotate the `mcp_app` password later, run
`alter role mcp_app with password '...'` directly against Neon (via its SQL
editor or `psql`) and update `DATABASE_URL` on Railway to match — the
migration that creates the role only runs once, so re-running
`npm run db:migrate` with a new `MCP_APP_PASSWORD` won't change it.

## Two databases, on purpose

The test suite runs `drop schema public cascade` and truncates every table
between tests. `.env` (dev/demo) and `.env.test` (test suite) **must** point
at different databases, or `npm test` will destroy your seeded demo data.
`docker-compose.yml` creates both `stuck_order_triage` and
`stuck_order_triage_test` automatically via `db/init/01-create-test-db.sh`.
`tests/setup.ts` also refuses to run if the database name in `.env.test`
doesn't contain "test", as a guard against pointing it at the wrong place.

## Running tests

```bash
npm test
```

Covers the spec's verification focus: refund-gate boundary cases (amount at
exactly 150, `paid_amount` exactly equal, order at exactly the 30-day cutoff,
`risk_score` at exactly 70), idempotent retries, concurrent same-key retry
races, invalid-action rejection, the refund-uniqueness constraint, and that
an out-of-band escalation approval never causes a second MCP-driven
resolution. See `tests/`.-

## Verification

`npm test` runs 26 tests covering:
- Refund gate boundary conditions (amount exactly $150, exactly at paid_amount,
  order exactly 30 days old, risk score exactly 70)
- Idempotent retry (same idempotency_key returns the original resolution)
- Concurrent retry race (simultaneous calls with the same key resolve to one row)
- Invalid action rejected for a given stall_reason
- Order-status guard: a resolved order rejects further resolution attempts,
  naming the original resolution, even with a different idempotency_key
- Audit-log insert-only enforcement at the DB role/grant level

## Architecture

- `db/migrations/001_schema.sql` — tables, enums, CHECK constraints, the
  partial unique index backing invariant 2.
- `db/migrations/002_roles.sql` — creates the `mcp_app` role the running
  server connects as. It has SELECT/INSERT/UPDATE on operational tables but
  only SELECT/INSERT on `audit_log` (UPDATE/DELETE explicitly revoked) —
  invariant 6 enforced at the grant level, not just in application code.
  `scripts/migrate.ts`/`seed.ts` connect as the Postgres superuser
  (`ADMIN_DATABASE_URL`) since they need DDL/role privileges; the running
  server never does.
- `src/domain/` — pure-ish logic shared by tools: `actions.ts` (which
  actions are valid for which `stall_reason`), `refundGate.ts` (the
  five-condition direct-refund gate), `timeline.ts` (merges payments /
  inventory_reservations / fulfillment_events / resolutions into one
  chronological log), `orders.ts` (fetch helpers, including the
  `SELECT ... FOR UPDATE` used to serialize concurrent writes per order).
- `src/tools/` — one module per MCP tool. `resolveOrder.ts` is the only
  write path; everything else is read-only.
- `src/server.ts` / `src/index.ts` — tool registration and the stateless
  streamable-HTTP transport (Express).


