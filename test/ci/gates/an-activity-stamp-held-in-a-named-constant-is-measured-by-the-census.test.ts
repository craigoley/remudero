// @not-a-rule-suite: drives the census and gardener with fixture text and a fixture checkout.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Crossing = {
  file: string;
  line: number;
  field: string;
  expiresAt: number;
  daysLeft: number;
  inherited?: boolean;
  verification?: { verdict: string };
};
type Measurement = { passed: boolean; pass: number; tests: number };
type CensusResult = { population: number; reported: Crossing[]; alreadyExpired: Crossing[]; exempt: Crossing[] };
// @ts-expect-error The JavaScript gate is outside the TypeScript project.
const { AGED_FIELDS, STALE_DAYS_OFFSET, censusExpiringFixtures, isBlocked, proveNearCrossings } = await import("#scripts/expiring-fixture-census.mjs") as {
  AGED_FIELDS: ReadonlyArray<{ field: string; offsetDays: number | string; consumers?: readonly string[]; readsWithRealClock?: (text: string) => boolean }>;
  STALE_DAYS_OFFSET: string;
  censusExpiringFixtures: (opts: {
    files: string[]; readFile: (file: string) => string; now: number; thresholdDays: number;
    marginDays?: number; readBaseFile?: (file: string) => string;
  }) => CensusResult;
  isBlocked: (result: CensusResult) => boolean;
  proveNearCrossings: (rows: Crossing[], run: (files: string[], days: number) => Map<string, Measurement>, control: number) => void;
};
const { DEFUSE_CONTROL_SHIFT_DAYS, gateGardenSpec, loadGateProbes } = await import("#src/lib/gate-gardener.js");

const FILE = "test/fix-lane/rmd-fix-resolves-a-prs-task-from-its-run-branch-as-the-sweep-does.test.ts";
const OTHER_FILE = "test/fix-lane/rmd-fix-never-reports-a-round-fixed-when-its-progress-judgment-failed.test.ts";
const BEFORE_21233 = [
  'const STAMP = "2026-11-14T16:41:24.000Z";',
  "const pr = {",
  "          updated_at: STAMP, head: { ref: c.head, sha: SHA }, auto_merge: null,",
  "};",
].join("\n");
const BEFORE_20913 = [
  'const STAMP = "2026-11-14T16:53:54.000Z";',
  "const prRest = {",
  '    updated_at: STAMP, mergeable_state: "blocked", head: { ref: branch, sha: head }, base: { ref: "main", sha: base }, auto_merge: null };',
  "const input = {",
  '    checksState: "red", unmetCriteria: [], priorStrikes: 1, lastActivityAt: STAMP,',
  "};",
].join("\n");
const NOW = Date.parse("2026-11-25T00:00:00Z");
const STALE_DAYS = 14;
const DAY = 86_400_000;
const HOUR_MS = 3_600_000;
const CROSSING = Date.parse("2026-11-28T16:41:24.000Z");
/** The same instant before a constant extraction: an inline seconds-only literal, as a base commit holds it. */
const LITERAL_BASE = BEFORE_21233
  .replace('const STAMP = "2026-11-14T16:41:24.000Z";\n', "")
  .replace("updated_at: STAMP", 'updated_at: "2026-11-14T16:41:24Z"');

function scan(text: string, opts: { file?: string; now?: number; thresholdDays?: number; marginDays?: number; base?: string } = {}) {
  const { file = FILE, now = NOW, thresholdDays = STALE_DAYS, marginDays, base } = opts;
  return censusExpiringFixtures({
    files: [file], readFile: () => text, now, thresholdDays, marginDays,
    readBaseFile: base === undefined ? undefined : () => base,
  });
}

function locations(rows: Crossing[]) {
  return rows.map(({ file, line, field, expiresAt }) => [file, line, field, expiresAt]);
}

test("W1-T15284 criterion 1: the historical sweep stamps cross at their policy age and keep base attribution", () => {
  const strict = scan(BEFORE_21233);
  assert.deepEqual(locations(strict.reported), [[FILE, 3, "updated_at", CROSSING]]);
  assert.equal(isBlocked(strict), true);

  const shorterPolicy = scan(BEFORE_21233, { thresholdDays: 10 });
  assert.deepEqual(locations(shorterPolicy.alreadyExpired), [[FILE, 3, "updated_at", Date.parse("2026-11-24T16:41:24.000Z")]]);
  assert.deepEqual(shorterPolicy.reported, []);

  const identical = scan(BEFORE_21233, { base: BEFORE_21233 });
  assert.deepEqual(identical.reported.map((row) => [row.line, row.inherited]), [[3, true]]);
  assert.equal(isBlocked(identical), false);

  // A routine extraction of an inline literal into a constant keeps the instant, so the stamp stays the base's.
  const inherited = scan(BEFORE_21233, { base: LITERAL_BASE });
  assert.deepEqual(inherited.reported.map((row) => [row.line, row.inherited]), [[3, true]]);
  assert.equal(isBlocked(inherited), false);
  const moved = scan(BEFORE_21233, { base: LITERAL_BASE.replace("16:41:24Z", "16:41:25Z") });
  assert.deepEqual(moved.reported.map((row) => row.inherited), [false], "a different instant on the base is not inherited");

  const other = scan(BEFORE_20913, { file: OTHER_FILE });
  const otherCrossing = Date.parse("2026-11-28T16:53:54.000Z");
  assert.deepEqual(locations(other.reported), [
    [OTHER_FILE, 3, "updated_at", otherCrossing],
    [OTHER_FILE, 5, "lastActivityAt", otherCrossing],
  ]);
});

test("W1-T15284 criterion 2: every aged field resolves named stamps with the nearest preceding binding", () => {
  const first = "2026-11-14T04:00:00.000Z";
  const second = "2026-11-15T04:00:00.000Z";
  const third = "2026-11-16T04:00:00.000Z";
  for (const row of AGED_FIELDS) {
    const text = [
      row.readsWithRealClock ? "noPrVerdictRowsFromLedger([], Date.now());" : `// ${row.consumers?.[0] ?? "unscoped field"}`,
      "const firstCase = () => {",
      `  const at = "${first}";`,
      `  const viaTemplate = { ${row.field}: \`\${at}\` };`,
      `  return { ${row.field}: at };`,
      "};",
      "const secondCase = () => {",
      "    const HOUR = 60 * 60_000;",
      `    const at = Date.parse("${second}");`,
      `    const unused = 0, date = new Date('${third}');`,
      `    const millis = new Date(\`${second}\`).getTime();`,
      `    const a = { ${row.field}: new Date(at).toISOString() };`,
      `    const b = { '${row.field}': date.toISOString() };`,
      `    const c = { "${row.field}": new Date(millis - 2 * HOUR).toISOString() };`,
      "};",
    ].join("\n");
    const result = scan(text, { now: Date.parse("2026-11-14T00:00:00.000Z"), marginDays: 21, base: text });
    const offset = (row.offsetDays === STALE_DAYS_OFFSET ? STALE_DAYS : Number(row.offsetDays)) * DAY;
    assert.deepEqual(result.reported.map((r) => [r.line, r.field, r.expiresAt, r.inherited]), [
      [4, row.field, Date.parse(first) + offset, true],
      [5, row.field, Date.parse(first) + offset, true],
      [12, row.field, Date.parse(second) + offset, true],
      [13, row.field, Date.parse(third) + offset, true],
      [14, row.field, Date.parse(second) + offset - 2 * 3_600_000, true],
    ], row.field);
  }
});

test("W1-T15284 criterion 2: attribution tracks each consumer of the same named ledger timestamp", () => {
  const base = [
    'const NOW = Date.parse("2026-11-24T12:00:00Z");',
    "const rows = [{ ts: new Date(NOW).toISOString() }];",
    "dispatchValueContextForSelection(rows);",
  ].join("\n");
  const text = `${base}\nnoPrVerdictRowsFromLedger(rows, Date.now());`;
  const result = scan(text, { base });
  assert.deepEqual(result.reported.map(row => [row.expiresAt, row.inherited]), [
    [Date.parse("2026-12-01T12:00:00Z"), true],
    [Date.parse("2026-11-27T12:00:00Z"), false],
  ]);
});

test("W1-T15284 criterion 2: a local unit built from another unit, and an anchor derived from an anchor, resolve", () => {
  const result = scan([
    "const caseWithChains = () => {",
    "  const MINUTE = 60_000;",
    "  const HOUR = 60 * MINUTE;",
    '  const T0 = Date.parse("2026-11-14T16:41:24.000Z");',
    "  const EARLIER = T0 - 2 * HOUR;",
    "  return [",
    "    { updated_at: new Date(T0 - 2 * HOUR).toISOString() },",
    "    { updated_at: EARLIER },",
    "  ];",
    "};",
  ].join("\n"));
  assert.deepEqual(locations(result.reported), [
    [FILE, 7, "updated_at", CROSSING - 2 * HOUR_MS],
    [FILE, 8, "updated_at", CROSSING - 2 * HOUR_MS],
  ]);
});

test("W1-T15284 criterion 3: only fixed, resolvable stamps are measured and exemptions still apply", () => {
  const result = scan([
    'const X = "2026-11-14T16:41:24.000Z";',
    "const liveMs = Date.now();",
    "const liveDate = new Date();",
    "function makeRow(parameter: string) {",
    "  const a = { updated_at: iso(X) };",
    "  const b = { updated_at: shift(X, 1) };",
    "  const c = { updated_at: new Date(X - MYSTERY).toISOString() };",
    "  const d = { updated_at: liveMs };",
    "  const e = { updated_at: liveDate.toISOString() };",
    "  const f = { updated_at: parameter };",
    "  const g = { updated_at: below };",
    "  const h = { updated_at: missing };",
    "  const i = { updated_at: X + suffix };",
    "  const j = { updated_at: X.toISOString().slice(0, 8) };",
    "  const k = { updated_at: new Date(X + 99999999999999999).toISOString() };",
    '  const below = "2026-11-14T16:41:24.000Z";',
    "  const waived = { updated_at: X }; // expiring-fixture: exempt -- pinned clock",
    "  // expiring-fixture: exempt -- pinned clock",
    "  return { updatedAt: X };",
    "}",
    "// const X = Date.now();",
    "/* const X = new Date(); */",
    "const positive = { lastActivityAt: X };",
    "function liveRow() {",
    "  const X = new Date();",
    "  return { lastActivityAt: X.toISOString() };",
    "}",
    "function shadowed(X: string) {",
    "  return { updated_at: X };",
    "}",
    'const STAMP = "2026-11-14T16:41:24.000Z";',
    "const helper = (STAMP: string) => {",
    "  return { updated_at: STAMP };",
    "};",
  ].join("\n"));
  assert.equal(result.population, 3);
  assert.deepEqual(locations(result.reported), [[FILE, 23, "lastActivityAt", CROSSING]]);
  assert.deepEqual(locations(result.exempt), [[FILE, 17, "updated_at", CROSSING], [FILE, 19, "updatedAt", CROSSING]]);
});

test("W1-T15284 criterion 3: a parameter, let, loop, catch or closed-block binding never resolves to an outer constant", () => {
  const result = scan([
    'const STAMP = "2026-11-14T16:41:24.000Z";',
    "const viaExpression = (STAMP: string) => ({ updated_at: STAMP });",
    "const viaBareArrow = STAMP => ({",
    "  updated_at: STAMP,",
    "});",
    "function multiLine(",
    "  STAMP: string,",
    ") {",
    "  return { updated_at: STAMP };",
    "}",
    "const destructured = ({ STAMP }: { STAMP: string }) => {",
    "  return { updated_at: STAMP };",
    "};",
    "const fromLet = () => {",
    '  let STAMP = "2026-11-14T16:41:24.000Z";',
    "  STAMP = new Date().toISOString();",
    "  return { updated_at: STAMP };",
    "};",
    "for (const STAMP of liveStamps) {",
    "  rows.push({ updated_at: STAMP });",
    "}",
    "const siblings = () => {",
    "  {",
    '    const at = "2026-11-14T16:41:24.000Z";',
    "  }",
    "  return { updated_at: at };",
    "};",
    "class Fixture {",
    "  row(STAMP: string) {",
    "    return { updated_at: STAMP };",
    "  }",
    "}",
    "try { run(); } catch (STAMP) {",
    "  rows.push({ updated_at: STAMP });",
    "}",
    "const outer = { updated_at: STAMP };",
  ].join("\n"));
  assert.equal(result.population, 1, "only the read outside every shadowing binding is measured");
  assert.deepEqual(locations(result.reported), [[FILE, 36, "updated_at", CROSSING]]);
});

test("W1-T15284 criteria 2 and 3: a read resolves the preceding binding at its exact source position", () => {
  const result = scan([
    'const STAMP = "2026-11-14T16:41:24.000Z";',
    'const café = 0; const SAME_LINE = STAMP; const row = { updated_at: SAME_LINE };',
    'if (café) { const STAMP = Date.now(); } const outside = { updated_at: STAMP };',
    'if (café) {',
    '  const beforeShadow = { updated_at: STAMP };',
    '  const STAMP = Date.now();',
    '}',
    'function fakeDate(Date: typeof globalThis.Date) {',
    '  const dynamic = Date.parse("2026-11-14T16:41:24.000Z");',
    '  return { updated_at: dynamic };',
    '}',
  ].join("\n"));
  assert.deepEqual(locations(result.reported), [
    [FILE, 2, "updated_at", CROSSING],
    [FILE, 3, "updated_at", CROSSING],
  ]);
});

test("W1-T15284 criteria 2 and 3: JavaScript coercion and shadowed constructors cannot invent stamps", () => {
  const result = scan([
    'const STAMP = "2026-11-14T16:41:24.000Z";',
    'const COPY = STAMP;',
    'const MISSING = new Date();',
    'const fabricated = STAMP - 1;',
    'const rejected = { updated_at: fabricated };',
    'const wrongReceiver = { updated_at: STAMP.toISOString() };',
    'const ms = Date.parse(STAMP);',
    'const numericTemplate = { updated_at: `${ms}` };',
    'function shadow(Date: typeof globalThis.Date) {',
    '  return { updated_at: new Date(STAMP).toISOString() };',
    '}',
    'updated_at: STAMP;',
    'const valid = { updated_at: new Date((ms - 1)).toISOString() };',
    'const text = { updated_at: COPY };',
    'const dynamic = { updated_at: MISSING.toISOString() };',
    'const divided = ms / 1;',
    'const unsupported = { updated_at: divided };',
  ].join("\n"));
  assert.equal(result.population, 2);
  assert.deepEqual(locations(result.reported), [
    [FILE, 13, "updated_at", CROSSING - 1],
    [FILE, 14, "updated_at", CROSSING],
  ]);
});

test("W1-T15284 criterion 3: malformed ledger fragments with no recoverable bindings produce no stamps", () => {
  const prefix = [
    'const FIXED = Date.parse("2026-11-24T12:00:00Z");',
    "dispatchValueContextForSelection(rows);",
    "const broken = ;",
  ].join("\n");
  for (const suffix of [
    "const row = { ts: new Date(FIXED).toISOString() };",
    "  ts: new Date(FIXED).toISOString(),",
    "// Ledger example: `ts: new Date(FIXED).toISOString()`",
  ]) {
    assert.equal(scan(`${prefix}\n${suffix}`).population, 0);
  }
});

test("W1-T15284 criterion 3: legacy dispatch comments still measure the timestamp in their actual scope", () => {
  const text = [
    'const NOW = Date.parse("2026-11-24T12:00:00Z");',
    "const DAY = 86_400_000;",
    "dispatchValueContextForSelection(rows);",
    "// Ledger example: `ts: new Date(NOW - DAY).toISOString()`",
    "function live(NOW: number) {",
    "  // Shadowed example: `ts: new Date(NOW - DAY).toISOString()`",
    "}",
  ].join("\n");
  const result = scan(text);
  assert.equal(result.population, 1);
  assert.deepEqual(locations(result.reported), [[FILE, 4, "ts", Date.parse("2026-11-30T12:00:00Z")]]);
});

test("W1-T15284 criterion 4: the near-crossing verdict controls charging a named sweep stamp, inherited or not", () => {
  // The literal base is the same instant spelled inline: the stamp is the base's, so only the shifted run may charge it.
  for (const [label, base] of [["no base", undefined], ["identical base", BEFORE_21233], ["literal base", LITERAL_BASE]] as const) {
    for (const survivesShift of [false, true]) {
      const result = scan(BEFORE_21233, { now: CROSSING - 0.5 * DAY, base });
      const inherited = base === undefined ? undefined : true;
      assert.deepEqual(result.reported.map((row) => [row.line, row.inherited, row.daysLeft]), [[3, inherited, 0.5]], label);
      assert.equal(isBlocked(result), false, `${label}: a near crossing needs a verdict before it can block`);
      const calls: Array<[string[], number]> = [];
      proveNearCrossings(result.reported, (files, days) => {
        calls.push([files, days]);
        const passed = days === DEFUSE_CONTROL_SHIFT_DAYS || survivesShift;
        return new Map(files.map((file) => [file, { passed, pass: Number(passed), tests: 1 }]));
      }, DEFUSE_CONTROL_SHIFT_DAYS);
      assert.deepEqual(calls, [[[FILE], DEFUSE_CONTROL_SHIFT_DAYS], [[FILE], 2]], label);
      // Still reported either way: an injected-clock stamp is measured, and its green shifted run is what clears it.
      assert.deepEqual(result.reported.map((row) => [row.line, row.verification?.verdict]),
        [[3, survivesShift ? "shifted_passed" : "confirmed"]], label);
      assert.equal(isBlocked(result), !survivesShift, label);
    }
  }
});

test("W1-T15284 criterion 4: a failed control or absent shifted result cannot confirm a named crossing", () => {
  for (const base of [undefined, BEFORE_21233]) {
    for (const failedControl of [true, false]) {
      const result = scan(BEFORE_21233, { now: CROSSING - 0.5 * DAY, base });
      proveNearCrossings(result.reported, (files, days) => {
        if (days !== DEFUSE_CONTROL_SHIFT_DAYS) return new Map();
        return new Map(files.map((file) => [file, { passed: !failedControl, pass: Number(!failedControl), tests: 1 }]));
      }, DEFUSE_CONTROL_SHIFT_DAYS);
      assert.equal(result.reported[0]?.verification?.verdict, failedControl ? "control_failed" : "run_error");
      assert.equal(isBlocked(result), false);
    }
  }
});

test("W1-T15284 criterion 5: the gardener sees the stamp at merge time and files only the confirmed crossing", async (t) => {
  const probes = await loadGateProbes(REPO_ROOT);
  for (const survivesShift of [false, true]) {
    const repo = gitRepo({ kind: "named-clock-stamp", scope: t });
    const put = (path: string, text: string) => {
      const fullPath = join(repo.dir, path);
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, text);
    };
    put(FILE, BEFORE_21233);
    put("scripts/source-size-baseline.json", "{}\n");
    put("scripts/comment-load-baseline.json", "{}\n");
    put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0}\n');
    put(".github/workflows/ci-gate.yml", 'jobs:\n  ci-gate:\n    env:\n      REQUIRED: >-\n        [\n        "ci"\n        ]\n      ADVISORY: >-\n        [\n        "dashboard"\n        ]\n');
    put("plan/tasks.yaml", "[]\n");
    repo.git("add", ".");
    repo.git("commit", "-qm", "seed named-stamp gardener fixture");
    put("state/GATE_OFF-compress", "");
    put("state/GATE_OFF-false-positive", "");

    const unconfirmed: Array<Record<string, unknown> | undefined> = [];
    const calls: Array<[string, number]> = [];
    const spec = gateGardenSpec({
      repoRoot: repo.dir, stateDir: join(repo.dir, "state"), clock: fixedClock(Date.parse("2026-11-15T04:42:44Z")), seed: 1,
      log: (step, extra) => {
        if (step === "gate_garden.defuse_unconfirmed") unconfirmed.push(extra);
      },
      openWorkspace: () => assert.fail("inventory must not file"),
    }, probes, {
      thresholdDays: STALE_DAYS, openOrigins: () => [],
      runSuite: (file, days) => {
        calls.push([file, days]);
        return days === DEFUSE_CONTROL_SHIFT_DAYS || survivesShift;
      },
    });
    const actions = spec.inventory().candidates.filter((action) => action.class === "defuse");
    assert.deepEqual(actions.map((action) => action.target), survivesShift ? [] : [`expiring-fixture:${FILE}`]);
    assert.deepEqual(calls, [[FILE, DEFUSE_CONTROL_SHIFT_DAYS], [FILE, 15]]);
    assert.deepEqual(unconfirmed, survivesShift ? [{
      file: FILE, line: 3, crossingDate: "2026-11-28T16:41:24.000Z", outcome: "shifted_passed",
    }] : []);
  }
});
