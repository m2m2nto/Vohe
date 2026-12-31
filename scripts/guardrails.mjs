// Source rules for mistakes this repo has already made once and that neither a
// compiler nor a unit test can see. No dependencies: `node scripts/guardrails.mjs`.
//
// Every rule carries the code that broke (`bad`) and its fix (`good`), and both
// are re-checked on each run. A rule whose pattern has rotted therefore fails
// the build itself instead of quietly passing everything.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Offsets of every match of `pattern` for which `keep` holds. */
const matches = (src, pattern, keep = () => true) =>
  [...src.matchAll(pattern)].filter((m) => keep(m, src)).map((m) => m.index);

/** Each view on its own: from one top-level `struct` to the next. */
const structs = (src) => {
  const starts = [0, ...matches(src, /^(?:private |fileprivate )?struct /gm)];
  return starts.map((at, i) => ({ at, text: src.slice(at, starts[i + 1]) }));
};

const SWIFT = /^Vohe\/.*\.swift$/;
const VIEWS = /^Vohe\/Views\/.*\.swift$/;

/** `find(src)` returns the offsets of violations. `where` picks the files. */
const rules = [
  {
    id: "one-cover-per-view",
    why: "Stacked fullScreenCovers mask each other, so a session silently never opened (2d9a197). Use one .fullScreenCover(item:) over an enum.",
    where: SWIFT,
    find: (src) =>
      structs(src).flatMap(({ at, text }) =>
        matches(text, /\.fullScreenCover\(/g).slice(1).map((i) => at + i)),
    bad: "struct A: View {\n x.fullScreenCover(item: $a) {}\n .fullScreenCover(isPresented: $b) {}\n}",
    good: "struct A: View {\n x.fullScreenCover(item: $a) {}\n}\nstruct B: View {\n x.fullScreenCover(item: $b) {}\n}",
  },
  {
    id: "notification-completion-handler",
    why: "iOS drops cold-launch taps sent to the async didReceive (12f36bb). Use the withCompletionHandler form.",
    where: SWIFT,
    find: (src) => matches(src, /didReceive\s+\w+:\s*UNNotificationResponse\s*\)/g),
    bad: "didReceive response: UNNotificationResponse\n    ) async {",
    good: "didReceive response: UNNotificationResponse,\n withCompletionHandler done: @escaping () -> Void\n) {",
  },
  {
    id: "no-integer-forkey",
    why: "integer(forKey:) reads a missing key as 0, and slot 0 means All (597a74b). Use object(forKey:) as? Int.",
    where: SWIFT,
    find: (src) => matches(src, /\.integer\(\s*forKey:/g),
    bad: "UserDefaults.standard.integer(forKey: k)",
    good: "UserDefaults.standard.object(forKey: k) as? Int",
  },
  {
    id: "paused-cap-at-pause-only",
    why: "Checking the paused-session cap before starting swallowed reminder taps (7a533cd). Only SessionView, when pausing, may ask.",
    where: (f) => SWIFT.test(f) && f !== "Vohe/Views/SessionView.swift",
    find: (src) => matches(src, /paused\w*\.count\s*[<>]|PausedSession\.cap\b/gi),
    bad: "guard paused.count < Self.pausedCap else { return }",
    good: "if !paused.isEmpty {}",
  },
  {
    id: "no-card-state-in-views",
    why: "Card state written from a view cannot be tested; that is how 7a533cd, 59c1107 and e9c5698 got in. Put it in SessionEngine or Card.edit.",
    where: VIEWS,
    find: (src) =>
      matches(src, /LeitnerScheduler\.apply\(|\.recordAnswer\(|\.(?:boxIndex|nextDue|wrongLastSession|front|back|pendingReview)\s*=(?!=)/g),
    bad: "card.wrongLastSession = false",
    good: "if card.wrongLastSession == false {}",
  },
  {
    id: "session-voids-in-background",
    why: "Time away from the app was recorded as a reaction time (5bb67d1). A view that grades must void the sample when scenePhase changes.",
    where: VIEWS,
    find: (src) =>
      matches(src, /engine\.grade\(/g, () =>
        !/onChange\(of: scenePhase\)[^}]*engine\.voidSample\(\)/.test(src)),
    bad: "engine.grade(wasCorrect: true)",
    good: ".onChange(of: scenePhase) { _, p in if p != .active { engine.voidSample() } }\nengine.grade(wasCorrect: true)",
  },
  {
    id: "quick-session-retries",
    why: "On a cold launch a reminder tap arrives before the decks load (12f36bb). Whoever takes it must try again when decks.count changes.",
    where: VIEWS,
    find: (src) =>
      matches(src, /\.takeQuickSession\(/g, () => !/onChange\(of: decks\.count\)/.test(src)),
    bad: "router.takeQuickSession(from: deck)",
    good: ".onChange(of: decks.count) { _, _ in go() }\nrouter.takeQuickSession(from: deck)",
  },
  {
    id: "sort-says-its-order",
    why: "The footer claimed one order whatever the picker said (5c04b4e). A view with a sort picker must print sort.orderNote.",
    where: VIEWS,
    find: (src) => matches(src, /selection: \$sort\b/g, () => !/\bsort\.orderNote\b/.test(src)),
    bad: 'Picker("Sort by", selection: $sort) {}\nText("Fastest first.")',
    good: 'Picker("Sort by", selection: $sort) {}\nText(sort.orderNote)',
  },
  {
    id: "delete-decks-through-deckdeletion",
    why: "Deleting a deck by hand orphaned its stats (40f98a2) or took a same-named deck's file and history (26aa37a). Call DeckDeletion.delete.",
    where: (f) => SWIFT.test(f) && !/\/(DeckDeletion|DeckFileStore|DifficultyStore)\.swift$/.test(f),
    find: (src) =>
      matches(src, /\bcontext\.delete\(\s*(?:\w+\.)?decks?\b|DeckFileStore\.remove\(|\.removeDeck\(/gi),
    bad: "context.delete(decks[idx])",
    good: "DeckDeletion.delete([deck], in: context)\ncontext.delete(card)",
  },
  {
    id: "icon-needs-a-label",
    why: "VoiceOver cannot say what a bare symbol or a symbol beside a number means (0350476). Add .accessibilityLabel.",
    where: SWIFT,
    // An icon-only `label:`, or a Label whose title is a formatted value.
    find: (src) =>
      matches(
        src,
        /label:\s*\{\s*Image\(systemName:[^\n]*?\)\s*\}|\bLabel\((?:[\w.]+\(|"\\\([^"]*\)")[^\n]*systemImage:[^\n]*/g,
        (m) => !/^\s*(?:\.(?!accessibilityLabel)[^\n]*\s*)*\.accessibilityLabel\(/.test(src.slice(m.index + m[0].length)),
      ),
    bad: 'Label(Self.seconds(t.flip), systemImage: "hand.draw")\nText("x")',
    good: 'Label(Self.seconds(t.flip), systemImage: "hand.draw")\n  .accessibilityLabel("Time to flip")\nLabel("Start", systemImage: "play")',
  },
  {
    id: "submit-button-only",
    why: "A plain button stays live while its action runs, inviting a second approval (3ca2102). Use <SubmitButton>.",
    where: (f) => /^web\/src\/.*\.tsx$/.test(f) && !f.endsWith("/SubmitButton.tsx"),
    find: (src) => matches(src, /<button\b|<input\b[^>]*type="submit"/g),
    bad: '<button type="submit">Save</button>',
    good: "<SubmitButton>Save</SubmitButton>",
  },
  {
    id: "vercel-framework",
    why: "Without the preset Vercel looked for a static site and the deploy was empty (7a4f82d).",
    where: /^web\/vercel\.json$/,
    find: (src) => (JSON.parse(src).framework === "nextjs" ? [] : [0]),
    bad: "{}",
    good: '{"framework":"nextjs"}',
  },
  {
    id: "signing-in-project-yml",
    why: "Signing kept only in the generated project is wiped by the next xcodegen run (4b57592).",
    where: /^project\.yml$/,
    find: (src) =>
      /^\s+DEVELOPMENT_TEAM: \S/m.test(src) && /^\s+CODE_SIGN_STYLE: \S/m.test(src) ? [] : [0],
    bad: "settings:\n  base:\n    SWIFT_VERSION: 5",
    good: "  base:\n    DEVELOPMENT_TEAM: X\n    CODE_SIGN_STYLE: Automatic",
  },
  {
    id: "documented-test-command",
    why: "A test command copied into the README rotted: its simulator went away and it broke the keychain tests. Point at scripts/test-ios.sh.",
    where: /^(README|CONTEXT|CLAUDE)\.md$/,
    find: (src) => matches(src, /xcodebuild\s+test/g),
    bad: "xcodebuild test -project Vohe.xcodeproj",
    good: "scripts/test-ios.sh",
  },
];

const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { cwd: root, encoding: "utf8" })
  .split("\n")
  .filter(Boolean);
const read = (file) => readFileSync(join(root, file), "utf8");
/** Keeps offsets, so a reported line is the real one. */
const uncomment = (file, src) =>
  /\.(swift|tsx?)$/.test(file) ? src.replace(/(?<=^|\s)\/\/[^\n]*/g, (c) => " ".repeat(c.length)) : src;

const failures = [];
const fail = (where, id, why) => failures.push(`${where}\n    ${id}: ${why}`);

for (const rule of rules) {
  if (rule.find(rule.bad).length === 0) fail("scripts/guardrails.mjs", rule.id, "no longer catches its own `bad` example.");
  if (rule.find(rule.good).length > 0) fail("scripts/guardrails.mjs", rule.id, "rejects its own `good` example.");

  const applies = typeof rule.where === "function" ? rule.where : (f) => rule.where.test(f);
  const covered = files.filter(applies);
  if (covered.length === 0) fail("scripts/guardrails.mjs", rule.id, "matches no file any more. Point it at the new location.");
  for (const file of covered) {
    const src = uncomment(file, read(file));
    for (const at of rule.find(src)) fail(`${file}:${src.slice(0, at).split("\n").length}`, rule.id, rule.why);
  }
}

// Docs that name code must name code that exists (597a74b: seven documents had
// drifted, and both READMEs' layouts had lost files).
const swift = files.filter((f) => SWIFT.test(f)).map(read).join("\n");
const context = read("CONTEXT.md");
for (const [, type, member] of context.matchAll(/`([A-Z]\w+)\.([a-z]\w+)/g)) {
  if (!new RegExp(`\\b(class|struct|enum) ${type}\\b`).test(swift)) continue;
  if (!new RegExp(`\\b(var|let|func|case) ${member}\\b`).test(swift)) {
    fail("CONTEXT.md", "docs-name-real-code", `\`${type}.${member}\` is not in the source.`);
  }
}
for (const [readme, sources, name] of [
  ["README.md", /^Vohe\/.*\/(\w+)\.swift$/, (m) => m[1]],
  ["web/README.md", /^web\/((?:src\/lib|scripts|tests)\/[\w.]+)$/, (m) => m[1]],
]) {
  const text = read(readme);
  for (const m of files.map((f) => f.match(sources)).filter(Boolean)) {
    if (!text.includes(name(m))) fail(readme, "layout-lists-every-file", `the project layout does not mention ${name(m)}.`);
  }
}

if (failures.length > 0) {
  console.error(`${failures.join("\n")}\n\n${failures.length} guardrail failure(s).`);
  process.exit(1);
}
console.log(`Guardrails: ${rules.length} rules, ${files.length} files, all clear.`);
