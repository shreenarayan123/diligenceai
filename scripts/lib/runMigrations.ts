import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, "..", "..", "db", "migrations");

export async function runMigrations(adminDatabaseUrl: string): Promise<void> {
  const client = new Client({ connectionString: adminDatabaseUrl });
  await client.connect();

  try {
    await client.query(`
      create table if not exists schema_migrations (
        name text primary key,
        applied_at timestamptz not null default now()
      )
    `);

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith(".sql"))
      .sort();

    for (const file of files) {
      const { rows } = await client.query(
        "select 1 from schema_migrations where name = $1",
        [file],
      );
      if (rows.length > 0) {
        console.log(`skip (already applied): ${file}`);
        continue;
      }

      let sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      if (sql.includes("__MCP_APP_PASSWORD__")) {
        const password = process.env.MCP_APP_PASSWORD;
        if (!password) {
          console.warn(
            "MCP_APP_PASSWORD not set -- using the insecure local-dev default. " +
              "Set MCP_APP_PASSWORD before running this against a real deployment.",
          );
        }
        sql = sql.replaceAll("__MCP_APP_PASSWORD__", password ?? "mcp_app_password");
      }
      console.log(`applying: ${file}`);
      try {
        await client.query("begin");
        await client.query(sql);
        await client.query(
          "insert into schema_migrations (name) values ($1)",
          [file],
        );
        await client.query("commit");
      } catch (err) {
        await client.query("rollback");
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}
