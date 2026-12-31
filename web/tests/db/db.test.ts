// Run with: npm run test:db
// What db.ts promises about data that several people change at once. Kept out
// of `npm test`, which also runs inside the Vercel build.
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import {
  addEntries,
  approveSubmissions,
  createUser,
  deleteEntries,
  deleteUser,
  getDeck,
  insertSubmissions,
  keepEntry,
  listPendingSubmissions,
  proposalStatuses,
  rejectSubmissions,
  renameDeck,
  setUserRole,
  updateEntry,
} from "../../src/lib/db.ts";
import { startPostgres } from "./postgres.ts";

let postgres: Awaited<ReturnType<typeof startPostgres>>;
before(async () => {
  postgres = await startPostgres();
  await postgres.migrate();
  // Re-running the migration is how every schema change ships.
  await postgres.migrate();
});
after(() => postgres?.stop());

let deckId: number;
beforeEach(async () => {
  await postgres.query("truncate decks, entries, submissions, users, languages restart identity cascade");
  const [deck] = await postgres.query<{ id: number }>(
    "insert into decks (name, language1, language2) values ('d', 'Croatian', 'Italian') returning id",
  );
  deckId = deck.id;
});

const addUser = async (username: string, role: string) => {
  await createUser(username, "hash", role);
  const [user] = await postgres.query<{ id: number }>("select id from users where username = $1", [username]);
  return user.id;
};
const seed = (...pairs: [string, string][]) =>
  Promise.all(
    pairs.map(([word, translation], position) =>
      postgres.query("insert into entries (deck_id, word, translation, position) values ($1, $2, $3, $4)", [
        deckId, word, translation, position,
      ]),
    ),
  );
/** Queues words and returns their ids, oldest first. */
const propose = async (...pairs: [string, string][]) => {
  const user = await addUser(`u${Math.random()}`, "member");
  for (const [word, translation] of pairs) await insertSubmissions(deckId, [{ word, translation }], user);
  return (await postgres.query<{ id: number }>("select id from submissions order by id")).map((r) => r.id);
};
const entries = async () =>
  (await postgres.query<{ word: string; translation: string }>(
    "select word, translation from entries order by position, id",
  )).map((e) => `${e.word}=${e.translation}`);
const version = async () => (await getDeck(deckId))!.version;

// --- approving

test("a batch replaces, appends in order, and moves the version once", async () => {
  await seed(["pas", "cane"], ["pas", "second row"], ["kuća", "casa"]);
  const ids = await propose(["voda", "acqua"], ["pas", "il cane"], ["nebo", "cielo"], ["voda", "l'acqua"]);

  assert.equal(await approveSubmissions(deckId, ids), 4);

  assert.deepEqual(await entries(), [
    "pas=il cane", "pas=second row", "kuća=casa", "voda=l'acqua", "nebo=cielo",
  ]);
  assert.equal(await version(), 2);
  assert.deepEqual(await listPendingSubmissions(deckId), []);
});

test("approving nothing that is pending changes nothing", async () => {
  const ids = await propose(["voda", "acqua"]);
  assert.equal(await rejectSubmissions(deckId, ids), 1);

  assert.equal(await approveSubmissions(deckId, ids), 0);
  assert.equal(await approveSubmissions(deckId, []), 0);
  assert.equal(await approveSubmissions(deckId + 1, ids), 0);

  assert.deepEqual(await entries(), []);
  assert.equal(await version(), 1);
});

test("an approval that fails at any step leaves no trace", async () => {
  await seed(["pas", "cane"]);
  const ids = await propose(["pas", "il cane"], ["voda", "acqua"]);
  await postgres.query("create function fail() returns trigger language plpgsql as $$ begin raise 'injected'; end $$");
  for (const [event, table] of [["update", "entries"], ["insert", "entries"], ["update", "submissions"], ["update", "decks"]]) {
    await postgres.query(`create trigger fail before ${event} on ${table} execute function fail()`);
    try {
      await assert.rejects(approveSubmissions(deckId, ids), /injected/, `${event} ${table}`);
    } finally {
      await postgres.query(`drop trigger fail on ${table}`);
    }
    assert.deepEqual(await entries(), ["pas=cane"], `${event} ${table}`);
    assert.equal(await version(), 1, `${event} ${table}`);
    assert.equal((await listPendingSubmissions(deckId)).length, 2, `${event} ${table}`);
  }
  await postgres.query("drop function fail()");
  assert.equal(await approveSubmissions(deckId, ids), 2, "and it can simply be tried again");
});

test("the same approval sent many times at once counts once", async () => {
  for (let round = 1; round <= 10; round++) {
    const all = await propose([`w${round}`, "x"], [`v${round}`, "y"]);
    const counts = await Promise.all(Array.from({ length: 6 }, () => approveSubmissions(deckId, all)));
    assert.deepEqual(counts.sort(), [0, 0, 0, 0, 0, 2]);
    assert.equal(await version(), 1 + round);
    assert.equal((await entries()).length, 2 * round);
  }
});

test("different approvals of one new word at once make one row", async () => {
  for (let round = 1; round <= 10; round++) {
    const ids = (await propose([`w${round}`, "a"], [`w${round}`, "b"], [`w${round}`, "c"])).slice(-3);
    await Promise.all(ids.map((id) => approveSubmissions(deckId, [id])));
    assert.equal((await entries()).length, round);
    assert.equal(await version(), 1 + 3 * round);
  }
});

test("a word being approved can no longer be rejected", { timeout: 10_000 }, async (t) => {
  // An approval that dawdles halfway, so the rejection can be sent inside it.
  await postgres.query("create function dawdle() returns trigger language plpgsql as $$ begin perform pg_sleep(0.1); return null; end $$");
  await postgres.query("create trigger dawdle before insert on entries execute function dawdle()");
  t.after(() => postgres.query("drop function dawdle() cascade"));
  const ids = await propose(["voda", "acqua"]);

  const approving = approveSubmissions(deckId, ids);
  const asleep = "select from pg_stat_activity where wait_event = 'PgSleep'";
  while ((await postgres.query(asleep)).length === 0);
  const rejected = await rejectSubmissions(deckId, ids);

  assert.deepEqual([await approving, rejected], [1, 0]);
  assert.deepEqual(await entries(), ["voda=acqua"]);
  assert.equal(await version(), 2);
});

// --- editing words

/** Every edit the editor can make, and the words it leaves behind. */
const edits: [string, () => Promise<void>, string[]][] = [
  ["add", () => addEntries(deckId, [{ word: "nebo", translation: "cielo" }, { word: "auto", translation: "auto" }]),
    ["pas=cane", "pas=il cane", "voda=acqua", "nebo=cielo", "auto=auto"]],
  ["update", () => updateEntry(deckId, 3, { word: "vode", translation: "acque" }),
    ["pas=cane", "pas=il cane", "vode=acque"]],
  ["delete", () => deleteEntries(deckId, [1, 3]), ["pas=il cane"]],
  ["keep one", () => keepEntry(deckId, 2, "cane, il cane"), ["pas=cane, il cane", "voda=acqua"]],
  ["rename", () => renameDeck(deckId, { name: "new", language1: "A", language2: "B" }),
    ["pas=cane", "pas=il cane", "voda=acqua"]],
];

test("every edit moves the version with it, or changes nothing at all", async () => {
  await postgres.query("create function fail() returns trigger language plpgsql as $$ begin raise 'injected'; end $$");
  for (const [name, edit, expected] of edits) {
    await postgres.query("truncate decks, entries restart identity cascade");
    await postgres.query("insert into decks (name, language1, language2) values ('d', 'x', 'y')");
    for (const [word, translation] of [["pas", "cane"], ["pas", "il cane"], ["voda", "acqua"]]) {
      await postgres.query("insert into entries (deck_id, word, translation, position) values ($1, $2, $3, (select count(*) from entries))", [deckId, word, translation]);
    }
    const original = await entries();

    // The version is the last thing written, so this fails after the words are.
    await postgres.query("create trigger fail before update of version on decks execute function fail()");
    await assert.rejects(edit(), /injected/, name);
    await postgres.query("drop trigger fail on decks");
    assert.deepEqual(await entries(), original, name);
    assert.equal((await getDeck(deckId))!.name, "d", name);
    assert.equal(await version(), 1, name);

    await edit();
    assert.deepEqual(await entries(), expected, name);
    assert.equal((await getDeck(deckId))!.name, name === "rename" ? "new" : "d", name);
    assert.equal(await version(), 2, name);
  }
  await postgres.query("drop function fail()");
});

test("an edit cannot reach into another dictionary", async () => {
  await seed(["pas", "cane"]);
  await postgres.query("insert into decks (name, language1, language2) values ('other', 'x', 'y')");
  const other = deckId + 1;

  await updateEntry(other, 1, { word: "x", translation: "x" });
  await deleteEntries(other, [1]);
  await keepEntry(other, 1, "x");

  assert.deepEqual(await entries(), ["pas=cane"]);
});

test("words added at the same moment all get their own place", async () => {
  await Promise.all(Array.from({ length: 12 }, (_, i) =>
    addEntries(deckId, [{ word: `a${i}`, translation: "x" }, { word: `b${i}`, translation: "x" }])));

  const positions = await postgres.query<{ position: number }>("select position from entries order by position");
  assert.deepEqual(positions.map((p) => p.position), Array.from({ length: 24 }, (_, i) => i));
  assert.equal(await version(), 13);
});

// --- accounts

const admins = async () =>
  (await postgres.query<{ id: number }>("select id from users where role = 'admin' order by id")).map((u) => u.id);

test("admins removing each other at once always leave one", async () => {
  const demote = (actor: number, target: number) => setUserRole(actor, target, "member");
  for (const [first, second] of [[demote, demote], [deleteUser, deleteUser], [demote, deleteUser]]) {
    for (let round = 0; round < 10; round++) {
      await postgres.query("truncate users restart identity cascade");
      const [a, b, c] = [await addUser("a", "admin"), await addUser("b", "admin"), await addUser("c", "admin")];
      await Promise.all([first(a, b), second(b, c), first(c, a)]);
      assert.ok((await admins()).length >= 1, "nobody can open the editor any more");
    }
  }
});

test("only a current admin may change accounts, and never their own", async () => {
  const [a, b, m] = [await addUser("a", "admin"), await addUser("b", "admin"), await addUser("m", "member")];

  assert.equal(await setUserRole(a, a, "member"), false);
  assert.equal(await deleteUser(a, a), false);
  assert.equal(await setUserRole(m, m, "admin"), false);
  assert.equal(await deleteUser(m, a), false);
  assert.deepEqual(await admins(), [a, b]);

  assert.equal(await setUserRole(a, b, "member"), true);
  assert.equal(await deleteUser(b, a), false, "b was demoted after opening the page");
  assert.equal(await setUserRole(a, m, "admin"), true);
  assert.equal(await deleteUser(a, m), true);
  assert.equal(await deleteUser(a, m), false, "already gone");
  assert.deepEqual(await admins(), [a]);
});

// --- the queue

test("a pending proposal is stored once, and outlives its sender", async () => {
  const admin = await addUser("a", "admin");
  const sender = await addUser("s", "member");
  const word = { word: "voda", translation: "acqua" };

  assert.equal(await insertSubmissions(deckId, [word], sender), 1);
  assert.equal(await insertSubmissions(deckId, [word], admin), 0);
  assert.equal((await listPendingSubmissions(deckId))[0].proposer, "s");

  assert.equal(await deleteUser(admin, sender), true);
  assert.equal((await listPendingSubmissions(deckId))[0].proposer, null);
});

test("statuses follow the latest proposal of each word, in the order asked", async () => {
  const user = await addUser("s", "member");
  const ask = (...words: string[]) => proposalStatuses(deckId, words.map((word) => ({ word, translation: "t" })));
  const ids = await propose(["a", "t"], ["b", "t"], ["c", "t"]);
  await approveSubmissions(deckId, [ids[0]]);
  await rejectSubmissions(deckId, [ids[1], ids[2]]);
  await insertSubmissions(deckId, [{ word: "c", translation: "t" }], user);

  assert.deepEqual(await ask("c", "nope", "b", "a", "c"), ["pending", "unknown", "rejected", "approved", "pending"]);
});
