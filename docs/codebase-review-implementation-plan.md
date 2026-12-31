# Codebase review implementation plan

This plan turns the whole-codebase review into an ordered set of changes. The
highest priority is restoring one reliable Proposal lifecycle across the web
backend and the iOS app. Database atomicity and Account safety follow, then the
smaller local-persistence issues.

## Outcomes

When this plan is complete:

- approving Proposals changes Dictionary entries, resolves the Proposals, and
  bumps the Version as one atomic operation;
- every Proposal submitted from a Card eventually becomes approved, rejected,
  or invalid on that device instead of remaining **Waiting for review** forever;
- a Dictionary has one authoritative row per front-side word;
- concurrent Account changes cannot leave the editor without an Admin;
- Backfill is marked complete only after its changes are saved;
- every Deck has a collision-free mirror-file path; and
- the documented build and test commands pass in a clean checkout.

## Guiding decisions

### Proposal status is explicit

Do not infer Proposal state from Dictionary contents or Version changes. Give
the app a status endpoint keyed by Dictionary and Proposal identity. A submitted
Card stores the server Proposal identifier, not just a Boolean.

Suggested local Card fields:

- `pendingProposalID: Int?`
- retain `pendingReview` temporarily only for migration, then derive waiting
  state from `pendingProposalID != nil`

Suggested status response:

```json
{
  "proposals": [
    { "id": 42, "status": "pending" },
    { "id": 43, "status": "approved" },
    { "id": 44, "status": "rejected" }
  ]
}
```

The app should clear the waiting marker for either terminal status. Approval is
still reconciled by pulling the latest Dictionary; rejection leaves the Card
local and sendable again.

### One word means one Dictionary row

Add a unique constraint on `(deck_id, word)`. Before enabling it, migrate
existing duplicates deterministically:

- identical copies: keep the first row in export order;
- conflicting translations: stop the migration and require Admin resolution,
  or provide a preflight report and run the constraint migration only after all
  conflicts are resolved.

This removes the current disagreement between Proposal approval, which updates
the first row, and iOS merging, which ends with the last row.

### Server invariants live in transactions

Anything that changes Dictionary contents and its Version belongs in one
database transaction. Account invariants also need database serialization, not
only request-time counting.

## Phase 1 — make Proposal approval atomic

### Backend work

1. Add a transaction helper in `web/src/lib/db.ts` using the transaction support
   provided by the Neon client.
2. Move the complete `approveSubmissions` workflow into one transaction:
   selecting and locking pending Proposals, updating/inserting entries, marking
   Proposals approved, and bumping the Dictionary Version.
3. Keep the batch rule: one Version bump for any non-empty approved batch.
4. Return zero without moving the Version when none of the requested Proposals
   are still pending.
5. Make repeated or concurrent approval requests idempotent.

### Tests

- unit-test selection and winner rules independently from the database;
- add a database integration test that injects a failure after entry mutation
  and proves every change rolls back;
- add a concurrent-approval test proving one Proposal is applied once and the
  Version moves once.

### Acceptance criteria

- no observable state contains changed entries with an unchanged Version;
- no applied Proposal remains pending after a successful transaction;
- existing batch approval behavior remains unchanged to the Admin.

## Phase 2 — implement end-to-end Proposal reconciliation

### Database and API

1. Return Proposal IDs from `insertSubmissions`, matched to submitted pairs,
   instead of returning only a count.
2. Change `POST /api/decks/[id]/submissions` to return a result for every unique
   submitted pair:
   `accepted`, `alreadyPending`, or `invalid`, with a Proposal ID for the first
   two states.
3. Add an authenticated app endpoint that returns current statuses for a bounded
   list of Proposal IDs in one Dictionary. Any signed-in Account may ask because
   the pending-row uniqueness rule means an `alreadyPending` Proposal may have
   been created by another Account; return only ID and status, never proposer
   details.
4. Define and enforce allowed submission statuses in the database.

### iOS model and client

1. Add `pendingProposalID` to `Card` with a lightweight SwiftData migration.
2. Extend `BackendClient` with the richer submission receipt and status lookup.
3. In `sendForReview`, mark only `accepted` and `alreadyPending` Cards as
   waiting. Invalid Cards stay sendable and the error message names each affected
   front value.
4. Reconcile pending Proposal IDs when the Dictionary catalog is refreshed and
   when Deck Detail appears:
   - `pending`: keep waiting;
   - `approved`: pull the Dictionary, then clear the Proposal ID;
   - `rejected`: clear the Proposal ID and leave the Card local/sendable;
   - unknown/deleted: clear the Proposal ID after one confirmed server response.
5. Preserve the current rule that editing a waiting Card supersedes its Proposal
   locally and makes the new text sendable.

### Migration

Old Cards may have `pendingReview == true` without a Proposal ID. Treat these as
legacy waiting Cards: clear the Boolean once during migration and make them
sendable again. The backend already de-duplicates an identical pending Proposal,
so re-sending is safe.

### Tests

- backend response mapping for accepted, already-pending, and invalid pairs;
- authorization: signed-out requests and Proposal IDs from another Dictionary
  are refused, and the response exposes only ID and status;
- iOS tests for each terminal state;
- regression test proving an invalid Card never becomes waiting;
- regression test proving rejection makes a Card sendable again.

### Acceptance criteria

- no server response can put an invalid Card into Waiting for review;
- rejecting a Proposal clears the marker on the next reconciliation;
- approving a Proposal updates the Card without losing Stats or Box state.

## Phase 3 — eliminate duplicate Dictionary words

### Data migration

1. Add a migration preflight query that reports exact and conflicting duplicate
   groups per Dictionary.
2. Automatically remove exact copies while keeping the first row in export
   order.
3. Require conflicting groups to be resolved in the existing Admin UI.
4. Add a unique index on `entries (deck_id, word)` after preflight reports zero
   conflicts.

### Application changes

1. Convert entry creation, import, and Proposal approval to upsert or return a
   clear duplicate-word validation error, depending on the operation.
2. Remove the repeated-word cleanup UI once the constraint is deployed.
3. Defensively de-duplicate `RemoteDictionary.entries` by first occurrence in
   `DictionarySync` for compatibility with an older server during rollout.

### Tests

- migration tests for exact copies and unresolved conflicts;
- import and add-entry tests for duplicate words;
- cross-surface regression test: approve a retranslation and confirm the same
  translation reaches iOS.

### Acceptance criteria

- every Dictionary export and API response has exactly one row per word;
- Proposal approval and iOS merge use the same identity and winner rules.

## Phase 4 — make the Admin invariant concurrency-safe

1. Replace `countAdmins` followed by `setUserRole`/`deleteUser` with transactional
   database functions.
2. Take an appropriate lock while checking the target Account and Admin count.
3. Re-check that the acting Account is still an Admin inside the transaction.
4. Preserve the existing rules against self-demotion and self-deletion.
5. Return a typed refusal result so server actions can keep their current user
   messages.

### Tests

- concurrent demotions with two Admins leave at least one Admin;
- concurrent delete/demote requests leave at least one Admin;
- an Admin demoted between page load and submission cannot mutate Accounts;
- the existing pure account-guard tests continue to pass.

### Acceptance criteria

- no allowed sequence or concurrent set of Account actions can produce zero
  Admins.

## Phase 5 — make Backfill completion truthful

1. Change `SchedulerMigration.run` to `throws` or return a success result.
2. Propagate fetch and save failures instead of silently swallowing them.
3. Set `vohe.schedulerBackfillCompleted.v1` only after a successful save.
4. Log a failed attempt and retry on the next launch.
5. Keep Backfill idempotent so retrying after interruption is safe.

### Tests

- failed fetch does not set the completion flag;
- failed save does not set the completion flag;
- retry after failure produces the expected Boxes and Due dates;
- a completed Backfill does not run again.

## Phase 6 — give Deck mirror files stable identities

Use the Deck UUID in the on-disk filename while retaining a readable prefix, for
example `Croatian-Italian--<uuid>.txt`. A display rename then changes the readable
prefix without risking collision.

1. Add a collision-free URL function based on `Deck.id`.
2. On first access, move an existing name-only mirror file to the new path when
   ownership is unambiguous; otherwise regenerate it from SwiftData.
3. Update writes, renames, deletion, and ShareLink to use the new path.
4. Keep Deck names unrestricted except for UI-quality validation; file safety no
   longer depends on sanitization uniqueness.

### Tests

- two Decks whose names sanitize identically get different files;
- renaming preserves the correct mirror contents;
- deleting one colliding Deck cannot remove the other's file;
- migration from the old name-only path preserves contents.

## Phase 7 — repair verification and close coverage gaps

1. Update the README test command to allow simulator ad-hoc signing; the current
   `CODE_SIGNING_ALLOWED=NO` command makes keychain tests fail.
2. Add a CI workflow with:
   - `npm test`;
   - `npm run build`;
   - signed iOS simulator tests on an available iOS 26 runtime.
3. Add focused coverage for currently UI-bound logic:
   - Session order construction, Reinforcement, pause/resume, and Outcome;
   - Reminder scheduling offsets;
   - `BackendClient` receipt decoding and error mapping;
   - Proposal reconciliation as a pure service separated from SwiftUI.

### Acceptance criteria

- every documented verification command passes on a clean machine with the
  stated prerequisites;
- CI exercises both surfaces and the shared Dictionary/Proposal contract.

## Delivery order

Implement and deploy in this order:

1. atomic Proposal approval;
2. richer submission receipts and status API;
3. iOS Proposal-ID support and reconciliation;
4. duplicate cleanup, then the unique constraint;
5. concurrency-safe Account mutations;
6. truthful Backfill completion;
7. stable Deck mirror filenames;
8. documentation and CI updates.

The backend additions in steps 1–2 must remain compatible with the current app.
Deploy the backend first, then the updated app. Keep legacy receipt fields during
one app rollout if older installed builds still need them. Duplicate enforcement
comes only after both surfaces agree on the one-word/one-row rule.

## Definition of done

- all acceptance criteria above are covered by automated tests;
- the web production build and both test suites pass;
- database migrations are repeatable and safe against the current production
  data;
- an upgrade test covers an existing linked Deck with waiting Proposals,
  duplicate Dictionary rows, Stats, and a paused Session;
- `CONTEXT.md` is updated if `pendingReview` is replaced by a Proposal-ID-derived
  representation; and
- no migration or failure path silently marks unfinished work complete.
