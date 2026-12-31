# Vohe

A small iOS flashcard app for learning vocabulary the slow, daily way.

The name is short for **Vo**cabulary **He**lper.

## Why

I believe learning a new language is mostly about repeating words **daily, in small bites, over a long time**. Cramming 200 words in a Sunday session is forgotten by Wednesday. Five words every day at 9:00 and 18:00, for a year, is a vocabulary.

There are plenty of language apps already, but I couldn't find one that combined three things I needed:

1. **You add your own words.** Not a fixed catalog — words from the book you're reading, your in-laws' kitchen, your last trip. Plain text in, deck out.
2. **Daily nudges, not a streak machine.** Two short notifications a day asking for two minutes, not a guilt-trip about an 87-day streak.
3. **Spaced focus on what you actually find hard.** The app tracks per-card success and lets you run sessions that drill only your hardest words.

So I built Vohe. It's a personal project; I use it every day.

## How it works

1. **Make a word list** in plain text — `Croatian-Italian` on the first line, then `word - translation` per line. See [`samples/Croatian-Italian.txt`](samples/Croatian-Italian.txt) for a real ~745-word deck.
2. **Drop the file in iCloud Drive** (or any file provider the iOS Files app sees) and import it via the **+** button in the library.
3. **Run a session**: 5, 20, 50, 100, or All. Tap the card to flip, swipe **right** if you knew it, **left** if you didn't. Cards you're due to see come first, then ones you've never seen. A card you miss comes back later in the same session (at most twice).
4. **Tap "Review"** on the library home to sweep the cards that are due today across *all* your decks in one go.
5. **Enable reminders** (bell icon). Pick Random (N times per day inside a window) or Exact (specific HH:MM). Tap a reminder → a 5-word session opens on your most recently practiced deck.
6. **Practice Hardest** once you've missed a card you've seen ≥ 3 times — Vohe ranks by wrong-rate and gives you the worst offenders (cards you've never missed are skipped).

That's the whole loop. Open the app, swipe a handful, close it. Tomorrow, same.

## Features

- **Plain-text decks**, manually editable, easy to back up or share.
- **In-app card editing**: add, edit, or delete cards from a deck. Changes are mirrored to a per-deck file in `Documents/Decks/<deck>.txt` (visible in the Files app), and a Share button on the deck exports it back to iCloud Drive or anywhere else.
- **Custom session sizes**: 5 / 20 / 50 / 100 / All.
- **Inverted mode** to drill the other direction (target → source).
- **Pause & resume** up to 5 in-progress sessions.
- **Spaced repetition** (5-box Leitner, intervals 1 / 3 / 7 / 21 / 60 days): every card carries its own box and due date. Knew it → the card moves up a box and disappears for longer; missed it → back to box 1, due tomorrow, and re-queued inside the current session.
- **"Review" row** on the library home: everything due today across all decks, in one session. It's deliberately ephemeral — no score is recorded, and the count is hidden once it passes 100 so it never becomes a guilt counter.
- **On-device translation suggestions**: when you add a card and leave the translation empty, Apple's on-device model proposes one. The card is then tagged "Not validated" until you confirm it — and while tagged it can't climb past box 1, so an unchecked suggestion never drifts out to a 60-day interval. Confirm with **Translation looks right** during a session, or just save the card from the editor. Nothing is sent off the device, and if Apple Intelligence is unavailable the field simply stays empty. **Note:** Apple's model doesn't officially support Croatian, so suggestions on a Croatian deck may be poor or absent — that's exactly what the tag is for.
- **Difficulty tracking** per card (seen / wrong counts), stored in a user-visible JSON file at `Documents/difficulty.json` so it survives backups and can be hand-edited or moved to iCloud Drive via the Files app.
- **Session history with detail view**: tap any past session to see duration and the exact words you got wrong.
- **Local notifications**, fully configurable, with a "tap to start a quick 5-word session" handoff.

## File format

```
language1-language2
word-translation
word-translation
...
```

- First line: language pair, hyphen-separated.
- Each subsequent line: `word - translation`. The spaces around the hyphen mark the split, so both sides may contain hyphens (`così-così - tako-tako`). A line with no spaced hyphen splits on the first bare one (`cane-pas`).
- Blank lines and lines starting with `#` are ignored.
- A word cannot contain a spaced hyphen, since that is the separator itself.

Example header + first lines:

```
Croatian-Italian
crvena - rosso
plava - blu
zelena - verde
domaća zadaća - compiti
```

## Shared dictionaries on the web (optional)

[`web/`](web/README.md) is a small Next.js app behind named accounts, deployed on Vercel, that keeps dictionaries in Postgres. Useful for typing words on a laptop.

You can still download a `.txt` and import it with **+**. Or connect the app to it — cloud button in the library → **Server settings** → the address, then your username and password. Only the session the server hands back is kept, in the iPhone keychain; the password is never stored. To have the address pre-filled on a fresh install, copy the template once (the copy is gitignored):

```sh
cp Vohe/Services/BackendDefaults.swift.template Vohe/Services/BackendDefaults.swift
```

What the connection gives you:

- **Browse and add**: the cloud button lists every dictionary on the server; **Add** pulls one into a deck. A deck you already imported from a `.txt` of the same name is adopted rather than duplicated, so nothing you've practised is lost.
- **Updates are yours to take**: when a newer version is published, the deck shows an **Update** badge. Nothing changes until you tap Update in the deck.
- **Nothing is ever deleted from the phone.** A word removed from the dictionary stays on the device, marked "only on this iPhone" — as are words you added yourself. Practice history (box, due date, seen/wrong counts) survives every update, including when an updated translation replaces the old one.
- **Words you add go back for review.** "Send N words for review" queues them on the server; they join the dictionary only when you approve them in the editor. A word waiting for review is never overwritten by an update.
- **No connection, no problem.** Everything above is on-demand. Without a server, without signing in, or without signal, the app behaves exactly as it always has — all decks, sessions, scheduling and reminders are local.

## Building it on your iPhone

You need:
- macOS with Xcode 17+ installed.
- An Apple ID. Free tier works, but the app expires every 7 days and must be re-installed.
- An iPhone running iOS 26+.

Steps:

1. Open the project:
   ```
   open Vohe.xcodeproj
   ```
2. In Xcode → `Vohe` target → **Signing & Capabilities** → set **Team** to your Apple ID. Change the bundle ID to something unique (`com.<yourname>.vohe`) if `com.danilo.vohe` is taken.
3. Plug in your iPhone, trust the computer, pick it as the run destination, **Cmd-R**.
4. On the iPhone, first launch: **Settings → General → VPN & Device Management → Developer App → Trust**.

Once that has worked, later installs don't need Xcode open. With the iPhone unlocked, and on a cable or the same network:

```
scripts/install-ios.sh
```

## Tech notes

- **SwiftUI + SwiftData** on iOS 26.
- **Local notifications** via `UNUserNotificationCenter` with auto-rescheduling on foreground.
- **xcodegen** drives the project — `project.yml` is the source of truth, `Vohe.xcodeproj/` is generated and gitignored.

## Project layout

```
project.yml              xcodegen config
Vohe.xcodeproj/          generated — do NOT edit by hand
Vohe/
  VoheApp.swift          @main entry; runs the one-shot scheduler backfill
  Models/                SwiftData @Model types (Deck, Card, SessionResult, PausedSession)
  Services/              DeckParser, DeckFileStore, DifficultyStore, LeitnerScheduler,
                         SchedulerMigration, ReminderScheduler, NotificationRouter,
                         Translator, BackendSettings, BackendClient, DictionarySync,
                         ReactionSample, SessionEngine, DeckDeletion
  Views/                 LibraryView, DeckDetailView, CardsListView, CardEditorSheet,
                         SessionView, ResultsView, SessionDetailView (+ WrongCardsView),
                         MinuteIntervalDatePicker, RemoteDictionariesView,
                         BackendSettingsSheet, ReactionTimesView
VoheTests/               unit tests for sessions, the scheduler, the backfill, dictionary sync
samples/                 example vocabulary files
contract/                one example of every API call, checked by the app's tests and the web's
web/                     optional web editor for decks (Next.js on Vercel) — see web/README.md
SPEC.md                  functional spec (v1 + supersede notes)
CONTEXT.md               domain glossary — the words used in code, specs, and PRs
scripts/                 the checks CI runs
docs/                    ideas / specs / plans per feature
```

If you add or rename Swift files, re-run `xcodegen generate`.

## Checks

```
node scripts/guardrails.mjs   # source rules for bugs this repo has had before; instant
scripts/test-ios.sh           # regenerates the project, builds with warnings as errors, runs the tests
cd web && npm run check       # typecheck + tests
cd web && npm run test:db     # the database code against a real, throwaway Postgres
cd web && npm run test:e2e    # builds the site and uses it: pages, forms and API
```

The web check also runs inside every Vercel build, so a failing one never replaces the live site. CI ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs the same five. To run the quick ones before every push:

```
git config core.hooksPath .githooks
```

After fixing a bug, add what would have caught it: a type if one can, then a test, and a rule in `scripts/guardrails.mjs` only when neither can see it.
