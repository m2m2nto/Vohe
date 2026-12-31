// A real Postgres for the tests, started from node_modules and thrown away.
// Real rather than emulated because the bugs these tests exist for need two
// connections racing each other.
//
// db.ts is not told it is under test: only the Neon driver's HTTP request is
// replaced, by neon.ts.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neonConfig } from "@neondatabase/serverless";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";
import { FAKE_DATABASE_URL, answerAsNeon } from "./neon.ts";

export const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });

export async function startPostgres() {
  const databaseDir = mkdtempSync(join(tmpdir(), "vohe-pg-"));
  const port = await freePort();
  const server = new EmbeddedPostgres({
    databaseDir,
    port,
    user: "postgres",
    password: "postgres",
    persistent: false,
    initdbFlags: ["--encoding=UTF8", "--locale=C"],
    onLog: () => {},
  });
  await server.initialise();
  await server.start();
  const pool = new pg.Pool({
    host: "127.0.0.1",
    port,
    user: "postgres",
    password: "postgres",
    database: "postgres",
    max: 10,
  });

  process.env.DATABASE_URL = FAKE_DATABASE_URL;
  neonConfig.fetchFunction = answerAsNeon(pool);

  return {
    port,
    /** Straight to Postgres, for arranging a test and checking the result. */
    query: async <T extends pg.QueryResultRow>(text: string, values?: unknown[]) =>
      (await pool.query<T>(text, values)).rows,
    /** db/schema.sql, split the way scripts/migrate.mjs splits it. */
    migrate: async () => {
      const schema = readFileSync(new URL("../../db/schema.sql", import.meta.url), "utf8");
      for (const statement of schema.split(";").map((s) => s.trim()).filter(Boolean)) {
        await pool.query(statement);
      }
    },
    stop: async () => {
      await pool.end();
      await server.stop();
      rmSync(databaseDir, { recursive: true, force: true });
    },
  };
}
