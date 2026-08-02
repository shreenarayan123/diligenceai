-- Application role used by the running MCP server (never the DB superuser).
-- Enforces invariant 6 (audit_log is insert-only) at the grant level, not
-- just in application code.

-- __MCP_APP_PASSWORD__ is substituted by the migration runner (see
-- scripts/lib/runMigrations.ts) from the MCP_APP_PASSWORD env var, so no
-- real password is ever committed. To rotate the password later, run
-- `alter role mcp_app with password '...'` directly (this file only runs
-- once, on first migrate, since it's tracked in schema_migrations).
do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'mcp_app') then
    create role mcp_app login password '__MCP_APP_PASSWORD__';
  end if;
end
$$;

grant usage on schema public to mcp_app;

-- Full read/write (no delete -- nothing in this system deletes rows) on
-- operational tables.
grant select, insert, update on
  customers,
  orders,
  payments,
  inventory_reservations,
  fulfillment_events,
  addresses,
  resolutions,
  escalations
to mcp_app;

-- audit_log: insert-only. Explicitly no update/delete grant.
grant select, insert on audit_log to mcp_app;
revoke update, delete on audit_log from mcp_app;
