// Run with: npm run test:e2e
// One sitting at the editor, with the phone alongside: the real build, real
// pages, real forms, a real database. It is here for what no other check sees:
// a page or an action that breaks once Next.js is actually serving it.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { hashPassword } from "../../src/lib/auth.ts";
import { startPostgres } from "../db/postgres.ts";
import { Browser, startSite } from "./site.ts";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
let site: Awaited<ReturnType<typeof startSite>>;
let ada: Browser;
before(async () => {
  postgres = await startPostgres();
  await postgres.migrate();
  await postgres.query("insert into users (username, password_hash, role) values ('ada', $1, 'admin')", [
    await hashPassword("secret"),
  ]);
  site = await startSite(postgres.port);
  ada = new Browser(site.url);
});
after(async () => {
  await site?.stop();
  await postgres?.stop();
});

const phone = async (path: string, token?: string, body?: unknown) => {
  const response = await fetch(`${site.url}/api${path}`, {
    method: body ? "POST" : "GET",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, json: await response.json() };
};
const signInPhone = async (username: string, password: string) =>
  (await phone("/session", undefined, { username, password })).json.token as string;

test("a sitting at the editor", async (t) => {
  let token = "";
  /** What a phone pulling the dictionary now would get. */
  const pulled = async () => {
    const { json } = await phone("/decks/1", token);
    return [json.version, ...json.entries.map((e: { word: string; translation: string }) => `${e.word}=${e.translation}`)];
  };
  // Each step builds on the last, so the first failure ends the sitting.
  const step = async (name: string, run: () => Promise<void>) => {
    let failure: unknown;
    await t.test(name, async () => {
      try {
        await run();
      } catch (e) {
        failure = e;
        throw e;
      }
    });
    if (failure) throw new Error(`stopped at "${name}"`);
  };

  await step("signed out, everything leads to the login page", async () => {
    for (const path of ["/", "/users", "/languages", "/decks/1"]) {
      const response = await ada.get(path);
      assert.equal(new URL(response.headers.get("location")!, site.url).pathname, "/login", path);
    }
    assert.equal((await phone("/decks")).status, 401);
  });
  await step("sign in", async () => {
    assert.match((await ada.press("/login", "Sign in", { username: "ada", password: "wrong" })).to, /error/);
    assert.equal(ada.cookie, "");
    await ada.press("/login", "Sign in", { username: "ada", password: "secret" });
    assert.notEqual(ada.cookie, "");
    token = await signInPhone("ada", "secret");
  });
  await step("every script and style the page asks for is there", async () => {
    const files = new Set((await ada.page("/")).match(/\/_next\/static\/[^"\\ ]+\.(?:js|css)/g));
    assert.ok(files.size > 0);
    for (const file of files) assert.equal((await ada.get(file)).status, 200, file);
  });
  await step("languages, then a dictionary", async () => {
    await ada.press("/languages", "Add", { name: "Croatian" });
    await ada.press("/languages", "Add", { name: "Italian" });
    const { to } = await ada.press("/", "Create", { name: "Test", language1: "Croatian", language2: "Italian" });
    assert.equal(to, "/decks/1");
    assert.deepEqual(await pulled(), [1]);
  });
  await step("add, import, edit, delete: each reaches the phone as a new version", async () => {
    await ada.press("/decks/1", "Add", { word: "pas", translation: "cane" });
    assert.deepEqual(await pulled(), [2, "pas=cane"]);
    await ada.press("/decks/1", "Import", { text: "Croatian-Italian\nvoda - aqua\npas - cane\nvoda - acqua\nnebo - cielo" });
    assert.deepEqual(await pulled(), [3, "pas=cane", "voda=aqua", "pas=cane", "voda=acqua", "nebo=cielo"]);
    await ada.press("/decks/1", "Save", { word: "nebo", translation: "il cielo" }, { entryId: "5" });
    assert.deepEqual((await pulled()).at(-1), "nebo=il cielo");
    await ada.press("/decks/1", "Delete", {}, { entryId: "5" });
    assert.deepEqual(await pulled(), [5, "pas=cane", "voda=aqua", "pas=cane", "voda=acqua"]);
  });
  await step("a bad line imports nothing", async () => {
    assert.match((await ada.press("/decks/1", "Import", { text: "more - mare\nnonsense" })).to, /error=/);
    assert.equal((await pulled())[0], 5);
  });
  await step("repeated words: drop the copies, settle the disagreement", async () => {
    await ada.press("/decks/1", "Remove 1 identical");
    assert.deepEqual(await pulled(), [6, "pas=cane", "voda=aqua", "voda=acqua"]);
    await ada.press("/decks/1", "Keep this one", { translation: "l'acqua" }, { entryId: "4" });
    assert.deepEqual(await pulled(), [7, "pas=cane", "voda=l'acqua"]);
  });
  await step("rename, and export", async () => {
    await ada.press("/decks/1", "Save", { name: "Renamed", language1: "Croatian", language2: "Italian" });
    assert.equal((await phone("/decks", token)).json.decks[0].name, "Renamed");
    assert.equal(await (await ada.get("/decks/1/export")).text(), "Croatian-Italian\npas - cane\nvoda - l'acqua\n");
  });
  await step("the phone's words are approved and rejected, and it hears of both", async () => {
    const words = { entries: [{ word: "kuća", translation: "casa" }, { word: "auto", translation: "macchina" }] };
    assert.equal((await phone("/decks/1/submissions", token, words)).json.accepted, 2);
    assert.match((await ada.press("/decks/1", "Approve", { submissionId: "1" })).to, /1 word added/);
    assert.match((await ada.press("/decks/1", "Reject", { submissionId: "2" })).to, /1 word rejected/);
    assert.deepEqual((await phone("/decks/1/submissions/status", token, words)).json, {
      version: 9, statuses: ["approved", "rejected"],
    });
    assert.equal((await pulled()).at(-1), "kuća=casa");
  });
  await step("a pasted list waits for review", async () => {
    const { to } = await ada.press("/decks/1", "Send for review", { text: "pas - cane\nsunce - sole" });
    assert.match(to, /1 word sent for review · 1 already in the dictionary/);
    assert.equal((await pulled())[0], 9);
  });
  await step("accounts: a member gets the app and not the editor", async () => {
    const { html } = await ada.press("/users", "Create", { username: "bob", role: "member" });
    const password = html.match(/<code[^>]*>((?:[a-z2-9]{4}-){2}[a-z2-9]{4})<\/code>/)?.[1];
    assert.ok(password, "the new password is shown, once");
    assert.ok(!(await ada.page("/users")).includes(password));

    const bob = new Browser(site.url);
    await bob.press("/login", "Sign in", { username: "bob", password });
    assert.ok(!(await bob.page("/")).includes("Renamed"), "a member sees no dictionaries");
    const bobsPhone = await signInPhone("bob", password);
    assert.equal((await phone("/decks", bobsPhone)).status, 200);

    await ada.press("/users", "Make admin", {}, { userId: "2" });
    assert.ok((await bob.page("/")).includes("Renamed"), "promotion counts from the next request");
    await ada.press("/users", "Make member", {}, { userId: "2" });
    await ada.press("/users", "Delete", {}, { userId: "2" });
    assert.equal((await phone("/decks", bobsPhone)).status, 401, "and so does deletion");
  });
  await step("delete the dictionary, sign out", async () => {
    assert.match((await ada.press("/decks/1", "Delete", { confirm: "no" })).to, /Type DELETE/);
    await ada.press("/decks/1", "Delete", { confirm: "DELETE" });
    assert.deepEqual((await phone("/decks", token)).json.decks, []);
    await ada.press("/", "Sign out");
    assert.equal((await ada.get("/")).status, 307);
  });
  assert.deepEqual(site.errors(), [], "the server logged errors");
});
