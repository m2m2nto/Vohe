// Run with: npm test
// The server's half of contract/*.json. VoheTests/ContractTests.swift reads the
// same files as the app, so a shape changed on one side fails on the other.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  catalogBody,
  dictionaryBody,
  parseStatusBody,
  parseSubmissionsBody,
  receiptBody,
  sessionBody,
  statusBody,
} from "../src/lib/api.ts";

const contractDir = fileURLToPath(new URL("../../contract/", import.meta.url));
const apiDir = fileURLToPath(new URL("../src/app/api/", import.meta.url));

type Exchange = {
  method: string;
  path: string;
  request: unknown;
  status: number;
  response: unknown;
};
const exchanges = new Map<string, Exchange>(
  readdirSync(contractDir).map((file) => [
    file.replace(".json", ""),
    JSON.parse(readFileSync(contractDir + file, "utf8")),
  ]),
);

const deck = (version: number) => ({
  id: 7,
  name: "Croatian-Italian",
  language1: "Croatian",
  language2: "Italian",
  version,
  entry_count: 2,
  distinct_count: 2,
  pending_count: 1,
});
const entry = (id: number, word: string, translation: string) => ({
  id,
  word,
  translation,
  position: id,
});

/** What the server answers in each exchange, given its request. */
const answers: Record<string, (request: unknown) => unknown> = {
  session: () => sessionBody("app.3.800000000.mac"),
  catalog: () => catalogBody([deck(3)]),
  dictionary: () =>
    dictionaryBody(deck(3), [
      entry(1, "pas", "cane"),
      entry(2, "tako-tako", "così così"),
    ]),
  submit: (request) => {
    const parsed = parseSubmissionsBody(request);
    assert.ok(!("error" in parsed));
    return receiptBody(parsed, 1);
  },
  "proposal-status": (request) => {
    const parsed = parseStatusBody(request);
    assert.ok(!("error" in parsed));
    assert.deepEqual(parsed.pairs, (request as { entries: unknown }).entries);
    return statusBody(deck(4), ["pending", "approved", "rejected", "unknown"]);
  },
  error: (request) => parseSubmissionsBody(request),
};

test("the server answers every exchange exactly as the contract says", () => {
  assert.deepEqual([...exchanges.keys()].sort(), Object.keys(answers).sort());
  for (const [name, exchange] of exchanges) {
    assert.deepEqual(answers[name](exchange.request), exchange.response, name);
  }
});

const routeOf = (exchange: Exchange) =>
  `${exchange.path.replace("/api/", "").replace(/\/\d+/g, "/[id]")}/route.ts ${exchange.method}`;

test("every API route is in the contract, and nothing else is", () => {
  const routes = globSync("**/route.ts", { cwd: apiDir }).flatMap((file) =>
    [...readFileSync(apiDir + file, "utf8").matchAll(/export async function (\w+)/g)]
      .map(([, method]) => `${file} ${method}`),
  );
  assert.ok(existsSync(apiDir) && routes.length > 0);
  assert.deepEqual(
    [...new Set([...exchanges.values()].map(routeOf))].sort(),
    routes.sort(),
  );
});

test("a status question keeps its order and its repeats", () => {
  const parsed = parseStatusBody({
    entries: [{ word: " b ", translation: "x" }, { word: "a" }, { word: "b", translation: "x" }],
  });
  assert.deepEqual(parsed, {
    pairs: [
      { word: "b", translation: "x" },
      { word: "a", translation: "" },
      { word: "b", translation: "x" },
    ],
  });
});
