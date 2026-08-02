import { config } from "dotenv";
import { afterAll, beforeAll, beforeEach } from "vitest";
import pg from "pg";
import { runMigrations } from "../scripts/lib/runMigrations.js";
import { closePool } from "../src/db.js";

// Deliberately loads .env.test, NOT .env: the test suite drops/recreates the
// schema and truncates tables between every test, so it must never point at
// the same database as dev/demo data (see .env.test.example).
config({ path: ".env.test" });

const adminUrl = process.env.ADMIN_DATABASE_URL;
const appUrl = process.env.DATABASE_URL;
if (!adminUrl || !appUrl) {
  throw new Error(
    "DATABASE_URL and ADMIN_DATABASE_URL must be set in .env.test to run the test suite " +
      "(copy .env.test.example -> .env.test). These must point at a dedicated test database, " +
      "separate from your dev/demo database.",
  );
}
// Safety net: this suite runs `drop schema public cascade`. Refuse to run
// against anything that isn't obviously a test database.
for (const [label, url] of [["DATABASE_URL", appUrl], ["ADMIN_DATABASE_URL", adminUrl]] as const) {
  if (!/test/i.test(new URL(url).pathname)) {
    throw new Error(
      `${label} in .env.test ("${url}") does not look like a test database (expected the ` +
        `database name to contain "test"). Refusing to run destructive test setup against it.`,
    );
  }
}

const adminPool = new pg.Pool({ connectionString: adminUrl });

const APP_TABLES = [
  "audit_log",
  "resolutions",
  "escalations",
  "addresses",
  "fulfillment_events",
  "inventory_reservations",
  "payments",
  "orders",
  "customers",
];

beforeAll(async () => {
  const client = await adminPool.connect();
  try {
    await client.query("drop schema public cascade");
    await client.query("create schema public");
  } finally {
    client.release();
  }
  await runMigrations(adminUrl!);
});

beforeEach(async () => {
  await adminPool.query(`truncate table ${APP_TABLES.join(", ")} restart identity cascade`);
});

afterAll(async () => {
  await adminPool.end();
  await closePool();
});

export { adminPool };
