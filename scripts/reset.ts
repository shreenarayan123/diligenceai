import "dotenv/config";
import { Client } from "pg";
import { runMigrations } from "./lib/runMigrations.js";

const adminUrl = process.env.ADMIN_DATABASE_URL;
if (!adminUrl) {
  console.error("ADMIN_DATABASE_URL is not set (see .env.example)");
  process.exit(1);
}

// Destructive: drops and recreates the public schema, then re-runs every
// migration from scratch. Used for local dev / test DB resets only.
const client = new Client({ connectionString: adminUrl });
await client.connect();
try {
  await client.query("drop schema public cascade");
  await client.query("create schema public");
} finally {
  await client.end();
}

await runMigrations(adminUrl);
console.log("database reset and migrated");
