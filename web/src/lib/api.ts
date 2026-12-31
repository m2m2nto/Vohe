// Shapes and validation for the JSON API the iOS app talks to. Kept free of
// database and Next.js imports so it can be unit-tested directly.
// The .ts extension keeps `node --test` (which strips types without resolving
// extensions) able to import this module, exactly as the tests do.
import type { DeckRow, EntryRow, ProposalStatus } from "./db.ts";
import { validateEntry, type Pair } from "./deckFormat.ts";

/** One request cannot carry more than a large deck's worth of proposals. */
export const MAX_SUBMISSION_ENTRIES = 2000;

export type InvalidEntry = { word: string; reason: string };

export type ParsedSubmissions =
  | { error: string }
  | { entries: Pair[]; invalid: InvalidEntry[] };

/** The words of `{ "entries": [...] }` as sent, trimmed; a non-string is "". */
function readEntries(body: unknown): { error: string } | { pairs: Pair[] } {
  if (typeof body !== "object" || body === null) {
    return { error: "Body must be a JSON object." };
  }
  const raw = (body as { entries?: unknown }).entries;
  if (!Array.isArray(raw)) {
    return { error: "Body must contain an 'entries' array." };
  }
  if (raw.length === 0) return { error: "'entries' is empty." };
  if (raw.length > MAX_SUBMISSION_ENTRIES) {
    return { error: `At most ${MAX_SUBMISSION_ENTRIES} entries per request.` };
  }
  const text = (value: unknown) =>
    typeof value === "string" ? value.trim() : "";
  return {
    pairs: raw.map((item) => ({
      word: text((item as { word?: unknown })?.word),
      translation: text((item as { translation?: unknown })?.translation),
    })),
  };
}

/**
 * The proposals the app asks after. Nothing is dropped or de-duplicated: the
 * answer is matched to the question by position.
 */
export const parseStatusBody = readEntries;

/**
 * Reads `{ "entries": [{ "word": "...", "translation": "..." }] }`.
 * Individually invalid entries are reported back rather than failing the whole
 * request: the app submits whatever the user typed, and one unsupported word
 * must not block the rest.
 */
export function parseSubmissionsBody(body: unknown): ParsedSubmissions {
  const read = readEntries(body);
  if ("error" in read) return read;

  const entries: Pair[] = [];
  const invalid: InvalidEntry[] = [];
  const seen = new Set<string>();

  for (const { word, translation } of read.pairs) {
    const reason = validateEntry(word, translation);
    if (reason) {
      invalid.push({ word, reason });
      continue;
    }
    const key = `${word}${translation}`;
    if (seen.has(key)) continue;
    seen.add(key);
    entries.push({ word, translation });
  }

  return { entries, invalid };
}

// What each route answers. contract/*.json holds one example of every one, read
// by these tests and by the app's, so neither side can change shape alone.

export const catalogBody = (decks: DeckRow[]) => ({
  decks: decks.map((deck) => ({
    id: deck.id,
    name: deck.name,
    language1: deck.language1,
    language2: deck.language2,
    version: deck.version,
    wordCount: deck.entry_count,
  })),
});

export const dictionaryBody = (deck: DeckRow, entries: EntryRow[]) => ({
  id: deck.id,
  name: deck.name,
  language1: deck.language1,
  language2: deck.language2,
  version: deck.version,
  entries: entries.map((e) => ({ word: e.word, translation: e.translation })),
});

export const receiptBody = (
  parsed: { entries: Pair[]; invalid: InvalidEntry[] },
  accepted: number,
) => ({
  accepted,
  alreadyPending: parsed.entries.length - accepted,
  invalid: parsed.invalid,
});

export const statusBody = (deck: DeckRow, statuses: ProposalStatus[]) => ({
  version: deck.version,
  statuses,
});

export const sessionBody = (token: string) => ({ token });

export function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}

export const UNAUTHORIZED = () =>
  jsonError(401, "Missing or invalid session token.");
