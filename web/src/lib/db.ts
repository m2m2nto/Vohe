import {
  neon,
  type NeonQueryFunction,
  type NeonQueryPromise,
} from "@neondatabase/serverless";
import type { Pair } from "./deckFormat.ts";

let client: NeonQueryFunction<false, false> | null = null;

/**
 * Lazy so `next build` does not need DATABASE_URL just to compile the pages
 * that use it.
 */
export function sql(): NeonQueryFunction<false, false> {
  if (!client) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is not set.");
    client = neon(url);
  }
  return client;
}

export type UserRow = {
  id: number;
  username: string;
  password_hash: string;
  /** `admin` opens the editor. Anything else is an app-only account. */
  role: string;
};

export type DeckRow = {
  id: number;
  name: string;
  language1: string;
  language2: string;
  version: number;
  entry_count: number;
  /**
   * Distinct words, which is how many cards the app ends up with — it keys a
   * card on the word. Lower than `entry_count` means the dictionary repeats
   * words.
   */
  distinct_count: number;
  pending_count: number;
};

export type LanguageRow = {
  id: number;
  name: string;
  /** Dictionaries using this label on either side. Above zero blocks deletion. */
  deck_count: number;
};

export type EntryRow = {
  id: number;
  word: string;
  translation: string;
  position: number;
};

export type SubmissionRow = {
  id: number;
  word: string;
  translation: string;
  submitted_at: string;
  /** The approved translation this proposal would replace, when the word exists. */
  current_translation: string | null;
  /**
   * Who sent it. Null for proposals made before accounts existed, or whose
   * account has since been deleted.
   */
  proposer: string | null;
};

export type UserListRow = {
  id: number;
  username: string;
  role: string;
  created_at: string;
  /**
   * Proposals this account has sent. They outlive it: deleting the account
   * sets `submitted_by` back to null rather than removing them.
   */
  proposal_count: number;
};

/** The accounts page. Deliberately never selects `password_hash`. */
export async function listUsers(): Promise<UserListRow[]> {
  return (await sql()`
    select u.id, u.username, u.role, u.created_at,
           (select count(*)::int from submissions s where s.submitted_by = u.id)
             as proposal_count
    from users u
    order by u.username
  `) as UserListRow[];
}

/**
 * Lets the accounts page explain why it refuses to touch the last admin. What
 * actually prevents it, even between two admins at once, is `changeAccount`.
 */
export async function countAdmins(): Promise<number> {
  const [{ n }] = (await sql()`
    select count(*)::int as n from users where role = 'admin'
  `) as { n: number }[];
  return n;
}

/** Throws on a duplicate username, which the action turns into a message. */
export async function createUser(
  username: string,
  passwordHash: string,
  role: string,
): Promise<void> {
  await sql()`
    insert into users (username, password_hash, role)
    values (${username}, ${passwordHash}, ${role})
  `;
}

export async function setUserPassword(
  id: number,
  passwordHash: string,
): Promise<void> {
  await sql()`update users set password_hash = ${passwordHash} where id = ${id}`;
}

/**
 * Changes an account on an admin's behalf, unless that would be the admin's own
 * or they are no longer one. That alone keeps an admin in place: whoever acts
 * stays. The first statement makes simultaneous changes take turns, and the
 * second reads what the previous turn left, so two admins removing each other
 * at the same moment cannot both succeed.
 */
async function changeAccount(
  change: string,
  params: [actorId: number, id: number, role?: string],
): Promise<boolean> {
  const [, changed] = await sql().transaction([
    sql()`select id from users where role = 'admin' order by id for update`,
    sql().query(
      `${change}
       where id = $2 and id <> $1
         and exists (select from users where id = $1 and role = 'admin')
       returning id`,
      params,
    ),
  ]);
  return changed.length > 0;
}

/** False when refused, or when the account is already gone. */
export async function setUserRole(
  actorId: number,
  id: number,
  role: string,
): Promise<boolean> {
  return changeAccount("update users set role = $3", [actorId, id, role]);
}

/**
 * False when refused, or when the account is already gone. The account's tokens
 * stop working on their next request, because every one of them resolves its
 * user id against this table rather than trusting itself.
 */
export async function deleteUser(
  actorId: number,
  id: number,
): Promise<boolean> {
  return changeAccount("delete from users", [actorId, id]);
}

/** Sign-in reads the stored hash from here and verifies against it. */
export async function findUserByUsername(
  username: string,
): Promise<UserRow | null> {
  const rows = (await sql()`
    select id, username, password_hash, role from users
    where username = ${username}
  `) as UserRow[];
  return rows[0] ?? null;
}

/**
 * Every request resolves its token's user id through here rather than trusting
 * a role carried in the token, so demoting or deleting an account takes effect
 * on the next request instead of when its token expires.
 */
export async function getUser(id: number): Promise<UserRow | null> {
  const rows = (await sql()`
    select id, username, password_hash, role from users where id = ${id}
  `) as UserRow[];
  return rows[0] ?? null;
}

export async function listDecks(): Promise<DeckRow[]> {
  return (await sql()`
    select d.id, d.name, d.language1, d.language2, d.version,
           (select count(*)::int from entries e where e.deck_id = d.id) as entry_count,
           (select count(distinct e.word)::int from entries e
             where e.deck_id = d.id) as distinct_count,
           (select count(*)::int from submissions s
             where s.deck_id = d.id and s.status = 'pending') as pending_count
    from decks d
    order by d.name
  `) as DeckRow[];
}

export async function getDeck(id: number): Promise<DeckRow | null> {
  const rows = (await sql()`
    select d.id, d.name, d.language1, d.language2, d.version,
           (select count(*)::int from entries e where e.deck_id = d.id) as entry_count,
           (select count(distinct e.word)::int from entries e
             where e.deck_id = d.id) as distinct_count,
           (select count(*)::int from submissions s
             where s.deck_id = d.id and s.status = 'pending') as pending_count
    from decks d
    where d.id = ${id}
  `) as DeckRow[];
  return rows[0] ?? null;
}

/** The two language menus and the languages section read the same list. */
export async function listLanguages(): Promise<LanguageRow[]> {
  return (await sql()`
    select l.id, l.name,
           (select count(*)::int from decks d
             where d.language1 = l.name or d.language2 = l.name) as deck_count
    from languages l
    order by l.name
  `) as LanguageRow[];
}

export async function listEntries(deckId: number): Promise<EntryRow[]> {
  return (await sql()`
    select id, word, translation, position
    from entries
    where deck_id = ${deckId}
    order by position, id
  `) as EntryRow[];
}

/**
 * Changes a dictionary and moves its version, or does neither. The version is
 * the only thing that tells the app there is something new to pull, so a change
 * saved without it would never reach a phone. Changes to one dictionary take
 * turns on its row.
 */
async function changeDeck(
  deckId: number,
  ...changes: NeonQueryPromise<false, false>[]
): Promise<void> {
  await sql().transaction([
    sql()`select id from decks where id = ${deckId} for no key update`,
    ...changes,
    sql()`update decks set version = version + 1 where id = ${deckId}`,
  ]);
}

export async function renameDeck(
  deckId: number,
  deck: { name: string; language1: string; language2: string },
): Promise<void> {
  await changeDeck(
    deckId,
    sql()`
      update decks
      set name = ${deck.name}, language1 = ${deck.language1},
          language2 = ${deck.language2}
      where id = ${deckId}
    `,
  );
}

/** Appends words after the last one, in the order given. */
export async function addEntries(deckId: number, pairs: Pair[]): Promise<void> {
  await changeDeck(
    deckId,
    sql().query(
      `insert into entries (deck_id, word, translation, position)
       select $1, w, t,
              (select coalesce(max(position), -1) from entries where deck_id = $1) + n
       from unnest($2::text[], $3::text[]) with ordinality as u(w, t, n)`,
      [deckId, pairs.map((p) => p.word), pairs.map((p) => p.translation)],
    ),
  );
}

export async function updateEntry(
  deckId: number,
  entryId: number,
  { word, translation }: Pair,
): Promise<void> {
  await changeDeck(
    deckId,
    sql()`
      update entries set word = ${word}, translation = ${translation}
      where id = ${entryId} and deck_id = ${deckId}
    `,
  );
}

export async function deleteEntries(
  deckId: number,
  entryIds: number[],
): Promise<void> {
  await changeDeck(
    deckId,
    sql().query(
      `delete from entries where deck_id = $1 and id = any($2::int[])`,
      [deckId, entryIds],
    ),
  );
}

/** Keeps one row of a repeated word, with this translation, and drops the rest. */
export async function keepEntry(
  deckId: number,
  entryId: number,
  translation: string,
): Promise<void> {
  await changeDeck(
    deckId,
    sql()`
      update entries set translation = ${translation}
      where id = ${entryId} and deck_id = ${deckId}
    `,
    sql()`
      delete from entries
      where deck_id = ${deckId} and id <> ${entryId}
        and word = (select word from entries
                    where id = ${entryId} and deck_id = ${deckId})
    `,
  );
}

export async function listPendingSubmissions(
  deckId: number,
): Promise<SubmissionRow[]> {
  return (await sql()`
    select s.id, s.word, s.translation, s.submitted_at,
           (select e.translation from entries e
             where e.deck_id = s.deck_id and e.word = s.word
             order by e.position, e.id limit 1) as current_translation,
           u.username as proposer
    from submissions s
    left join users u on u.id = s.submitted_by
    where s.deck_id = ${deckId} and s.status = 'pending'
    order by s.submitted_at, s.id
  `) as SubmissionRow[];
}

/**
 * Stores proposals as pending. Duplicates of a proposal already waiting are
 * dropped by the partial unique index, so the app can re-send freely.
 * Returns how many rows were actually created. Two people proposing the same
 * word for the same dictionary therefore stay one pending row, credited to
 * whoever sent it first.
 */
export async function insertSubmissions(
  deckId: number,
  entries: { word: string; translation: string }[],
  userId: number,
): Promise<number> {
  const rows = (await sql().query(
    `insert into submissions (deck_id, word, translation, submitted_by)
     select $1, w, t, $4 from unnest($2::text[], $3::text[]) as u(w, t)
     on conflict do nothing
     returning id`,
    [
      deckId,
      entries.map((e) => e.word),
      entries.map((e) => e.translation),
      userId,
    ],
  )) as { id: number }[];
  return rows.length;
}

/** `unknown` was never queued: refused as invalid, or its row is gone. */
export type ProposalStatus = "pending" | "approved" | "rejected" | "unknown";

/**
 * What became of each word and translation, in the order asked. A pair rejected
 * once and sent again has two rows; the latest is the one that counts.
 */
export async function proposalStatuses(
  deckId: number,
  pairs: { word: string; translation: string }[],
): Promise<ProposalStatus[]> {
  const rows = (await sql().query(
    `select coalesce(s.status, 'unknown') as status
     from unnest($2::text[], $3::text[]) with ordinality as asked(w, t, n)
     left join lateral (
       select status from submissions
       where deck_id = $1 and word = asked.w and translation = asked.t
       order by id desc limit 1
     ) s on true
     order by asked.n`,
    [deckId, pairs.map((p) => p.word), pairs.map((p) => p.translation)],
  )) as { status: ProposalStatus }[];
  return rows.map((row) => row.status);
}

/**
 * Applies proposals to the dictionary: a word already there has its translation
 * replaced, one that is not is appended, and the version is bumped once for the
 * whole batch so the app sees a single update. Ids that are no longer pending
 * are skipped; the count returned is what was actually applied.
 *
 * All of it happens or none of it does. Approvals for one dictionary take turns
 * on its row, and the proposals themselves are locked against a rejection, so
 * each is applied once however often the button is pressed.
 */
export async function approveSubmissions(
  deckId: number,
  ids: number[],
): Promise<number> {
  if (ids.length === 0) return 0;

  // One row per word. Approving two proposals for one word means the dictionary
  // can only end up saying one thing, and it is the later that has the last
  // word; a new word takes its place in the order it was first proposed.
  const wanted = `
    wanted as (
      select word, (array_agg(translation order by n desc))[1] as translation,
             min(n) as n
      from (
        select word, translation, row_number() over (order by submitted_at, id) as n
        from submissions
        where deck_id = $1 and id = any($2::int[]) and status = 'pending'
      ) as pending
      group by word
    )`;
  const params = [deckId, ids];

  const results = await sql().transaction([
    sql()`select id from decks where id = ${deckId} for no key update`,
    sql().query(
      `select id from submissions
       where deck_id = $1 and id = any($2::int[]) and status = 'pending'
       order by id for update`,
      params,
    ),
    // The row an approval writes to: the first one carrying that word, in export
    // order, exactly as the editor's own duplicate handling picks it.
    sql().query(
      `with ${wanted}, targets as (
         select distinct on (word) word, id from entries
         where deck_id = $1 order by word, position, id
       )
       update entries e set translation = wanted.translation
       from wanted join targets using (word)
       where e.id = targets.id`,
      params,
    ),
    sql().query(
      `with ${wanted}
       insert into entries (deck_id, word, translation, position)
       select $1, word, translation,
              (select coalesce(max(position), -1) from entries where deck_id = $1)
                + row_number() over (order by n)
       from wanted
       where not exists (
         select from entries e where e.deck_id = $1 and e.word = wanted.word
       )`,
      params,
    ),
    sql().query(
      `with approved as (
         update submissions set status = 'approved', resolved_at = now()
         where deck_id = $1 and id = any($2::int[]) and status = 'pending'
         returning id
       ), bumped as (
         update decks set version = version + 1
         where id = $1 and exists (select from approved)
       )
       select count(*)::int as n from approved`,
      params,
    ),
  ]);
  const [{ n }] = results[results.length - 1] as { n: number }[];
  return n;
}

/**
 * Leaves the dictionary untouched, so no version moves; each word can be
 * proposed again later. Returns how many rows were still pending to reject.
 */
export async function rejectSubmissions(
  deckId: number,
  ids: number[],
): Promise<number> {
  if (ids.length === 0) return 0;
  const rejected = (await sql().query(
    `update submissions set status = 'rejected', resolved_at = now()
     where deck_id = $1 and id = any($2::int[]) and status = 'pending'
     returning id`,
    [deckId, ids],
  )) as { id: number }[];
  return rejected.length;
}
