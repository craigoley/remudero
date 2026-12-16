// test/a-count-assertion-names-its-members.test.ts — W1-T2527: a bare `.length` count over a
// shared table is the one merge shape git cannot see.
//
// MEASURED, NOT HYPOTHETICAL (task rationale). #3331 (W1-T2488) and #3335 (W1-T2491) each added
// one entry to `FAST_GATE_STEPS` (src/lib/ci-parity.ts). Three suites asserting that table's exact
// membership via `deepEqual` over a sorted script list conflicted on merge, because two authors
// adding DIFFERENT members wrote DIFFERENT text — caught, by hand, the normal way. One assertion
// did not conflict and was wrong anyway:
//
//     test/fast-gate-admits-the-census-class.test.ts
//     assert.equal(result.steps.length, 8);
//
// Main read 8 (seven pre-existing steps plus one gate). #3331 read 8 (seven plus a different one).
// IDENTICAL TEXT, so git auto-merged it with no marker, and the merged tree's real count was 9. It
// failed at runtime -- `expected: 8, actual: 9` -- after a clean merge, in a file whose other
// assertions about the same table had just been resolved by hand.
//
// THE PROPERTY THAT SEPARATES SAFE FROM UNSAFE. A `deepEqual` over a table's members conflicts
// when two authors add different members, because they write different text. A bare `.length`
// count collapses both additions to the same number, so the textual merge has nothing to see. The
// count is not redundant with the member list -- it is strictly weaker AND strictly more
// dangerous, because it is the only form whose conflict is invisible.
//
// SCOPED OR IT BECOMES A BASELINE. A blanket "no `.length` assertion anywhere" would flag hundreds
// of legitimate uses (a mock recorder's call count, checked once, is not a shared table two PRs
// would ever race on) and force a silently growing exemption list -- the failure mode
// scripts/task-id-existence-check.mjs's own header names. The hazard this file detects is
// narrower and STATABLE: a count assertion over a MODULE-LEVEL TABLE (a top-level `const`/`let`,
// the FAST_GATE_STEPS shape) that the same file ALSO compares through `deepEqual`/
// `deepStrictEqual`, whether that table is the actual or expected argument. This catches both a
// shared table whose members are separately enumerated and a test-local baseline list compared
// with a production registry. In either shape the count adds no coverage beyond the member
// comparison, and adds a silent merge hazard on top. A count over a table that is the ONLY thing
// asserted about it, or a count over an ordinary per-test local (a `calls`/`seen` recorder scoped
// inside one `test(...)` body, never declared at module scope, and so never shared across two
// concurrent PRs the way a table is) is legitimate and must not be flagged -- see the negative
// fixture below.
//
// RE-DERIVED, NOT TRUSTED (task rationale, "RE-DERIVE THE POPULATION..."). Running this exact
// detector over `git ls-files`-tracked test/**/*.test.ts at sha 7e86a241 (886 files) finds ZERO
// matches: the corpus is clean under this rule today. That is why this file carries no baseline
// or grandfather table -- unlike test/catch-erasure-ratchet.test.ts or
// test/bound-kind-declared.test.ts, there is nothing pre-existing to grandfather. The rule starts
// at zero and stays there.
//
// WHY A TEST, NOT A GATE SCRIPT (task rationale, "WHY A TEST AND NOT A GATE SCRIPT"). Registering
// a new `scripts/*.mjs` gate would itself need a source edit beside its own rule logic -- the
// circularity W1-T2521 files. A suite that walks `test/**` and asserts a property of the corpus
// needs no registration: `ci` already runs every test file. test/config-reader-seams.test.ts and
// the census suites (test/bound-kind-declared.test.ts, test/catch-erasure-ratchet.test.ts) already
// have this shape; this file joins them.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync, type Dirent } from "node:fs";
import { join, sep } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { assertInspected } from "#test/helpers/inspected-population.js";

// ──────────────────────────────────────── the detector ────────────────────────────────────────

/** A count assertion this rule considers unsafe: a literal `.length`/`.size` assertion over a
 *  module-level table that this file also compares through `deepEqual`/`deepStrictEqual`. */
interface UnsafeCountAssertion {
  file: string;
  line: number;
  receiver: string;
}

/** The leading identifier of a member chain: `FAST_GATE_STEPS` from `FAST_GATE_STEPS.map(...)`,
 *  `result` from `result.steps`. */
function baseIdent(receiver: string): string {
  return receiver.split(".")[0];
}

const COUNT_RE = /assert\.(?:equal|strictEqual)\(\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.(?:length|size)\s*,\s*(\d+)\s*[,)]/g;
const DEEP_CALL_RE = /assert\.(?:deepEqual|deepStrictEqual)\s*\(/g;

/** A top-level (column-0) `const`/`let` declaration -- never a `test(...)` body's local. */
const TOP_LEVEL_DECL_RE = /^(?:export )?(?:const|let)\s+([A-Za-z_$][\w$]*)/gm;

/** Preserve offsets and line numbers while excluding comments and quoted examples. */
function maskNonCode(source: string): string {
  let out = "";
  let quote = "";
  let escaped = false;
  let lineComment = false;
  let blockComment = false;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    const next = source[i + 1];
    if (quote) {
      out += char === "\n" ? "\n" : " ";
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === quote) quote = "";
    } else if (lineComment) {
      out += char === "\n" ? "\n" : " ";
      if (char === "\n") lineComment = false;
    } else if (blockComment) {
      out += char === "\n" ? "\n" : " ";
      if (char === "*" && next === "/") {
        out += " ";
        i++;
        blockComment = false;
      }
    } else if (char === "/" && next === "/") {
      out += "  ";
      i++;
      lineComment = true;
    } else if (char === "/" && next === "*") {
      out += "  ";
      i++;
      blockComment = true;
    } else if (char === "'" || char === '"' || char === "`") {
      quote = char;
      out += " ";
    } else {
      out += char;
    }
  }
  return out;
}

/** Split a call's arguments at commas that are not nested in (), [] or {}. */
function callArguments(source: string, openParen: number): string[] {
  const args: string[] = [];
  const stack: string[] = [")"];
  const matching: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
  let start = openParen + 1;
  for (let i = start; i < source.length; i++) {
    const char = source[i];
    if (matching[char]) {
      stack.push(matching[char]);
    } else if (char === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) {
        args.push(source.slice(start, i).trim());
        return args;
      }
    } else if (char === "," && stack.length === 1) {
      args.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  return [];
}

function findAll(re: RegExp, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) out.push(match);
  return out;
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function identifiersIn(source: string): string[] {
  return [...source.matchAll(/[A-Za-z_$][\w$]*/g)]
    .filter((match) => source[match.index - 1] !== ".")
    .map((match) => match[0]);
}

/** The rule defaults to matching the same module table on a deep-comparison side; disabling that
 *  condition is used only by the negative fixture to prove it is load-bearing. */
function unsafeCountAssertions(rawSource: string, file: string, opts: { requireSameReceiver?: boolean } = {}): UnsafeCountAssertion[] {
  const requireSameReceiver = opts.requireSameReceiver ?? true;
  const source = maskNonCode(rawSource);
  const topLevelTables = new Set(findAll(TOP_LEVEL_DECL_RE, source).map((m) => m[1]));
  const deepEqualBases = new Set<string>();
  for (const call of findAll(DEEP_CALL_RE, source)) {
    const openParen = call.index + call[0].lastIndexOf("(");
    for (const argument of callArguments(source, openParen).slice(0, 2)) {
      for (const name of identifiersIn(argument)) {
        if (topLevelTables.has(name)) deepEqualBases.add(name);
      }
    }
  }

  const anyTableEnumeratedInFile = deepEqualBases.size > 0;
  const out: UnsafeCountAssertion[] = [];
  for (const match of findAll(COUNT_RE, source)) {
    const receiver = match[1];
    const base = baseIdent(receiver);
    if (!topLevelTables.has(base)) continue; // ordinary per-test locals are not shared tables
    const flagged = requireSameReceiver ? deepEqualBases.has(base) : anyTableEnumeratedInFile;
    if (flagged) out.push({ file, line: lineOf(source, match.index), receiver });
  }
  return out;
}

/** A rule suite running beside this one copies the repo into a test/mutants-XXXXXX/ shadow (14,603 files on
 *  2026-12-15) and removes it when done, so the untracked listing passed execFileSync's 1 MiB default and
 *  every PR's rule-checks failed with ENOBUFS; with the buffer raised, the shadow's own .test.ts files,
 *  written after the listing ran, were counted as tracked. Like every other walker of test/, this one skips
 *  `mutants-*` (#15177), and both listings take the 64 MiB cap the repo's other git listings use: the
 *  tracked listing alone is ~0.9 MiB. */
const LISTING_BUFFER_BYTES = 1 << 26;
const isMutantShadow = (name: string) => name.startsWith("mutants-");
/** W1-T16920: the directory reader the independent count walks with, so a test can stand in a shadow that another
 *  shard removes mid-walk. */
type ReadDir = (dir: string) => Dirent[];
const readDir: ReadDir = (dir) => readdirSync(dir, { withFileTypes: true });

function trackedTestFiles(root: string): string[] {
  const listing = execFileSync("git", ["-C", root, "ls-files"], { encoding: "utf8", maxBuffer: LISTING_BUFFER_BYTES });
  return listing
    .split("\n")
    .filter(Boolean)
    .filter((p) => /^test\/.*\.test\.ts$/.test(p));
}

function independentlyCountTests(root: string, read: ReadDir = readDir): number {
  // Filesystem traversal is independent of the index listing under test. Remove untracked
  // files (including ignored scratch) to compare the same tracked-file population.
  const untracked = new Set(execFileSync("git", ["-C", root, "ls-files", "--others", "-z", "--", "test", ":(exclude)test/mutants-*"],
    { encoding: "utf8", maxBuffer: LISTING_BUFFER_BYTES }).split("\0"));
  let count = 0;
  const queue = ["test"];
  for (let dir = queue.shift(); dir !== undefined; dir = queue.shift()) {
    for (const entry of read(join(root, dir))) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory() && !isMutantShadow(entry.name)) queue.push(rel);
      else if (entry.isFile() && entry.name.endsWith(".test.ts") && !untracked.has(rel)) count += 1;
    }
  }
  return count;
}

function scanRepo(root: string, files: string[]): UnsafeCountAssertion[] {
  const violations: UnsafeCountAssertion[] = [];
  for (const file of files) {
    violations.push(...unsafeCountAssertions(readFileSync(join(root, file), "utf8"), file));
  }
  return violations;
}

// ══════════════════ acceptance: "a count assertion over a collection the same test ═════════════
// ══════════════════ also enumerates with deepEqual is flagged, naming the file and line" ═══════

const POSITIVE_FIXTURE = [
  "const FIXTURE_TABLE = [1, 2, 3];",
  "",
  'test("counts and enumerates the same table in one test", () => {',
  "  assert.equal(FIXTURE_TABLE.length, 3);",
  "  assert.deepEqual(FIXTURE_TABLE, [1, 2, 3]);",
  "});",
  "",
].join("\n");

test("a count assertion over a table the SAME test also enumerates with deepEqual is flagged, naming the file and the line", () => {
  const hits = unsafeCountAssertions(POSITIVE_FIXTURE, "fixture/positive.test.ts");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, "fixture/positive.test.ts");
  assert.equal(hits[0].receiver, "FIXTURE_TABLE");
  assert.equal(hits[0].line, POSITIVE_FIXTURE.split("\n").findIndex((l) => l.includes(".length")) + 1);
});

// ══════════════════ acceptance: "a count assertion that is the only assertion about its ════════
// ══════════════════ collection is NOT flagged" ══════════════════════════════════════════════════

// LONELY_TABLE is counted and never otherwise enumerated -- legitimate, must not be flagged.
// OTHER_TABLE is a second top-level table, enumerated by deepEqual in a DIFFERENT test, so this
// fixture also proves the rule is specific to the SAME receiver, not "any deepEqual in the file"
// (that broader, wrong version is exercised directly by the load-bearing test below).
const NEGATIVE_FIXTURE = [
  "const LONELY_TABLE = [1, 2, 3];",
  'const OTHER_TABLE = ["a", "b"];',
  "",
  'test("counts the lonely table, the only assertion made about it", () => {',
  "  assert.equal(LONELY_TABLE.length, 3);",
  "});",
  "",
  'test("enumerates an unrelated table", () => {',
  '  assert.deepEqual(OTHER_TABLE, ["a", "b"]);',
  "});",
  "",
].join("\n");

test("a count assertion that is the only assertion about its collection is NOT flagged", () => {
  const hits = unsafeCountAssertions(NEGATIVE_FIXTURE, "fixture/negative.test.ts");
  assert.equal(hits.length, 0, `expected no hits, got: ${JSON.stringify(hits)}`);
});

const TEST_LOCAL_BASELINE_FIXTURE = [
  'const BASELINE_COMMAND_NAMES = ["a", "b"];',
  'const BASELINE_LABELS = new Set(["x", "y"]);',
  'const COMMANDS = ["a", "b"];',
  'const LABELS = new Set(["x", "y"]);',
  'test("the test-local inventory is reviewed", () => {',
  "  assert.deepStrictEqual([...COMMANDS.map((command, index) => [command, index])].sort(), BASELINE_COMMAND_NAMES);",
  "  assert.equal(BASELINE_COMMAND_NAMES.length, 2);",
  "  assert.deepEqual(LABELS, BASELINE_LABELS);",
  "  assert.equal(BASELINE_LABELS.size, 2);",
  "});",
  "",
].join("\n");

test("W1-T4474: a literal count over a test-local baseline list is named", () => {
  const file = "fixture/test-local-baseline.test.ts";
  const hits = unsafeCountAssertions(TEST_LOCAL_BASELINE_FIXTURE, file);
  assert.deepEqual(hits, [
    { file, line: 7, receiver: "BASELINE_COMMAND_NAMES" },
    { file, line: 9, receiver: "BASELINE_LABELS" },
  ]);
});

test("quoted or commented lookalikes are not treated as executable count and deep-comparison assertions", () => {
  const source = [
    "const REGISTRY = [\"a\", \"b\"];",
    "const BASELINE = [\"a\", \"b\"];",
    'test("an example is not an assertion", () => {',
    '  const example = "assert.deepEqual(REGISTRY, BASELINE); assert.equal(BASELINE.length, 2);";',
    "  // assert.deepEqual(REGISTRY, BASELINE);",
    "  assert.equal(BASELINE.length, 2);",
    "});",
  ].join("\n");
  assert.deepEqual(unsafeCountAssertions(source, "fixture/lookalikes.test.ts"), []);
});

test("an ordinary per-test local (never a module-level table) is never flagged, even when the same test both counts and deepEquals it -- the mock-recorder shape this rule must not treat as hazardous", () => {
  const localVarFixture = [
    'test("records calls", () => {',
    "  const calls = recordCalls();",
    "  assert.equal(calls.length, 2);",
    "  assert.deepEqual(calls, [1, 2]);",
    "});",
    "",
  ].join("\n");
  const hits = unsafeCountAssertions(localVarFixture, "fixture/local-var.test.ts");
  assert.equal(hits.length, 0, `expected no hits for a per-test local, got: ${JSON.stringify(hits)}`);
});

// ══════════════════ acceptance: "the real #3331-versus-#3335 shape is reproduced as a ══════════
// ══════════════════ fixture and flagged, so the rule is anchored to the incident" ═══════════════

// The FAST_GATE_STEPS shape: a shared, module-level table two PRs each add one entry to. One test
// (structurally identical to the pre-incident test/fast-gate-admits-the-census-class.test.ts)
// asserts only the count; a DIFFERENT test in the same file asserts the exact membership via
// deepStrictEqual -- the assertion whose conflict would have caught a bad merge, had the count
// assertion beside it been reviewed as redundant with it instead of standing alone.
const INCIDENT_FIXTURE = [
  "const FAST_GATE_STEPS = [",
  '  { job: "a" }, { job: "b" }, { job: "c" }, { job: "d" },',
  '  { job: "e" }, { job: "f" }, { job: "g" }, { job: "h" },',
  "];",
  "",
  'test("the fast gate runs exactly eight steps", () => {',
  "  assert.equal(FAST_GATE_STEPS.length, 8);",
  "});",
  "",
  'test("the fast gate runs exactly these eight steps", () => {',
  "  assert.deepStrictEqual(",
  "    FAST_GATE_STEPS.map((s) => s.job).sort(),",
  '    ["a", "b", "c", "d", "e", "f", "g", "h"],',
  "  );",
  "});",
  "",
].join("\n");

test("the #3331-versus-#3335 shape (a shared table counted in one test, enumerated by deepEqual in another) is reproduced as a fixture and flagged", () => {
  const hits = unsafeCountAssertions(INCIDENT_FIXTURE, "fixture/incident.test.ts");
  assert.equal(hits.length, 1, `expected the bare count assertion to be flagged, got: ${JSON.stringify(hits)}`);
  assert.equal(hits[0].receiver, "FAST_GATE_STEPS");
});

// ══════════════════ acceptance: "the suite runs over the live test/ tree and reports what ═══════
// ══════════════════ it finds, so the rule is not vacuous over an empty corpus" ══════════════════

test("scanning the live, git-tracked test/ tree is not vacuous (it walks a real, sizeable corpus) and reports zero unsafe count assertions -- measured at sha 7e86a241, 886 tracked test/**/*.test.ts files, no pre-existing hit to grandfather", () => {
  const files = trackedTestFiles(REPO_ROOT);
  assertInspected("count-assertion test corpus", files.length, independentlyCountTests(REPO_ROOT));

  const violations = scanRepo(REPO_ROOT, files);
  assert.equal(violations.length, 0, `unexpected unsafe count assertion(s) -- re-derive rather than trust this: ${JSON.stringify(violations)}`);
});

// ══════════════════ acceptance: "removing the co-location condition makes the negative ═════════
// ══════════════════ fixture flag too, proving the condition is load-bearing" ════════════════════

test("removing the co-location condition (matching the SAME receiver) makes the negative fixture flag too -- proving the condition is load-bearing, not decorative", () => {
  const guarded = unsafeCountAssertions(NEGATIVE_FIXTURE, "fixture/negative.test.ts");
  assert.equal(guarded.length, 0, "with the condition in place, LONELY_TABLE must not be flagged");

  const unguarded = unsafeCountAssertions(NEGATIVE_FIXTURE, "fixture/negative.test.ts", { requireSameReceiver: false });
  assert.equal(
    unguarded.length,
    1,
    "with the same-receiver requirement removed, LONELY_TABLE's count assertion is wrongly flagged merely because SOME table (OTHER_TABLE) is enumerated somewhere in the file",
  );
  assert.equal(unguarded[0].receiver, "LONELY_TABLE");
});

// ══════════════════ W1-T16920: the independent count never enters a mutant shadow ══════════════════

test("W1-T16920 criterion 1: the independent count never enters a mutants-* shadow, so one vanishing mid-walk cannot throw", (t) => {
  const repo = gitRepo({ scope: t, kind: "count-mutant-shadow" });
  mkdirSync(join(repo.dir, "test"), { recursive: true });
  writeFileSync(join(repo.dir, "test/a.test.ts"), "export {};\n");
  repo.git("add", "test/a.test.ts");
  repo.git("commit", "--quiet", "-m", "one tracked suite");
  mkdirSync(join(repo.dir, "test/mutants-planted/test/fix-lane"), { recursive: true });
  writeFileSync(join(repo.dir, "test/mutants-planted/b.test.ts"), "export {};\n");
  // The CI race made deterministic: another shard has removed this shadow, so reading anything inside it fails.
  const vanished: ReadDir = (dir) => {
    if (dir.includes(`${sep}mutants-`)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${dir}'`), { code: "ENOENT" });
    }
    return readDir(dir);
  };
  const enterEverything = (dir: string): number =>
    vanished(dir).reduce((n, entry) => n + (entry.isDirectory() ? enterEverything(join(dir, entry.name)) : 1), 0);
  assert.throws(() => enterEverything(join(repo.dir, "test")), /ENOENT/,
    "positive control: a walk that enters the shadow throws, as the recursive readdir before #22281 did in CI");
  assert.equal(independentlyCountTests(repo.dir, vanished), 1, "only the tracked suite outside the shadow is counted");
});

/**
 * W1-T17053: every *.test.ts under `root`/test outside mutants-*, as `find` lists them. `-prune` keeps find out of a shadow,
 * but find still examines the shadow's name after reading it from test/, so a shadow removed in between is reported as
 * missing and find exits 1 with a whole listing. Only that error is accepted. GNU find quotes the path, BSD find does not.
 */
function findListing(root: string, find = "find"): string[] {
  const run = spawnSync(find, ["test", "-name", "mutants-*", "-prune", "-o", "-type", "f", "-name", "*.test.ts", "-print"],
    { cwd: root, encoding: "utf8", maxBuffer: LISTING_BUFFER_BYTES });
  if (run.error) throw run.error;
  const errors = run.stderr.split("\n").filter(Boolean);
  const vanishedShadow = /^find: ['\u2018]?test\/mutants-[^/'\u2019:]+['\u2019]?: No such file or directory$/;
  if (run.status !== 0 && !(run.status === 1 && errors.length > 0 && errors.every((line) => vanishedShadow.test(line)))) {
    throw new Error(`find exited ${run.status ?? run.signal}: ${errors.join("; ") || "it printed no error"}`);
  }
  return run.stdout.split("\n").filter(Boolean);
}

test("W1-T16920 criterion 2: over the real tree the walk counts every tracked suite outside mutants-*, as an independent find does", () => {
  const found = findListing(REPO_ROOT);
  const untracked = new Set(execFileSync("git", ["-C", REPO_ROOT, "ls-files", "--others", "-z", "--", "test", ":(exclude)test/mutants-*"],
    { encoding: "utf8", maxBuffer: LISTING_BUFFER_BYTES }).split("\0"));
  const tracked = found.filter((path) => !untracked.has(path)).length;
  assert.ok(tracked > 500, `the real tree is a sizeable corpus (${tracked})`);
  assert.equal(independentlyCountTests(REPO_ROOT), tracked);
});

/** A stand-in `find` that lists one suite, prints `errors` and exits `code`. */
function standInFind(dir: string, errors: string[], code: number): string {
  const path = join(dir, "find");
  writeFileSync(join(dir, "errors"), errors.map((line) => `${line}\n`).join(""));
  writeFileSync(path, `#!/bin/sh\necho test/a.test.ts\ncat ${JSON.stringify(join(dir, "errors"))} >&2\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("W1-T17053 criterion 1: the control listing keeps its files when a mutants-* shadow vanishes while find runs", (t) => {
  const { dir } = ownedFixtureDir(t, "find-vanished-shadow");
  // The first is the line CI recorded on #22434 (run 49714702681); the others are the same error in curly quotes and from BSD find.
  for (const error of ["find: 'test/mutants-OMAtSh': No such file or directory", "find: \u2018test/mutants-OMAtSh\u2019: No such file or directory",
    "find: test/mutants-OMAtSh: No such file or directory"]) {
    assert.deepEqual(findListing(dir, standInFind(dir, [error, error], 1)), ["test/a.test.ts"], error);
  }
});

test("W1-T17053 criterion 2: any other find error still throws, with find's own message", (t) => {
  const { dir } = ownedFixtureDir(t, "find-other-error");
  const shadow = "find: 'test/mutants-OMAtSh': No such file or directory";
  for (const [errors, code, message] of [
    [["find: 'test/plan': No such file or directory"], 1, /test\/plan/],
    [[shadow, "find: 'test/mutants-OMAtSh/test': No such file or directory"], 1, /mutants-OMAtSh\/test/],
    [["find: 'test/mutants-OMAtSh': Permission denied"], 1, /Permission denied/],
    [[shadow], 2, /find exited 2/],
    [[], 1, /it printed no error/],
  ] as Array<[string[], number, RegExp]>) {
    assert.throws(() => findListing(dir, standInFind(dir, errors, code)), message, JSON.stringify(errors));
  }
  assert.throws(() => findListing(dir, join(dir, "absent")), /ENOENT/, "a find that cannot start is not an empty listing");
});
