// Stands in for Neon. Its driver sends each call as one HTTP request; this runs
// that request on a local Postgres the way Neon's proxy does: one connection
// per request, and a batch as one transaction.
import type pg from "pg";

/** Never the developer's own database: this address exists nowhere. */
export const FAKE_DATABASE_URL = "postgresql://test:test@db.vohe.invalid/test";

type Query = { query: string; params: unknown[] };

export function answerAsNeon(pool: pg.Pool) {
  return async (_url: unknown, init?: { body?: unknown }): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as Query | { queries: Query[] };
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
}
