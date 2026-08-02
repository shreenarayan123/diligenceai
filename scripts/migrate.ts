import "dotenv/config";
import { runMigrations } from "./lib/runMigrations.js";

const adminUrl = process.env.ADMIN_DATABASE_URL;
if (!adminUrl) {
  console.error("ADMIN_DATABASE_URL is not set (see .env.example)");
  process.exit(1);
}

await runMigrations(adminUrl);
console.log("migrations up to date");
