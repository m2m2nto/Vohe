# Vohe

iOS flashcard app (`Vohe/`, SwiftUI + SwiftData) with an optional Next.js dictionary editor (`web/`).

## Checks

- `node scripts/guardrails.mjs`: source rules, instant. Also runs when Claude stops.
- `cd web && npm run check`: typecheck and tests. One file: `node --experimental-strip-types --test tests/api.test.ts`
- `cd web && npm run test:db`: runs `db.ts` against a throwaway Postgres it starts itself. Run it after any change to `db.ts` or `schema.sql`.
- `cd web && npm run test:e2e`: builds the site and works through the editor and the API against a throwaway Postgres. Run it after any change to a page, an action or a dependency.
- `scripts/test-ios.sh`: regenerates the project, builds with warnings as errors, runs all iOS tests. Run it after any Swift change.

## Things the code won't tell you

- Work happens on `main`, without branches. Every push to `main` deploys `web/` to production.
- `project.yml` is the source of truth; `Vohe.xcodeproj` is generated. Never edit the signing or team settings: the owner maintains them.
- Use the vocabulary in `CONTEXT.md` (Deck, Card, Grade, Proposal, Dictionary) in code, tests and commits.
- `web/src/lib/deckFormat.ts` and `Vohe/Services/DeckParser.swift` read the same file format. Change both or neither.
- `contract/*.json` holds one example of every API call. Both test suites read it, so change it first, then make both sides pass.
- Practice data stays on the device, and nothing from the server ever deletes a Card.

## Where rules live

- A database change that takes more than one statement goes in one `sql().transaction([...])` in `db.ts`, with a test in `web/tests/db/`. Anything that changes a dictionary's words goes through `changeDeck` there, which moves the version with it.
- Session behaviour goes in `SessionEngine`, a user's edit in `Card.edit`, deck deletion in `DeckDeletion`. Views draw and forward.
- When fixing a bug, first reproduce it with a failing check: a type if one can express it, then a test, then a rule in `scripts/guardrails.mjs`.
- A known bug that is not being fixed yet gets a test wrapped in `XCTExpectFailure`, so that fixing it is noticed.
