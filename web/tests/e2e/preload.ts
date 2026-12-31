// Loaded into the site's own process before Next.js starts: its database calls
// go to the test's Postgres, and everything else is left alone.
import pg from "pg";
import { answerAsNeon } from "../db/neon.ts";

const answer = answerAsNeon(
  new pg.Pool({
    host: "127.0.0.1",
    port: Number(process.env.E2E_POSTGRES_PORT),
    user: "postgres",
    password: "postgres",
    database: "postgres",
  }),
);
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  return url.endsWith(".vohe.invalid/sql") ? answer(url, init) : realFetch(input, init);
};
