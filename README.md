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
resolution. See `tests/`.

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

## How `resolve_order` enforces the spec's invariants

1. **Idempotency (invariant 3).** Checked twice: once immediately (fast
   path for a key that's already fully committed), and again immediately
   after acquiring the order's row lock (`SELECT ... FOR UPDATE`) — this
   second check is what makes the concurrent-retry race correct, since a
   competing request holding the same idempotency_key blocks on that lock
   and only proceeds once the winner has committed. The actual insert uses
   `INSERT ... ON CONFLICT (idempotency_key) DO NOTHING RETURNING *` as a
   final backstop.
2. **Refund gate.** All five conditions (`amount <= 150`, `amount <=
   paid_amount`, order age `<= 30 days`, `risk_score < 70`, latest
   fulfillment event is `exception_verified`, no prior `refund_direct`
   resolution at this order+amount) are evaluated inside the same
   transaction that will insert the resulting row. Any failure escalates
   instead of executing.
3. **Refund uniqueness (invariant 2).** If a `refund_direct` resolution
   already exists for this order+amount (executed *or* escalated), the
   partial unique index forbids inserting a second one — `resolveOrder`
   detects this via the gate's own "no prior refund at amount" check and
   returns the existing resolution instead of attempting a duplicate insert.
4. **Action-vs-stall_reason (invariant 4).** `resolve_order` looks up the
   order's current `stall_reason` under the row lock and rejects any action
   not in `VALID_ACTIONS_BY_STALL_REASON` for it.
5. **Escalation approval never auto-executes.** There is intentionally no
   code path, anywhere, that reads `escalations.status` and reacts to it —
   approving an escalation (done outside this MCP, exactly as the spec
   describes) cannot trigger a refund or a second resolution because
   nothing in this server ever looks at that column.

## Notable spec-implementation choices

The spec leaves a few things underspecified; here's what was decided and why:

- **`resolve_order`'s `action` values.** The spec's data model doesn't
  enumerate `resolutions.action_type` values explicitly, only says valid
  actions differ per `stall_reason` (e.g. "only `refund_direct`/`escalate`
  are valid for a refund-eligible stall"). Implemented as five literal
  action strings: `refund_direct`, `escalate`, `route_payment_team`,
  `route_inventory_team`, `route_address_correction`. `escalate` lets an
  agent force a manager-approval escalation for a `carrier_exception` order
  without attempting the gate (e.g. when it already knows from
  `diagnose_stalled_order` that a condition will fail) — distinct from a
  `refund_direct` attempt that fails the gate and gets escalated
  automatically.
- **Refund-direct + uniqueness interaction.** Invariant 2's unique index is
  on `(order_id, action_type, amount)` for `action_type = 'refund_direct'`,
  with no `outcome` in the key — so it also blocks a second *escalated*
  `refund_direct` attempt at the same amount, not just a second executed
  one. `resolve_order` treats "a refund_direct resolution already exists at
  this amount" as its own case (checked via the gate's fifth condition):
  it returns the existing resolution rather than trying (and failing) to
  insert a duplicate.
- **`resolutions.escalation_id` vs `escalations.resolution_id`.** The data
  model gives both tables a foreign key to each other, which is circular.
  Since `escalations.resolution_id` is `NOT NULL`, the insert order is:
  resolutions row first (`escalation_id` transiently `NULL`) → escalations
  row (pointing at the resolution) → `UPDATE resolutions SET
  escalation_id = ...`, all in one transaction. Postgres `CHECK` constraints
  can't be declared `DEFERRABLE` (unlike `UNIQUE`/`FK`), so "escalation_id
  is set iff outcome = 'escalated'" is enforced by `resolveOrder.ts`, not a
  DB constraint — see the comment in `001_schema.sql`.
- **`payments`/`inventory_reservations` have no "attempted at" timestamp**
  in the spec's data model (only `payments.captured_at`, null on
  failure/pending). `get_order_timeline` falls back to the order's
  `created_at` for those rows so they still appear in the merged log, and
  flags them with `event_time_is_estimate: true`.
- **Carrier-exception verification** is modeled as two `fulfillment_events`
  status values, `exception_verified` / `exception_unverified`, rather than
  adding a column not in the spec's field list.
- **`diagnose_stalled_order`'s `refund_gate_preview`** is an addition beyond
  the spec's literal return shape: for `carrier_exception` orders it
  previews the gate as if refunding the full `paid_amount`, clearly labeled
  as illustrative (the actual amount comes from the caller at `resolve_order`
  time, which re-evaluates the gate for real inside its own transaction).

## Out of scope (per spec)

No tool exists for a human to approve/reject an escalation — that's done
directly against `escalations` (or a separate internal tool), outside this
MCP. No real payment/3PL integration. No execution of the refund after
escalation approval.
