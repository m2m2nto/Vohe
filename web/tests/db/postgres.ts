// A real Postgres for the tests, started from node_modules and thrown away.
// Real rather than emulated because the bugs these tests exist for need two
// connections racing each other.
//
// db.ts is not told it is under test. The Neon driver sends each call as one
// HTTP request, and only that request is replaced: it is run here the way
// Neon's proxy runs it, one connection per request, a batch as one transaction.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { neonConfig } from "@neondatabase/serverless";
import EmbeddedPostgres from "embedded-postgres";
import pg from "pg";

type Query = { query: string; params: unknown[] };

const freePort = () =>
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

  // Never the developer's own database: this address leads nowhere but here.
  process.env.DATABASE_URL = "postgresql://test:test@vohe.invalid/test";
  neonConfig.fetchFunction = async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body) as Query | { queries: Query[] };
    const connection = await pool.connect();
    // The driver parses values itself, so it gets them as Postgres wrote them.
    const run = async ({ query, params }: Query) => {
      const { fields, rows, rowCount, command } = await connection.query({
        text: query,
        values: params,
        rowMode: "array",
        types: { getTypeParser: () => (value: unknown) => value },
      } as pg.QueryArrayConfig);
      return { fields, rows, rowCount, command };
    };
    try {
      if (!("queries" in body)) return Response.json(await run(body));
      await connection.query("begin");
      const results = [];
      for (const query of body.queries) results.push(await run(query));
      await connection.query("commit");
      return Response.json({ results });
    } catch (e) {
      if ("queries" in body) await connection.query("rollback");
      const { message, code } = e as { message: string; code?: string };
      return Response.json({ message, code }, { status: 400 });
    } finally {
      connection.release();
    }
  };

  return {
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
