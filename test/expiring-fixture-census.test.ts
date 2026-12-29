// @not-a-rule-suite: tests fixture census behavior.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { dirname, join as joinPath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse as parseYaml } from "yaml";
import { runSuiteShifted, runSuitesShifted } from "#src/lib/gate-gardener.js";
import { REPO_ROOT as PROJECT_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject — this suite tests a census whose subject is source-code text.
// `scripts/**` sits OUTSIDE tsconfig's `include`, so a STATIC import of the .mjs is a TS7016 and
// fails typecheck — the same reason test/a-source-file-cannot-outgrow-its-baseline.test.ts reaches
// its script this way. A dynamic specifier is not statically resolved, so this loads the REAL
// module with no shadow copy that could drift from it.
const REPO_ROOT = joinPath(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = joinPath(REPO_ROOT, "scripts", "expiring-fixture-census.mjs");
// The one top-level await in this file. Under --test-force-exit, which CI and the reviewer pass, a later one can end the
// run before the tests below it have finished.
const {
  AGED_FIELDS,
  EXEMPT_MARKER,
  MARGIN_DAYS,
  NEAR_CROSSING_HOURS,
  RECORDED_POPULATION_BY_FILE,
  KNOWN_UNCOVERED_CLOCK_FIELDS,
  assertFieldListComplete,
  assertFieldsStillAged,
  censusExpiringFixtures,
  discoverClockAgedFields,
  emitCiReport,
  encodeAnnotation,
  formatReport,
  isBlocked,
  listJsonFixtureFiles,
  main,
  proveNearCrossings,
  readTrackedJsonFixtureIsoCounts: scanTrackedJsonFixtureIsoCounts,
  refusePopulationDrop,
} = (await import(pathToFileURL(SCRIPT).href)) as {
    AGED_FIELDS: ReadonlyArray<{ field: string; threshold: string; source: string; evidence: string[]; offsetDays: number | string; consumers?: readonly string[] }>;
    EXEMPT_MARKER: string;
    MARGIN_DAYS: number;
    NEAR_CROSSING_HOURS: number;
    RECORDED_POPULATION_BY_FILE: Readonly<Record<string, number>>;
    KNOWN_UNCOVERED_CLOCK_FIELDS: ReadonlyArray<{ field: string; source: string }>;
    assertFieldListComplete: (o: { files: string[]; readFile: (p: string) => string; agedFields?: ReadonlyArray<{ field: string }> }) => unknown;
    isBlocked: (o: { reported: Array<{ inherited?: boolean }>; populationDrop?: Array<unknown> }) => boolean;
    listJsonFixtureFiles: () => string[];
    readTrackedJsonFixtureIsoCounts: (o: {
      execFile: (cmd: string, args: string[], opts: { encoding: "utf8"; stdio: "pipe" }) => string;
      readFile: (file: string) => string;
    }) => Map<string, number>;
    assertFieldsStillAged: (readFile?: (p: string) => string) => void;
    discoverClockAgedFields: (o: { files: string[]; readFile: (p: string) => string }) => Array<{ field: string; source: string; line: number; waived: boolean }>;
    censusExpiringFixtures: (o: {
      files: string[];
      readFile: (p: string) => string;
      now: number;
      thresholdDays: number;
      marginDays?: number;
      readBaseFile?: (p: string) => string | undefined;
    }) => {
      population: number;
      populationByFile: Record<string, number>;
      reported: Array<{ file: string; line: number; daysLeft: number; expiresAt: number; inherited?: boolean }>;
      exempt: unknown[];
      alreadyExpired: unknown[];
    };
    proveNearCrossings: (reported: ProvedRow[], runSuites: (files: string[], days: number) => Map<string, ShiftResult>, controlShiftDays: number) => void;
    refusePopulationDrop: (
      currentByFile: Record<string, number>,
      recordedByFile?: Record<string, number>,
    ) => Array<{ file: string; current: number; recorded: number; missing: number }>;
    formatReport: (r: unknown, marginDays?: number) => string;
    encodeAnnotation: (text: string) => string;
    emitCiReport: (
      tool: string,
      report: string,
      opts: {
        blocked: boolean;
        env?: NodeJS.ProcessEnv;
        log?: (line: string) => void;
        append?: (path: string, text: string) => void;
      },
    ) => boolean;
    main: (o?: {
      execFile?: (cmd: string, args: string[], opts: { encoding: "utf8" }) => string;
      readFile?: (p: string) => string;
      now?: () => number;
      log?: (message: string) => void;
      assertAged?: () => void;
      assertComplete?: () => void;
      recordedPopulationByFile?: Record<string, number>;
      env?: NodeJS.ProcessEnv;
      listJsonFixtures?: () => string[];
      runSuites?: (files: string[], days: number) => Map<string, ShiftResult>;
    }) => Promise<number>;
  };

// W1-T3272 — THE REFUSAL FOR A RULE THAT BOUND NOTHING TWICE.
//
// "A fixed date constant compared against rows stamped at REAL time is a time bomb" has been in
// CLAUDE.md since W1-T2250. On 2026-09-09 a fixture stamped 2026-08-26T18:15:00Z crossed the
// sweep's 14-day staleness rung at exactly 18:15:00Z and took `main` red, blocking every PR
// (W1-T3270). CLAUDE.md's own preamble says the answer to a rule that turns out to matter is to
// make something refuse it.

const DAY = 86_400_000;
const NOW = Date.parse("2026-09-09T12:00:00Z");
const THRESHOLD = 14;

/** A fixture tree in memory: the census takes its file list, reader and clock as inputs. */
function tree(files: Record<string, string>) {
  return {
    files: Object.keys(files),
    readFile: (p: string) => files[p],
    now: NOW,
    thresholdDays: THRESHOLD,
  };
}

const at = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();

test("W1-T15284: a field-shaped ISO stamp in a // comment is not counted", () => {
  const stamp = at(-10 * DAY);
  for (const source of [
    `// lastActivityAt: "${stamp}"`,
    `  // Example: lastActivityAt: "${stamp}"`,
    `const unrelated = 1; // lastActivityAt: "${stamp}"`,
    `/* lastActivityAt: "${stamp}" */`,
    `/* Example:\nlastActivityAt: "${stamp}"\n*/`,
    `const text = \`\${1 + 2 // lastActivityAt: "${stamp}"\n}\`;`,
  ]) {
    const result = censusExpiringFixtures(tree({ "test/comment.test.ts": source }));
    assert.equal(result.population, 0, source);
    assert.deepEqual(result.populationByFile, {});
    assert.deepEqual(result.reported, []);
    assert.deepEqual(result.exempt, []);
    assert.deepEqual(result.alreadyExpired, []);
  }
  const file = "test/promoted-comment.test.ts";
  const result = censusExpiringFixtures({
    ...tree({ [file]: `const fixture = { lastActivityAt: "${stamp}" };` }),
    readBaseFile: () => `// lastActivityAt: "${stamp}"`,
  });
  assert.deepEqual(result.reported.map(row => row.inherited), [false], "a base comment cannot excuse a new executable stamp");
});

test("W1-T15284: executable and string-literal fixture stamps remain counted", () => {
  const stamp = at(-10 * DAY);
  for (const field of ["lastActivityAt", "updated_at", "updatedAt"]) {
    const cases = [
      `const fixture = { ${field}: "${stamp}" };`,
      `const fixture = { "${field}": '${stamp}' };`,
      `const STAMP = "${stamp}";\nconst fixture = { ${field}: STAMP };`,
      `const fixture = '{"${field}":"${stamp}"}';`,
      `const fixture = ${JSON.stringify(JSON.stringify({ [field]: stamp }))};`,
      `const fixture = \`https://example.test/ ${field}: "${stamp}"\`;`,
      `const fixture = \`\n// ${field}: "${stamp}"\n\`;`,
      `const fixture = \`\${\`nested\`} ${field}: "${stamp}"\`;`,
      `const pattern = /["/]/;\nconst fixture = { ${field}: "${stamp}" };`,
      `/* π example */ const fixture = { ${field}: "${stamp}" };`,
    ];
    for (const source of cases) {
      const file = "test/executable.test.ts";
      const text = `// ${field}: "${stamp}"\n${source}`;
      const result = censusExpiringFixtures({ ...tree({ [file]: text }), readBaseFile: () => source });
      assert.equal(result.population, 1, text);
      assert.deepEqual(result.populationByFile, { [file]: 1 });
      assert.equal(result.reported.length, 1);
      assert.equal(result.reported[0].expiresAt, NOW + 4 * DAY);
      assert.equal(result.reported[0].daysLeft, 4);
      assert.equal(result.reported[0].inherited, true);
      if (!source.includes("\n")) {
        const waived = censusExpiringFixtures(tree({ [file]: text.replace(source, `// ${EXEMPT_MARKER} -- injected clock\n${source}`) }));
        assert.equal(waived.population, 1);
        assert.equal(waived.exempt.length, 1);
        assert.deepEqual(waived.reported, []);
      }
    }
  }
});

test("W1-T15284: full test-tree population matches the comment-aware baseline", () => {
  const result = censusExpiringFixtures({
    files: [...realTestFiles(), ...listJsonFixtureFiles()],
    readFile: (file: string) => readFileSync(joinPath(PROJECT_ROOT, file), "utf8"),
    now: NOW,
    thresholdDays: THRESHOLD,
  });
  assert.ok(result.population > 50, "positive control: the census sees the test corpus");
  // The ledger ratchets one way. A change that adds a dated fixture needs no edit here: an exact match would turn main
  // red whenever two such changes merged (11 raised a count between 2026-12-24 and 2026-12-26).
  assert.deepEqual(refusePopulationDrop(result.populationByFile), [], "no file counts fewer stamps than recorded");
  assert.ok(Object.keys(RECORDED_POPULATION_BY_FILE).length > 300, "the ledger covers the corpus, not a sample of it");
  const added = "test/zz-new-dated-fixture.test.ts";
  assert.deepEqual(refusePopulationDrop({ ...result.populationByFile, [added]: 1 }), [], "a new dated fixture is not refused");
});


test("W1-T19164 criterion 1: the real test tree's measured fixture population clears the recorded census ledger", () => {
  const measured = censusExpiringFixtures({
    files: [...realTestFiles(), ...listJsonFixtureFiles()],
    readFile: (file: string) => readFileSync(joinPath(PROJECT_ROOT, file), "utf8"),
    now: Date.now(),
    thresholdDays: THRESHOLD,
  });
  assert.ok(measured.population > 50, "positive control: the census sees the real test tree");
  assert.ok(Object.keys(RECORDED_POPULATION_BY_FILE).length > 300, "the recorded ledger covers the corpus");
  assert.deepEqual(refusePopulationDrop(measured.populationByFile), [], "every recorded file retains its fixture population");
});

test("W1-T19164 criterion 2: a dropped recorded fixture file is still refused by the population ratchet", () => {
  const measured = censusExpiringFixtures(tree({}));
  assert.deepEqual(refusePopulationDrop(measured.populationByFile, { "test/deleted.test.ts": 1 }), [
    { file: "test/deleted.test.ts", current: 0, recorded: 1, missing: 1 },
  ]);
  const recordedEntry = Object.entries(RECORDED_POPULATION_BY_FILE).find(([, count]) => count > 0);
  assert.ok(recordedEntry, "positive control: the real ledger records a nonempty fixture file");
  const [file, recorded] = recordedEntry;
  const current = { ...RECORDED_POPULATION_BY_FILE };
  assert.deepEqual(refusePopulationDrop(current), [], "the recorded population clears its own ratchet");
  delete current[file];
  assert.deepEqual(refusePopulationDrop(current), [
    { file, current: 0, recorded, missing: recorded },
  ], "dropping a real recorded file is refused by the default ledger");
});

test("Code health scope clocks are registered without weakening the fixture census", () => {
  const row = AGED_FIELDS.find(value => value.field === "asOf" && value.source === "src/lib/code-health-view.ts");
  assert.ok(row, "the existing scope clock must have its own source-pinned registration");
  assert.equal(row.offsetDays, 0, "a three-minute clock keeps the census's conservative same-day cutoff");
  assert.deepEqual(row.consumers, ["validateCodeHealthRequest"]);
  assert.doesNotThrow(() => assertFieldsStillAged());
  const source = ["const observedAt = Date.parse(value.asOf);",
    "return Number.isFinite(observedAt) && observedAt <= now && now - observedAt <= SCOPE_BUDGET_MS;"].join("\n");
  const input = { files: [row.source], readFile: () => source };
  assert.doesNotThrow(() => assertFieldListComplete(input));
  assert.throws(() => assertFieldListComplete({ ...input, agedFields: AGED_FIELDS.filter(value => value.field !== "asOf") }), /INCOMPLETE TABLE.*asOf/s);
  assert.throws(() => assertFieldsStillAged(path => {
    const text = readFileSync(joinPath(PROJECT_ROOT, path), "utf8");
    return path === row.source ? text.replace("<= SCOPE_BUDGET_MS", "<= Number.POSITIVE_INFINITY") : text;
  }), /STALE TABLE.*SCOPE_BUDGET_MS/s, "removing the actual age guard must invalidate its registration");
  const fixture = `const scope = { asOf: "${at(DAY)}" };`;
  const measured = censusExpiringFixtures(tree({ "test/scope-clock.test.ts": `validateCodeHealthRequest();\n${fixture}` }));
  assert.equal(measured.population, 1);
  assert.equal(measured.reported.length, 1);
  assert.equal(measured.reported[0].expiresAt, NOW + DAY, "the field is measured at its own cutoff");
  assert.equal(measured.reported[0].daysLeft, 1);
  assert.equal(censusExpiringFixtures(tree({ "test/unrelated-clock.test.ts": fixture })).population, 0,
    "an unrelated consumer must not acquire this view-specific clock policy");
});

test("W1-T3838: an unlisted clock-aged field fails the census", () => {
  const source = `const expiresAt = Date.parse(proposal.expiresAt);\nif (expiresAt <= now) return;`;
  const reverseComparison = `if (now >= Date.parse(proposal.expiresAt)) return;`;

  assert.throws(
    () => assertFieldListComplete({ files: ["src/lib/operator-agent.ts"], readFile: () => source, agedFields: [] }),
    /INCOMPLETE TABLE.*expiresAt/s,
  );
  assert.throws(
    () => assertFieldListComplete({ files: ["src/lib/operator-agent.ts"], readFile: () => reverseComparison, agedFields: [] }),
    /INCOMPLETE TABLE.*expiresAt/s,
  );
});

test("daily progress due and snapshot clocks are covered by the fixture census", () => {
  const file = "src/lib/daily-progress-collector.ts";
  const source = readFileSync(joinPath(REPO_ROOT, file), "utf8");
  const input = { files: [file], readFile: () => source };
  const discovered = discoverClockAgedFields(input);
  for (const field of ["nextDueAt", "savedAt"]) {
    assert.ok(discovered.some(row => row.field === field), `positive control discovers ${field}`);
    assert.throws(() => assertFieldListComplete({ ...input, agedFields: AGED_FIELDS.filter(row => row.field !== field) }), new RegExp(`INCOMPLETE TABLE[\\s\\S]*${field}`));
  }
  assert.doesNotThrow(() => assertFieldListComplete(input));
  assertFieldsStillAged();
});

test("W1-T4820: the generated ledger rotation-lock timestamp is accounted for", () => {
  const source = readFileSync(joinPath(REPO_ROOT, "src/lib/ledger.ts"), "utf8");
  const discovered = discoverClockAgedFields({ files: ["src/lib/ledger.ts"], readFile: () => source });

  assert.ok(discovered.some((row) => row.field === "startedAt" && row.source === "src/lib/ledger.ts"));
  assert.ok(
    KNOWN_UNCOVERED_CLOCK_FIELDS.some((row) => row.field === "startedAt" && row.source === "src/lib/ledger.ts"),
  );
  assert.doesNotThrow(() =>
    assertFieldListComplete({
      files: ["src/lib/ledger.ts"],
      readFile: () => source,
      agedFields: [...AGED_FIELDS, ...KNOWN_UNCOVERED_CLOCK_FIELDS],
    }),
  );
});

test("W1-T3838: the completeness failure names the field and its source", () => {
  const source = `const expiresAt = Date.parse(proposal.expiresAt);\nif (expiresAt <= now) return;`;

  assert.throws(
    () => assertFieldListComplete({ files: ["src/lib/operator-agent.ts"], readFile: () => source, agedFields: [] }),
    /"expiresAt" ages against the clock at src\/lib\/operator-agent\.ts:1/,
  );
});

test("W1-T3838: a waived field passes and an unwaived one still fails", () => {
  const waived = `// ${EXEMPT_MARKER} -- display timestamp, not a disposition input\nconst expiresAt = Date.parse(proposal.expiresAt);\nif (expiresAt <= now) return;`;
  const unwaived = `const dueAt = Date.parse(task.dueAt);\nif (dueAt <= now) return;`;

  assert.doesNotThrow(() =>
    assertFieldListComplete({ files: ["src/lib/operator-agent.ts"], readFile: () => waived, agedFields: [] }),
  );
  assert.throws(
    () => assertFieldListComplete({ files: ["src/lib/operator-agent.ts"], readFile: () => unwaived, agedFields: [] }),
    /"dueAt"/,
  );
  assert.deepEqual(discoverClockAgedFields({ files: ["src/lib/operator-agent.ts"], readFile: () => waived }), [
    { field: "expiresAt", source: "src/lib/operator-agent.ts", line: 2, expr: "proposal.expiresAt", waived: true },
  ]);
});

test("W1-T3839: a BLOCKED headline never accompanies a zero exit", () => {
  const reported = [{
    file: "test/a.test.ts",
    line: 1,
    field: "lastActivityAt",
    threshold: "sweep.staleDays",
    stamp: at(-13 * DAY),
    expiresAt: NOW + DAY,
    daysLeft: 1,
    inherited: false,
  }];
  const report = formatReport({ population: 1, reported, exempt: [], alreadyExpired: [] });

  assert.match(report, /expiring-fixture-census: BLOCKED/);
  assert.equal(isBlocked({ reported }), true, "the formatter's BLOCKED decision is the nonzero exit decision");
});

test("W1-T3839: an all-inherited run reports its crossings without a BLOCKED headline", () => {
  const reported = [{
    file: "test/a.test.ts",
    line: 1,
    field: "lastActivityAt",
    threshold: "sweep.staleDays",
    stamp: at(-13 * DAY),
    expiresAt: NOW + DAY,
    daysLeft: 1,
    inherited: true,
  }];
  const report = formatReport({ population: 1, reported, exempt: [], alreadyExpired: [] });

  assert.match(report, /expiring-fixture-census: CLEAR -- this run charges nothing/);
  assert.match(report, /test\/a\.test\.ts:1/);
  assert.doesNotMatch(report, /BLOCKED/);
  assert.equal(isBlocked({ reported }), false, "the inherited-only lane remains clear for this PR");
});

test("W1-T3839: what blocks is unchanged by the wording", () => {
  const inherited = [{ inherited: true }];
  const introduced = [{ inherited: false }];

  assert.equal(isBlocked({ reported: inherited }), false, "inherited crossings remain visible but uncharged");
  assert.equal(isBlocked({ reported: introduced }), true, "a crossing introduced by the diff still blocks");
  assert.equal(isBlocked({ reported: [], populationDrop: [{ file: "test/deleted.test.ts" }] }), true, "population drops still block");
});

test("W1-T3272: a fixture about to cross its threshold is reported, and the report names the date it goes red", () => {
  // 13 days old against a 14-day rung: still fresh today, red tomorrow. This is the shape that took
  // main down — green on every check right up to the hour it was not.
  const r = censusExpiringFixtures(
    tree({ "test/a.test.ts": `  lastActivityAt: "${at(-13 * DAY)}",\n` }),
  );
  assert.equal(r.reported.length, 1, "a fixture inside the margin must be reported");
  assert.equal(r.reported[0].file, "test/a.test.ts");
  assert.equal(r.reported[0].line, 1, "and located, so it can be fixed without a search");

  const report = formatReport(r);
  assert.match(report, /BLOCKED/);
  assert.match(report, /goes red 2026-09-10/, "the DATE IT GOES RED is the output that makes this actionable");
  assert.match(report, /sweep\.staleDays/, "and the threshold that judges it is named");
});

test("W1-T15287: a named string-constant stamp is measured like a literal one in test/expiring-fixture-census.test.ts", () => {
  const stamp = at(-10 * DAY);
  for (const field of ["updated_at", "lastActivityAt"]) {
    const use = `const reply = () => ({ ${field}: STAMP });`;
    const shapes = {
      "declared above": [`const STAMP = "${stamp}";`, use],
      "declared below the function that reads it": [use, `const STAMP = "${stamp}";`],
      "exported, declared below": [use, `export const STAMP = "${stamp}";`],
      "as const": [`const STAMP = "${stamp}" as const;`, use],
      "asserted at the use": [`const STAMP = "${stamp}";`, `const reply = { ${field}: STAMP as string };`],
    };
    for (const [shape, lines] of Object.entries(shapes)) {
      const named = censusExpiringFixtures(tree({ "test/a.test.ts": lines.join("\n") }));
      const line = lines.findIndex((text) => text.includes(`${field}:`)) + 1;
      assert.deepEqual(named.reported.map((r) => [r.line, r.expiresAt]), [[line, NOW + 4 * DAY]], `${field}, ${shape}`);
      assert.match(formatReport(named), /goes red 2026-09-13/, `${field}, ${shape}`);
    }
  }
});

test("W1-T19064: a stamp is found in every form the census accepts, though a line without the field is skipped", () => {
  const stamp = at(-13 * DAY);
  const forms = {
    "plain": [`lastActivityAt: "${stamp}",`],
    "wide spacing": [`lastActivityAt  :   "${stamp}"  ,`],
    "a quoted name": [`"lastActivityAt": "${stamp}",`],
    "a name in single quotes": [`'lastActivityAt': '${stamp}',`],
    "packed": [`{lastActivityAt:"${stamp}"}`],
    "escaped inside a string": [`const body = "{\\"lastActivityAt\\": \\"${stamp}\\"}";`],
    "among other fields on one line": [`{ number: 1, title: "x", lastActivityAt: "${stamp}", draft: false }`],
    "a named constant": [`const STAMP = "${stamp}";`, "const pr = { 'lastActivityAt' : STAMP };"],
    "a template of a constant": [`const STAMP = "${stamp}";`, "const pr = { lastActivityAt: `${STAMP}` };"],
    "between lines that hold no field": ["const other = {", `  lastActivityAt: "${stamp}",`, "};"],
  };
  for (const [form, lines] of Object.entries(forms)) {
    const result = censusExpiringFixtures(tree({ "test/a.test.ts": lines.join("\n") }));
    assert.deepEqual(result.reported.map((r) => r.line), [lines.findIndex((line) => line.includes("lastActivityAt")) + 1], form);
  }
});

test("W1-T19064: a line that holds no aged field is never matched against a field's pattern", (t) => {
  const compiled: string[] = [];
  const matchAll = String.prototype.matchAll;
  t.mock.method(String.prototype, "matchAll", function (this: string, pattern: RegExp) {
    if (this.includes("ordinary")) compiled.push(pattern.source);
    return matchAll.call(this, pattern);
  });
  const quiet = censusExpiringFixtures(tree({ "test/a.test.ts": "const ordinary = 1;\nconst ordinaryToo = 2;\n" }));
  assert.equal(quiet.population, 0);
  const perField = compiled.filter((source) => AGED_FIELDS.some((row) => source.includes(row.field)));
  assert.deepEqual(perField, []);
});

/** One file for each way to write a date that the census counts, and two ways that it has never counted. */
const DATE_FORMS: Record<string, [string, number]> = {
  "test/literal.test.ts": ['updated_at: "2026-11-14T16:41:24.000Z",', 1],
  "test/json-in-a-string.test.ts": [String.raw`const row = "{\"updated_at\":\"2026-11-14T16:41:24.000Z\"}";`, 1],
  "test/key-before-a-comment.test.ts": ['const pr = { updated_at /* when */: "2026-11-14T16:41:24.000Z" };', 1],
  "test/constant.test.ts": ['const AT = "2026-11-14T16:41:24.000Z";\nconst pr = { updated_at: AT };', 1],
  "test/template.test.ts": ["const AT = `2026-11-14T16:41:24.000Z`;\nconst pr = { updated_at: `${AT}` };", 1],
  "test/arithmetic.test.ts": ['const NOW = Date.parse("2026-11-14T16:41:24.000Z");\nconst pr = { updated_at: new Date(NOW - 60_000).toISOString() };', 1],
  "test/get-time.test.ts": ['const NOW = new Date("2026-11-14T16:41:24.000Z").getTime();\nconst pr = { updated_at: new Date(NOW).toISOString() };', 1],
  "test/escaped-digit.test.ts": [String.raw`const AT = "\x32026-11-14T16:41:24.000Z";` + "\nconst pr = { updated_at: AT };", 1],
  "test/escaped-dash.test.ts": [String.raw`const AT = "2026\-11-14T16:41:24.000Z";` + "\nconst pr = { updated_at: AT };", 1],
  "test/only-in-a-comment.test.ts": ['// updated_at: "2026-11-14T16:41:24.000Z"', 0],
  "test/utc-numbers.test.ts": ["const NOW = Date.UTC(2026, 10, 14);\nconst pr = { updated_at: new Date(NOW).toISOString() };", 0],
  "test/epoch.test.ts": ["const NOW = 1_794_674_484_000;\nconst pr = { updated_at: new Date(NOW).toISOString() };", 0],
};

test("W1-T19214: every way to write a date is counted as before", () => {
  const files = Object.fromEntries(Object.entries(DATE_FORMS).map(([file, [text]]) => [file, text]));
  const counted = Object.fromEntries(Object.entries(DATE_FORMS).filter(([, [, count]]) => count > 0).map(([file, [, count]]) => [file, count]));
  assert.deepEqual(censusExpiringFixtures(tree(files)).populationByFile, counted);
  const json = "test/fixtures/rows.json";
  assert.deepEqual(censusExpiringFixtures(tree({ [json]: '[{"updated_at":"2026-11-14T16:41:24.000Z"},{"updated_at":"2026-11-15T16:41:24.000Z"}]' })).populationByFile, { [json]: 2 });
});

test("W1-T19214: a file that holds no date is not taken apart", (t) => {
  const taken = new Set<string>();
  const split = String.prototype.split;
  t.mock.method(String.prototype, "split", function (this: string, ...args: Parameters<typeof split>) {
    const name = /const (\w+File) =/.exec(this)?.[1];
    if (name !== undefined) taken.add(name);
    return split.apply(this, args);
  });
  const files = { "test/plain.test.ts": "const plainFile = { updated_at: NOW };", "test/dated.test.ts": 'const datedFile = { updated_at: "2026-11-14T16:41:24.000Z" };' };
  assert.equal(censusExpiringFixtures(tree(files)).population, 1);
  assert.deepEqual([...taken], ["datedFile"]);
});

test("W1-T15287: the 2026-11-14 STAMP fixture reports a crossing on 2026-11-28 in test/expiring-fixture-census.test.ts", () => {
  const reply = ["const github = async () => ({", "  data: [{ number: 12702, updated_at: STAMP }],", "});"];
  const declaration = 'const STAMP = "2026-11-14T16:41:24.000Z"';
  // The pinned W1-T12702 shape, then the same fixture with its constant asserted or moved below the mock.
  for (const lines of [[`${declaration};`, ...reply], [`${declaration} as const;`, ...reply], [...reply, `${declaration};`]]) {
    const result = censusExpiringFixtures({
      ...tree({ "test/a.test.ts": lines.join("\n") }),
      now: Date.parse("2026-11-22T16:41:24.000Z"),
    });
    assert.deepEqual(result.reported.map((r) => r.expiresAt), [Date.parse("2026-11-28T16:41:24.000Z")], lines.join("\n"));
    assert.match(formatReport(result), /vs sweep\.staleDays/);
    assert.match(formatReport(result), /goes red 2026-11-28/);
  }
});

test("W1-T15287: literal and derived stamps report unchanged dates in test/expiring-fixture-census.test.ts", () => {
  const stamp = at(-10 * DAY);
  const result = censusExpiringFixtures(tree({ "test/a.test.ts": [
    `const STAMP = "${stamp}";`,
    `const T0 = Date.parse("${stamp}");`,
    `const literal = { lastActivityAt: "${stamp}" };`,
    "const derived = { lastActivityAt: new Date(T0).toISOString() };",
    "const named = { lastActivityAt: STAMP };",
    "const asserted = () => ({ lastActivityAt: LATER });",
    `const LATER = "${at(-9 * DAY)}" as const;`,
  ].join("\n") }));
  assert.deepEqual(result.reported.map((r) => [r.line, r.expiresAt]), [
    [3, NOW + 4 * DAY],
    [4, NOW + 4 * DAY],
    [5, NOW + 4 * DAY],
    [6, NOW + 5 * DAY],
  ]);
});

test("W1-T3272: the margin fires BEFORE the boundary, not at it — a check that reddens the same hour as the suite has bought nothing", () => {
  const soon = censusExpiringFixtures(tree({ "test/a.test.ts": `lastActivityAt: "${at(-(THRESHOLD - 1) * DAY)}",` }));
  assert.equal(soon.reported.length, 1, `${MARGIN_DAYS}-day margin must catch a fixture one day out`);
  assert.ok(soon.reported[0].daysLeft > 0, "and catch it while it is still GREEN — that is the whole point");

  // Comfortably inside the threshold, well beyond the margin: not yet anyone's problem.
  const far = censusExpiringFixtures(tree({ "test/a.test.ts": `lastActivityAt: "${at(-1 * DAY)}",` }));
  assert.equal(far.reported.length, 0, "a fresh fixture must not be reported");

  // ALREADY past: the suite is green today WITH it expired, so it cannot newly break anything. It
  // is counted and totalled, never a line item — 67 of these exist in this tree, and naming them
  // would bury the two rows that matter.
  const past = censusExpiringFixtures(tree({ "test/a.test.ts": `lastActivityAt: "${at(-40 * DAY)}",` }));
  assert.equal(past.reported.length, 0, "an already-expired stamp is a state, not a transition");
  assert.equal(past.alreadyExpired.length, 1, "but it is still counted, never silently dropped");
});

test("W1-T3272: a fixture whose crossing does not matter opts out WITH ITS REASON, and the exempt set is printed rather than silently skipped", () => {
  const marked = `lastActivityAt: "${at(-13 * DAY)}", // ${EXEMPT_MARKER} -- aged past the rung, nothing failed`;
  const r = censusExpiringFixtures(tree({ "test/a.test.ts": marked }));
  assert.equal(r.reported.length, 0, "a marked fixture must not block");
  assert.equal(r.exempt.length, 1, "but it must still be counted as exempt");
  assert.match(formatReport(r), /exempted by marker/, "an invisible exemption is how a gate quietly stops covering anything");

  // The marker is also honoured on the line ABOVE, so a long line can carry its reason as a comment.
  const above = `// ${EXEMPT_MARKER} -- the case is testing staleness itself\nlastActivityAt: "${at(-13 * DAY)}",`;
  assert.equal(censusExpiringFixtures(tree({ "test/a.test.ts": above })).exempt.length, 1);
});

test("W1-T3272: the census proves it can see its corpus — a table that stops describing the source REFUSES rather than reporting all-clear", () => {
  // THE FAILURE MODE THIS EXISTS FOR: a census whose regex or field name silently stops matching
  // answers with a confident zero, which is worse than not existing. CLAUDE.md documents four
  // separate instruments in this repo that answer wrong rather than erroring.
  assert.doesNotThrow(() => assertFieldsStillAged(), "the table must describe the CURRENT source");

  const blinded = () => assertFieldsStillAged(() => "a source file that ages nothing at all");
  assert.throws(blinded, /STALE TABLE/, "and a table that no longer matches must refuse by name");

  // Population is asserted against the real tree, so a regex that stops matching fails HERE rather
  // than reporting OK over an empty set.
  const real = censusExpiringFixtures({
    files: AGED_FIELDS.length > 0 ? realTestFiles() : [],
    readFile: (p: string) => readFileSync(p, "utf8"),
    now: Date.now(),
    thresholdDays: THRESHOLD,
  });
  assert.ok(real.population > 50, `the census must still see its corpus — measured ${real.population} stamps, expected > 50`);
});

test("W1-T3879: the census lists every follow-up timestamp that ages against the evaluation clock", () => {
  assert.deepEqual(
    AGED_FIELDS.filter((row) => row.source === "src/lib/follow-up-policy.ts").map((row) => row.field),
    ["deadline", "snoozedUntil"],
  );
});

test("W1-T3272: a hardcoded date that NO threshold ages is not reported — the check does not ban dates as such", () => {
  // `createdAt` is a real field on the same fixtures and is not in AGED_FIELDS, because the sweep
  // takes the MINIMUM of the two ages: a fresh lastActivityAt keeps a PR out of the staleness rung
  // however old createdAt is. Flagging it would be noise, and noise is what gets a gate reverted.
  const r = censusExpiringFixtures(tree({ "test/a.test.ts": `createdAt: "${at(-13 * DAY)}",\nsomeOtherDate: "2020-01-01T00:00:00Z",` }));
  assert.equal(r.reported.length, 0, "only fields a live threshold ages are in scope");
  assert.equal(r.population, 0, "and they are not even counted, so the population figure stays meaningful");
});

test("W1-T3272: main reads the real test-file population and sweep staleDays policy through the CLI seams", async () => {
  const calls: string[] = [];
  const output: string[] = [];
  const code = await main({
    execFile: (cmd, args) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "git") return "test/a.test.ts\n";
      if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
      throw new Error(`unexpected command: ${cmd}`);
    },
    readFile: () => `lastActivityAt: "${at(-1 * DAY)}",`,
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: { "test/a.test.ts": 1 },
  });

  assert.equal(code, 0, "fresh fixtures should let the CLI pass");
  // W1-T3388 added a THIRD seam call: the base-ref probe behind attribution. W1-T18320 added the
  // fourth: the commit where this branch left that base. Both are pinned here
  // rather than exempted, because this test's subject is that `main` reaches the world ONLY through
  // the injected seam — and the probe honours that, which is the property worth keeping. The
  // follow-on `git show <base>:<file>` is absent because it runs per REPORTED file and this fixture
  // is fresh, so nothing is reported.
  assert.deepEqual(calls, [
    "git ls-files test/*.test.ts",
    "node --import tsx -e import {loadDefaultPolicy} from './src/lib/policy.ts'; console.log(JSON.stringify(loadDefaultPolicy().values.sweep));",
    "git rev-parse --verify origin/main^{commit}",
    "git merge-base origin/main HEAD",
    "git ls-files -z -- test/**/*.json contracts/*-fixtures.json",
  ]);
  assert.match(output.join("\n"), /OK -- 1 fixture stamp/);
});

test("W1-T3272: main returns a blocking exit code when its census reports an expiring fixture", async () => {
  const output: string[] = [];
  const code = await main({
    execFile: (cmd) => (cmd === "git" ? "test/a.test.ts\n" : JSON.stringify({ staleDays: THRESHOLD })),
    readFile: () => `lastActivityAt: "${at(-13 * DAY)}",`,
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
  });

  assert.equal(code, 1, "an expiring fixture must fail the CLI gate");
  assert.match(output.join("\n"), /BLOCKED -- 1 fixture/);
  assert.match(output.join("\n"), /goes red 2026-09-10/);
});

/** The real test corpus, read the way the CLI reads it. */
function realTestFiles(): string[] {
  return execFileSync("git", ["ls-files", "test/*.test.ts"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter(Boolean);
}

test("W1-T3272: a report NAMES the already-expired population, which is state rather than a transition", () => {
  // The distinction this line carries is the whole reason the census does not fail on them: a stamp
  // ALREADY past its threshold is green as it stands, and only a stamp about to CROSS is a bomb.
  // The live run reports 66 of these, so the branch is real; nothing formatted one until now.
  const report = formatReport({
    population: 3,
    reported: [],
    exempt: [],
    alreadyExpired: [{ file: "test/a.test.ts", line: 1 }, { file: "test/b.test.ts", line: 2 }],
  });
  assert.match(report, /none crossing within/, "no crossing stamp still reads as OK");
  assert.match(report, /2 stamp\(s\) are already past their threshold/, "and the settled ones are counted, never dropped");
  assert.match(report, /state, not a transition/, "with the reason a reader needs to not treat them as failures");
});

test("W1-T3334: moving a fixture date behind a helper drops it from the population and is refused", () => {
  const hidden = `
const HIDDEN_LAST_ACTIVITY_AT = "${at(-40 * DAY)}";
const fixture = { lastActivityAt: hiddenLastActivityAt() };
function hiddenLastActivityAt() {
  return HIDDEN_LAST_ACTIVITY_AT;
}
`;
  const r = censusExpiringFixtures(tree({ "test/hidden.test.ts": hidden }));
  const populationDrop = refusePopulationDrop(r.populationByFile, { "test/hidden.test.ts": 1 });

  assert.equal(r.population, 0, "helper indirection is invisible to this census by design");
  assert.deepEqual(populationDrop, [{ file: "test/hidden.test.ts", current: 0, recorded: 1, missing: 1 }]);

  const report = formatReport({ ...r, populationDrop });
  assert.match(report, /BLOCKED -- 1 file\(s\) dropped below the recorded fixture population/);
  assert.match(report, /test\/hidden\.test\.ts: measured 0 stamp\(s\), recorded 1/);
});

test("W1-T3334: a genuinely deleted fixture is refused with the file name and recorded remedy", () => {
  const r = censusExpiringFixtures(tree({}));
  const populationDrop = refusePopulationDrop(r.populationByFile, { "test/deleted.test.ts": 1 });
  const report = formatReport({ ...r, populationDrop });

  assert.equal(populationDrop.length, 1);
  assert.match(report, /test\/deleted\.test\.ts/);
  assert.match(report, /lower RECORDED_POPULATION_BY_FILE in scripts\/expiring-fixture-census\.mjs/);
  assert.match(report, /same reviewed change/, "a real deletion must get a clear recorded-decrease remedy");
});

test("W1-T3334: unchanged and growing fixture populations still pass the population ratchet", () => {
  const unchanged = censusExpiringFixtures(tree({ "test/a.test.ts": `lastActivityAt: "${at(-40 * DAY)}",` }));
  assert.deepEqual(refusePopulationDrop(unchanged.populationByFile, { "test/a.test.ts": 1 }), []);

  const grown = censusExpiringFixtures(
    tree({
      "test/a.test.ts": `
lastActivityAt: "${at(-40 * DAY)}",
lastActivityAt: "${at(-1 * DAY)}",
`,
    }),
  );
  assert.deepEqual(refusePopulationDrop(grown.populationByFile, { "test/a.test.ts": 1 }), []);
  assert.match(formatReport({ ...grown, populationDrop: [] }), /OK -- 2 fixture stamp\(s\) measured/);
});

test("W1-T3334: main exits nonzero when the measured population falls below the recorded ledger", async () => {
  const output: string[] = [];
  const code = await main({
    execFile: (cmd) => (cmd === "git" ? "test/a.test.ts\n" : JSON.stringify({ staleDays: THRESHOLD })),
    readFile: () => `const movedBehindHelper = "${at(-40 * DAY)}";\nlastActivityAt: helper(),\n`,
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
    recordedPopulationByFile: { "test/a.test.ts": 1 },
  });

  assert.equal(code, 1);
  assert.match(output.join("\n"), /dropped below the recorded fixture population/);
});

// ── W1-T3578: THE CENSUS NAMES THE BLOCKING TEST ONLY IN AN UNREADABLE JOB LOG ───────────────────
//
// A red `comment-load-ratchet` check run's only annotation was GitHub's bare
// `Process completed with exit code 1.` — the actionable report (fixture path, line, remedy) only
// ever reached stdout, which an unproxied job-log read cannot see. `failingTestFilesFromCiFailures`
// (src/lib/sweep.ts, W1-T3278) already recognizes a `test/...test.ts:<line>` path inside a
// check-run annotation; these tests pin that this gate now publishes one, opt-in only, reusing the
// identical encoder/emitter test/coverage-report-annotation.test.ts pins for the other two gates.

/** Capture what an emit would send to each channel, without touching the real env or disk. */
function captureEmit(report: string, blocked: boolean, env: NodeJS.ProcessEnv) {
  const logged: string[] = [];
  const appended: Array<{ path: string; text: string }> = [];
  const emitted = emitCiReport("expiring-fixture-census", report, {
    blocked,
    env,
    log: (l) => logged.push(l),
    append: (path, text) => appended.push({ path, text }),
  });
  return { emitted, logged, appended };
}

test("W1-T3578 census BLOCKED report is emitted as actionable annotation evidence", () => {
  const r = censusExpiringFixtures(tree({ "test/a-stale-fixture.test.ts": `  lastActivityAt: "${at(-13 * DAY)}",\n` }));
  assert.equal(r.reported.length, 1, "precondition: this tree must actually be blocking");
  const report = formatReport(r);

  const { emitted, logged, appended } = captureEmit(report, true, {
    RMD_CI_REPORT: "1",
    GITHUB_STEP_SUMMARY: "/tmp/does-not-need-to-exist",
  });

  assert.equal(emitted, true);
  assert.equal(logged.length, 1, "exactly one annotation carries the whole report");
  const line = logged[0]!;
  assert.ok(
    line.startsWith("::error title=expiring-fixture-census::"),
    `must be a workflow command, got: ${line.slice(0, 60)}`,
  );

  const decoded = line
    .replace("::error title=expiring-fixture-census::", "")
    .replace(/%0A/g, "\n")
    .replace(/%0D/g, "\r")
    .replace(/%25/g, "%");
  assert.equal(decoded, report, "the annotation round-trips to the same report main() logs to stdout");
  assert.match(decoded, /test\/a-stale-fixture\.test\.ts:1/, "the blocking fixture's path and line are named");
  assert.match(decoded, /goes red 2026-09-10/, "the date it goes red survives into the annotation");
  assert.match(decoded, /TO FIX:/, "the existing remedy text is preserved, not summarized away");

  assert.equal(appended.length, 1, "the step summary carries the same report");
  assert.ok(appended[0]!.text.includes("test/a-stale-fixture.test.ts:1"));
});

test("W1-T3578 census annotation is opt-in and clean runs stay silent", () => {
  const blockedReport = formatReport(
    censusExpiringFixtures(tree({ "test/a.test.ts": `lastActivityAt: "${at(-13 * DAY)}",` })),
  );

  // Without the opt-in, a BLOCKED run in an Actions-shaped env must publish nothing — this is the
  // trap: test/expiring-fixture-census.test.ts (this very file) spawns the script over blocking
  // fixtures with no env override, so the opt-in, not `GITHUB_ACTIONS`, must gate emission.
  const noOptIn = captureEmit(blockedReport, true, {
    GITHUB_ACTIONS: "true",
    GITHUB_STEP_SUMMARY: "/tmp/does-not-need-to-exist",
  });
  assert.equal(noOptIn.emitted, false, "no RMD_CI_REPORT ⇒ the reporter is inert");
  assert.equal(noOptIn.logged.length, 0);
  assert.equal(noOptIn.appended.length, 0);

  // With the opt-in but a CLEAN result, no failure annotation may appear — a clean local or nested
  // test run must never manufacture a CI failure.
  const cleanResult = censusExpiringFixtures(tree({ "test/a.test.ts": `lastActivityAt: "${at(-1 * DAY)}",` }));
  assert.equal(cleanResult.reported.length, 0, "precondition: this tree must actually be clean");
  const cleanReport = formatReport(cleanResult);
  const clean = captureEmit(cleanReport, false, {
    RMD_CI_REPORT: "1",
    GITHUB_STEP_SUMMARY: "/tmp/does-not-need-to-exist",
  });
  assert.equal(clean.emitted, true);
  assert.equal(clean.logged.length, 0, "a clean run writes no ::error annotation even with the opt-in set");
  assert.equal(clean.appended.length, 1, "the step summary still records the clean result");
  assert.ok(!clean.appended[0]!.text.includes("BLOCKED"), "a clean summary never says BLOCKED");
});

test("W1-T3578 workflow opts in only the expiring-fixture census", () => {
  const workflow = parseYaml(readFileSync(joinPath(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8")) as {
    jobs: Record<
      string,
      {
        steps?: Array<{ name?: string; env?: Record<string, string> }>;
      }
    >;
  };

  const optedIn: string[] = [];
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.env?.RMD_CI_REPORT !== undefined) optedIn.push(step.name ?? "<unnamed step>");
    }
  }

  const census = optedIn.filter((name) => name.includes("Expiring-fixture census"));
  assert.equal(census.length, 1, `exactly one step must opt in for the census, found: ${JSON.stringify(optedIn)}`);

  // The two existing coverage gates are the only other opt-in producers; nothing else — least of
  // all an unrelated fast-lane step in the census's own job — may pick up the flag.
  const unexpected = optedIn.filter(
    (name) => !name.includes("Expiring-fixture census") && !name.includes("Diff coverage") && !name.includes("Coverage ratchet"),
  );
  assert.deepEqual(unexpected, [], "no unrelated step may carry RMD_CI_REPORT");

  const ratchetJob = workflow.jobs["comment-load-ratchet"];
  assert.ok(ratchetJob, "the census's own job must exist");
  const siblingSteps = (ratchetJob!.steps ?? []).filter((s) => !s.name?.includes("Expiring-fixture census"));
  for (const sibling of siblingSteps) {
    assert.equal(
      sibling.env?.RMD_CI_REPORT,
      undefined,
      `sibling step "${sibling.name}" in the census's own job must not receive the opt-in`,
    );
  }
});

// ── W1-T3388: base attribution ──────────────────────────────────────────────────────────────────
// MEASURED 2026-09-16: one stamp on origin/main put six open PRs (#5725, #5733, #5734, #5736,
// #5738, #5739) into the same red, and the report gave no way to tell it from a bomb the branch had
// planted itself — so the diagnosis was paid once per PR. Attribution is the fix; it names the
// owner and deliberately does NOT move the gate.

test("W1-T3388: a crossing already present at the base is marked inherited, not charged to the diff", () => {
  const stamp = at(-13 * DAY);
  const line = `  lastActivityAt: "${stamp}",\n`;
  const r = censusExpiringFixtures({ ...tree({ "test/a.test.ts": line }), readBaseFile: () => line });

  assert.equal(r.reported.length, 1, "it is still REPORTED — attribution never hides a crossing");
  assert.equal(r.reported[0].inherited, true);
  assert.match(formatReport(r), /\[inherited from the base -- NOT this diff\]/);
  assert.match(formatReport(r), /fix it THERE, in one change/, "the remedy must point at the base");
});

test("W1-T3388: a crossing this diff introduced is NOT excused by an unrelated stamp at the base", () => {
  // The base carries a DIFFERENT, already-expired stamp in the same file. Matching on the file
  // alone would call this inherited; the attribution keys on the stamp itself.
  const introduced = `  lastActivityAt: "${at(-13 * DAY)}",\n`;
  const atBase = `  lastActivityAt: "${at(-400 * DAY)}",\n`;
  const r = censusExpiringFixtures({ ...tree({ "test/a.test.ts": introduced }), readBaseFile: () => atBase });

  assert.equal(r.reported.length, 1);
  assert.notEqual(r.reported[0].inherited, true, "this diff planted it, so it is the diff's");
  assert.doesNotMatch(formatReport(r), /inherited from the base/);
});

test("W1-T3388: a file absent at the base is entirely this diff's", () => {
  const r = censusExpiringFixtures({
    ...tree({ "test/new.test.ts": `  lastActivityAt: "${at(-13 * DAY)}",\n` }),
    readBaseFile: () => undefined,
  });
  assert.notEqual(r.reported[0].inherited, true);
});

test("W1-T3388: with no base reader the strict, un-attributed reading is unchanged", () => {
  // A bare local run has no base. Nothing may be silently excused by the absence of evidence.
  const r = censusExpiringFixtures(tree({ "test/a.test.ts": `  lastActivityAt: "${at(-13 * DAY)}",\n` }));
  assert.equal(r.reported[0].inherited, undefined);
  assert.doesNotMatch(formatReport(r), /inherited from the base/);
});

test("W1-T3388: attribution names the owner and does NOT hide an inherited crossing", () => {
  // THE ANTI-WEAKENING PIN. Letting an inherited crossing pass is the obvious next step and is not
  // taken: this census runs on pull_request only, so nothing else would ever observe a stamp
  // sitting on main, and a warning no gate enforces is how the bomb reaches its own red date
  // unfixed. If that ever changes, it must change WITH a main-branch run, and this test must be
  // the thing that is deliberately rewritten to allow it.
  const line = `  lastActivityAt: "${at(-13 * DAY)}",\n`;
  const r = censusExpiringFixtures({ ...tree({ "test/a.test.ts": line }), readBaseFile: () => line });

  assert.equal(r.reported[0].inherited, true);
  assert.match(formatReport(r), /expiring-fixture-census: CLEAR/, "the report says this PR charged nothing");
  assert.doesNotMatch(formatReport(r), /BLOCKED/);
  assert.equal(isBlocked(r), false, "the inherited crossing stays visible but does not charge this PR");
});

test("W1-T3388: a file absent at the base is read as this diff's own, not as an error", async () => {
  // COVERS THE INNER CATCH. `git show <base>:<path>` exits non-zero when the file does not exist at
  // the base — which is not a failure, it is the answer: the file is new, so every stamp in it is
  // this diff's. Every other test here injects a readBaseFile directly and can never reach this arm.
  const output: string[] = [];
  const code = await main({
    execFile: (cmd, args) => {
      if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
      if (args[0] === "ls-files") return "test/a.test.ts\n";
      if (args[0] === "rev-parse") return "deadbeef\n";
      if (args[0] === "show") throw new Error("fatal: path 'test/a.test.ts' does not exist in 'origin/main'");
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`);
    },
    readFile: () => `  lastActivityAt: "${at(-13 * DAY)}",\n`,
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
    recordedPopulationByFile: { "test/a.test.ts": 1 },
  });

  assert.equal(code, 1, "the crossing is still this diff's, so it still blocks");
  assert.doesNotMatch(output.join("\n"), /inherited from the base/, "absent at base is not inherited");
});

test("W1-T3388: an unreadable base ref turns attribution off rather than refusing everything", async () => {
  // COVERS THE OUTER CATCH. A shallow clone or a fresh local repo has no origin/main. The gate must
  // then behave exactly as it did before attribution existed — strict, and silent about ownership —
  // rather than either crashing or excusing every crossing for lack of evidence.
  const output: string[] = [];
  const code = await main({
    execFile: (cmd, args) => {
      if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
      if (args[0] === "ls-files") return "test/a.test.ts\n";
      if (args[0] === "rev-parse") throw new Error("fatal: Needed a single revision");
      throw new Error(`base probe failed, so nothing else should be called: ${args.join(" ")}`);
    },
    readFile: () => `  lastActivityAt: "${at(-13 * DAY)}",\n`,
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
    recordedPopulationByFile: { "test/a.test.ts": 1 },
  });

  assert.equal(code, 1, "the strict, un-attributed reading still blocks");
  assert.match(output.join("\n"), /BLOCKED/);
  assert.doesNotMatch(output.join("\n"), /inherited from the base/, "no base ⇒ no ownership claim");
});

test("W1-T5826: a pull_request run names an inherited crossing in its report but publishes no warning annotation", async () => {
  // The `::warning` channel is the push-to-main lane's lead time for a crossing no push planted.
  // On a PR the same crossing is already NAMED in the report as the base's; annotating it on
  // every open PR would repeat W1-T3388's one-stamp-many-PRs noise in a new channel.
  const line = `  lastActivityAt: "${at(-13 * DAY)}",\n`;
  const output: string[] = [];
  const code = await main({
    execFile: (cmd, args) => {
      if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
      if (args[0] === "ls-files") return "test/a.test.ts\n";
      if (args[0] === "rev-parse") return "deadbeef\n";
      if (args[0] === "show") return line;
      throw new Error(`unexpected: ${cmd} ${args.join(" ")}`);
    },
    readFile: () => line,
    now: () => NOW,
    log: (message) => output.push(message),
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: { "test/a.test.ts": 1 },
    env: { RMD_CI_REPORT: "1" },
  });

  assert.equal(code, 0);
  assert.match(output.join("\n"), /inherited from the base -- NOT this diff/);
  assert.ok(!output.some((l) => l.startsWith("::warning")), "no warning annotation off the main lane");
});

test("the freshness-restart fixture is exempt because runSweep judges it against the injected clock", () => {
  const file = "test/a-freshness-restart-lets-a-running-review-finish.test.ts";
  const r = censusExpiringFixtures({
    files: [file],
    readFile: (p: string) => readFileSync(joinPath(REPO_ROOT, p), "utf8"),
    // Far past the fixture's date: only an exemption keeps it out of `reported`.
    now: Date.parse("2027-01-01T00:00:00.000Z"),
    thresholdDays: THRESHOLD,
  });
  assert.deepEqual(r.reported, [], "the pinned-clock fixture is never reported as expiring");
  assert.equal(r.exempt.length, 1, "it is counted as exempt by its marker, not dropped from the census");
  assert.equal((r.exempt[0] as { file: string }).file, file);
});

// ── 2026-10-10: THE DERIVED STAMP THE LITERAL SCAN NEVER SAW ─────────────────────────────────────
//
// test/new-work-is-ordered-by-cost-of-delay.test.ts pinned `const NOW = Date.parse("2026-10-04…")`
// and stamped its ledger rows `ts: new Date(NOW - DAY).toISOString()`; the daemon path read them
// through the 7-day DISPATCH_VALUE_WINDOW_MS against a real git-commit clock, and main went red at
// 2026-10-10T12:00Z. The census read OK: no ISO literal sat on a field line, and `ts` had no row.
// The fixture below is a VERBATIM copy of that file's pre-#10656 lines.
const COST_OF_DELAY_BEFORE_10656 = readFileSync(
  joinPath(REPO_ROOT, "test/fixtures/expiring-fixture-census/cost-of-delay-before-10656.txt"),
  "utf8",
);
const COST_FILE = "test/new-work-is-ordered-by-cost-of-delay.test.ts";
const AUTHORED = Date.parse("2026-10-04T12:00:00Z");
const censusOf = (text: string, now = AUTHORED, readBaseFile?: (p: string) => string | undefined) =>
  censusExpiringFixtures({ files: [COST_FILE], readFile: () => text, now, thresholdDays: THRESHOLD, readBaseFile });

test("the census flags the pre-#10656 cost-of-delay fixture on the day it was written, naming 2026-10-10", () => {
  const r = censusOf(COST_OF_DELAY_BEFORE_10656);
  const lines = r.reported.map((x) => x.line).sort((a, b) => a - b);
  assert.deepEqual(lines, [19, 20], "both derived `ts` rows are reported, located to their lines");
  assert.equal(isBlocked({ reported: r.reported }), true, "a crossing the diff introduced blocks");
  const report = formatReport(r);
  assert.match(report, /BLOCKED/);
  assert.match(report, /ts="2026-10-03T12:00:00\.000Z"/, "the derived stamp is printed as the date it resolves to");
  assert.match(report, /goes red 2026-10-10/, "the day main actually went red");
  assert.match(report, /DISPATCH_VALUE_WINDOW_MS/, "and the window that judged it is named");
});

test("a derived-stamp crossing already on the base is inherited, not charged to the diff", () => {
  const r = censusOf(COST_OF_DELAY_BEFORE_10656, AUTHORED, () => COST_OF_DELAY_BEFORE_10656);
  assert.equal(r.reported.length, 2);
  assert.ok(r.reported.every((x) => x.inherited === true));
  assert.equal(isBlocked({ reported: r.reported }), false);
});

test("the dispatch-window row reads only a file that reaches the real-clock reader", () => {
  const unscoped = COST_OF_DELAY_BEFORE_10656.split("\n")
    .filter((l) => !l.includes("dispatchValueContextForSelection") && !l.includes(".buildDispatchValueContext?.("))
    .join("\n");
  const r = censusOf(unscoped);
  assert.deepEqual(r.reported, [], "a pure-function test with an injected clock is never measured against the window");
  assert.equal(r.population, 0);
});

test("a stamp derived from the real clock, or waived with its reason, is not reported", () => {
  const live = COST_OF_DELAY_BEFORE_10656.replace('const NOW = Date.parse("2026-10-04T12:00:00Z");', "const NOW = Date.now();");
  assert.deepEqual(censusOf(live).reported, []);
  const waived = COST_OF_DELAY_BEFORE_10656.replaceAll("  history.push(", `  // ${EXEMPT_MARKER} -- injected clock\n  history.push(`);
  const r = censusOf(waived);
  assert.deepEqual(r.reported, []);
  assert.equal(r.exempt.length, 2);
});

test("anchor arithmetic resolves units, products and getTime anchors, and skips what it cannot evaluate", () => {
  const consumer = "dispatchValueContextForSelection\n";
  const text = [
    'const T0 = new Date("2026-10-04T00:00:00Z").getTime();',
    "const HOUR = 60 * 60 * 1000;",
    "  ts: new Date(T0 - 2 * HOUR + 30_000).toISOString(),",
    "  ts: new Date(T0 - MYSTERY).toISOString(),",
    "  ts: new Date(other(T0)).toISOString(),",
    '  ts: new Date(Date.parse("2026-10-04T00:00:00Z")).toISOString(),',
  ].join("\n");
  const r = censusOf(consumer + text, Date.parse("2026-10-04T00:00:00Z"));
  assert.equal(r.population, 1, "only the evaluable offset is measured -- an unknown unit or a call is skipped, never guessed");
  assert.equal(r.reported.length, 1);
  assert.equal(new Date(r.reported[0].expiresAt).toISOString(), "2026-10-10T22:00:30.000Z");
});

test("a derived sweep stamp enters the 24-hour proof tier at its policy crossing", () => {
  const fixture = [
    `const T0 = Date.parse("${at(-13.5 * DAY)}");`,
    "const row = { lastActivityAt: new Date(T0).toISOString() };",
  ].join("\n");
  const r = censusExpiringFixtures(tree({ "test/a.test.ts": fixture }));
  assert.equal(r.population, 1);
  assert.deepEqual(r.reported.map(({ line, daysLeft }) => [line, daysLeft]), [[2, 0.5]]);
  assert.equal(isBlocked(r), false, "the named stamp is awaiting its shifted proof");
});

type ShiftMeasurement = { passed: boolean; pass: number; tests: number };
type ShiftResult = ShiftMeasurement | { error: unknown };
type ProvedRow = { file: string; line: number; daysLeft: number; verification?: { verdict: string; shiftDays?: number; reason?: string } };

/** `files` near-crossing files of `perFile` crossings each, plus one far crossing that no run proves. */
function crossings(files: number, perFile: number): ProvedRow[] {
  const rows: ProvedRow[] = [];
  for (let f = 0; f < files; f++) {
    for (let c = 0; c < perFile; c++) rows.push({ file: `test/near-${f}.test.ts`, line: c + 1, daysLeft: 0.1 + c / (perFile * 2) });
  }
  rows.push({ file: "test/far.test.ts", line: 1, daysLeft: 3 });
  return rows;
}

test("W1-T14578: the census reads each fixture once per run", () => {
  for (const [files, perFile] of [[3, 2], [8, 5]] as const) {
    const rows = crossings(files, perFile);
    const runs: Array<{ files: string[]; days: number }> = [];
    proveNearCrossings(rows, (batch, days) => {
      runs.push({ files: [...batch], days });
      // near-0 fails the clock control; near-1 goes red only shifted; every other file stays green.
      return new Map(batch.map((file): [string, ShiftResult] => [file,
        file === "test/near-0.test.ts" && days < 1 ? { passed: false, pass: 1, tests: 2 }
          : file === "test/near-1.test.ts" && days >= 1 ? { passed: false, pass: 1, tests: 2 }
            : { passed: true, pass: 2, tests: 2 }]));
    }, 0.001);
    const near = Array.from({ length: files }, (_, f) => `test/near-${f}.test.ts`);
    assert.equal(runs.length, 2, `${files} files x ${perFile} crossings: one control run and one shifted run, never one per crossing`);
    assert.deepEqual(runs[0], { files: near, days: 0.001 }, "the control run reads every near-crossing fixture once");
    assert.deepEqual(runs[1], { files: near.slice(1), days: 2 }, "the shifted run reads each fixture the control passed once");
    for (const row of rows.filter((r) => r.file !== "test/far.test.ts")) {
      const expected = row.file === "test/near-0.test.ts" ? "control_failed" : row.file === "test/near-1.test.ts" ? "confirmed" : "shifted_passed";
      assert.equal(row.verification?.verdict, expected, `${row.file}:${row.line} is reported from its file's one read`);
    }
    assert.equal(rows.at(-1)!.verification, undefined, "a crossing beyond the 24 h tier runs no suite");
  }
  const rows = crossings(2, 2);
  proveNearCrossings(rows, (batch, days) => {
    if (days >= 1) throw new Error("shifted run timed out");
    return new Map(batch.map((file): [string, ShiftResult] => [file, file === "test/near-0.test.ts" ? { error: new Error("never reported") } : { passed: true, pass: 1, tests: 1 }]));
  }, 0.001);
  assert.deepEqual(rows.slice(0, 4).map((r) => [r.file, r.verification?.verdict, r.verification?.reason]), [
    ["test/near-0.test.ts", "run_error", "Error: never reported"], ["test/near-0.test.ts", "run_error", "Error: never reported"],
    ["test/near-1.test.ts", "run_error", "Error: shifted run timed out"], ["test/near-1.test.ts", "run_error", "Error: shifted run timed out"],
  ], "a file with no verdict of its own is a run_error, and a run that reached none is one for every file in it");
  const silent = crossings(1, 1);
  proveNearCrossings(silent, () => new Map(), 0.001);
  assert.match(String(silent[0]!.verification?.reason), /test\/near-0\.test\.ts: the run returned no verdict for it/);
  const far = crossings(0, 0);
  proveNearCrossings(far, () => { throw new Error("a far crossing ran a suite"); }, 0.001);
  assert.equal(far[0]!.verification, undefined);
});

/** A checkout holding the shifted runner's preloads, the real clock shift and `files`. */
function shiftedRoot(files: Record<string, string>): string {
  const root = mkdtempSync(joinPath(tmpdir(), "rmd-batched-shift-"));
  mkdirSync(joinPath(root, "test", "setup"), { recursive: true });
  mkdirSync(joinPath(root, "scripts"));
  symlinkSync(joinPath(PROJECT_ROOT, "node_modules"), joinPath(root, "node_modules"), "dir");
  writeFileSync(joinPath(root, "test", "setup", "tmp-hygiene.ts"), "export {};\n");
  symlinkSync(joinPath(PROJECT_ROOT, "scripts", "clock-shift.mjs"), joinPath(root, "scripts", "clock-shift.mjs"));
  for (const [file, text] of Object.entries(files)) writeFileSync(joinPath(root, file), text);
  return root;
}

test("W1-T14578: one batched shifted run measures each file it reads", () => {
  // The crossing is read by shifted children, each moved from the host clock and never from this process's own
  // (possibly shifted) one, so it is placed on the host clock (W1-T14786).
  const crossing = Math.floor(performance.timeOrigin + performance.now()) + DAY / 2;
  const root = shiftedRoot({
    "test/green.test.ts": 'import { test } from "node:test";\ntest("one", () => {});\ntest("two", () => {});\n',
    "test/bomb.test.ts": `import { test } from "node:test";\nimport assert from "node:assert/strict";\ntest("fresh", () => {});\ntest("bomb", () => assert.ok(Date.now() < ${crossing}));\n`,
    "test/empty.test.ts": "export {};\n",
    "test/crash.test.ts": 'throw new Error("the module never loads");\n',
    "test/exit.test.ts": 'import { test } from "node:test";\ntest("green", () => {});\nprocess.exitCode = 1;\n',
    "test/slow.test.ts": 'import { test } from "node:test";\ntest("slow", { timeout: 20 }, () => new Promise((done) => setTimeout(done, 500)));\ntest("quick", () => {});\n',
  });
  try {
    let children = 0;
    const execFile: typeof execFileSync = ((file: string, args: string[], options: object) => {
      children++;
      return execFileSync(file, args, options);
    }) as typeof execFileSync;
    const files = ["test/green.test.ts", "test/bomb.test.ts", "test/empty.test.ts", "test/crash.test.ts", "test/exit.test.ts", "test/slow.test.ts"];
    const control = runSuitesShifted(root, files, 0.001, { execFile });
    const error = (file: string) => String((control.get(file) as { error: unknown }).error);
    assert.deepEqual(control.get("test/green.test.ts"), { passed: true, pass: 2, tests: 2 });
    assert.deepEqual(control.get("test/bomb.test.ts"), { passed: true, pass: 2, tests: 2 });
    assert.match(error("test/empty.test.ts"), /test\/empty\.test\.ts: (no named tests|never reported)/);
    assert.match(error("test/crash.test.ts"), /test\/crash\.test\.ts: never reported its own summary/);
    assert.deepEqual(control.get("test/exit.test.ts"), { passed: false, pass: 1, tests: 1 }, "a child that exits red after green tests is red");
    assert.match(error("test/slow.test.ts"), /test\/slow\.test\.ts: incomplete verdict \(cancelled 1\)/);
    const shifted = runSuitesShifted(root, files.slice(0, 2), 2, { execFile });
    assert.deepEqual(shifted.get("test/green.test.ts"), { passed: true, pass: 2, tests: 2 });
    assert.deepEqual(shifted.get("test/bomb.test.ts"), { passed: false, pass: 1, tests: 2 });
    assert.equal(children, 2, "each batch is one child process, whatever its file count");
    assert.throws(() => runSuitesShifted(root, ["test/missing.test.ts", "test/green.test.ts"], 2), /ENOENT/);
    assert.throws(() => runSuitesShifted(root, ["test/missing.test.ts"], 2), /ENOENT/);
    assert.deepEqual(runSuitesShifted(root, ["test/bomb.test.ts"], 2), new Map([["test/bomb.test.ts", { passed: false, pass: 1, tests: 2, failing: ["bomb"] }]]));
    assert.match(String((runSuitesShifted(root, ["test/crash.test.ts"], 2).get("test/crash.test.ts") as { error: unknown }).error), /no named tests/);
    const empty = (() => "# tests 0\n# pass 0\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n") as unknown as typeof execFileSync;
    assert.throws(() => runSuitesShifted(root, ["test/green.test.ts", "test/bomb.test.ts"], 2, { execFile: empty }), /shifted suite of 2 files: # tests 0/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T14578: the census bound is unchanged", () => {
  assert.equal(NEAR_CROSSING_HOURS, 24, "the near-crossing tier stays 24 h");
  const workflow = parseYaml(readFileSync(joinPath(PROJECT_ROOT, ".github", "workflows", "ci.yml"), "utf8")) as {
    jobs: Record<string, { name?: string; "timeout-minutes"?: number }>;
  };
  const lightGates = Object.values(workflow.jobs).filter((job) => job.name === "light-gates");
  assert.equal(lightGates.length, 1);
  assert.equal(lightGates[0]!["timeout-minutes"], 15, "the light-gates time limit stays 15 minutes");
  // Both runners spawn under the same per-child bound (DEFUSE_RUN_TIMEOUT_MS): 15 minutes.
  const root = shiftedRoot({ "test/a.test.ts": "", "test/b.test.ts": "" });
  try {
    const timeouts: number[] = [];
    const execFile = ((_file: string, _args: string[], options: { timeout: number }) => {
      timeouts.push(options.timeout);
      throw new Error("bounded");
    }) as unknown as typeof execFileSync;
    assert.throws(() => runSuitesShifted(root, ["test/a.test.ts", "test/b.test.ts"], 2, { execFile }), /bounded/);
    assert.throws(() => runSuiteShifted(root, "test/a.test.ts", 2, { execFile }), /bounded/);
    assert.deepEqual(timeouts, [15 * 60_000, 15 * 60_000]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const CONTRACT_JSON_FIXTURE = "contracts/automation-flow-v1-fixtures.json";
const JSON_FIXTURE_ISO_MANIFEST = "scripts/json-fixture-iso-classification.json";
const JSON_FIXTURE_ISO_CLASSIFICATIONS = new Set(["threshold-live", "exempt-by-design", "inert"]);

interface JsonFixtureIsoRow {
  file: string;
  count: number;
  classification: string;
  evidence: string[];
}

function readJsonFixtureIsoManifest(): JsonFixtureIsoRow[] {
  return JSON.parse(readFileSync(joinPath(PROJECT_ROOT, JSON_FIXTURE_ISO_MANIFEST), "utf8"));
}

const INERT_SHIFT_DAYS = 400;
const INERT_CONSUMERS_BY_FIXTURE: Readonly<Record<string, readonly string[]>> = {
  "test/fixtures/account-usage/claude-json.json": [
    "test/account-usage.test.ts",
    "test/account-identity-is-readable.test.ts",
    "test/host-view.test.ts",
    "test/every-view-body-matches-its-schema.test.ts",
    "test/a-credit-edge-is-ledgered-with-no-reader.test.ts",
    "test/the-capacity-read-cannot-say-which-account-it-measured.test.ts",
    "test/the-fleet-cannot-tell-it-has-crossed-into-credits.test.ts",
  ],
  "test/fixtures/rest-pulls-list/pulls-state-closed.json": ["test/rest-list-merged-at.test.ts"],
  "test/fixtures/onboard/expected-inventory.json": ["test/onboard-inventory.test.ts"],
};

function assertInertConsumerGreen(file: string, passed: boolean): void {
  assert.equal(passed, true, `${file}: inert consumer went red at +${INERT_SHIFT_DAYS} days; record for threshold-live follow-up`);
}

let inertMeasurement: {
  results: Array<{ file: string; passed: boolean }>;
  replayPassed: boolean;
  before: Map<string, Buffer>;
  after: Map<string, Buffer>;
} | undefined;

function measureInertConsumers(): NonNullable<typeof inertMeasurement> {
  // Either proof can run alone; a full-file run shares the expensive child runs.
  if (inertMeasurement) return inertMeasurement;
  const rows = readJsonFixtureIsoManifest();
  assertJsonFixtureIsoManifest(rows, readTrackedJsonFixtureIsoCounts());
  const inertRows = rows.filter(row => row.classification === "inert");
  assert.deepEqual(inertRows.map(row => row.file).sort(), Object.keys(INERT_CONSUMERS_BY_FIXTURE).sort());
  const files = [...new Set(inertRows.flatMap(row => {
    const consumers = INERT_CONSUMERS_BY_FIXTURE[row.file]!;
    for (const evidence of row.evidence) {
      assert.ok(consumers.includes(evidence.split(":")[0]!), `${row.file}: unmeasured consumer ${evidence}`);
    }
    return consumers;
  }))];
  assert.equal(files.length, 9, "all nine inert consumers must actually run");
  const fixtures = execFileSync("git", ["ls-files", "-z", "--", "test/fixtures", "contracts/*-fixtures.json"], {
    cwd: REPO_ROOT, encoding: "utf8",
  }).split("\0").filter(Boolean);
  assert.ok(rows.every(row => fixtures.includes(row.file)), "the byte comparison includes every manifest fixture");
  const snapshot = () => new Map(fixtures.map(file => [file, readFileSync(joinPath(REPO_ROOT, file))]));
  const before = snapshot();
  const results = files.map(file => ({ file, passed: runSuiteShifted(REPO_ROOT, file, INERT_SHIFT_DAYS) }));
  assert.equal(rows.find(row => row.file === CONTRACT_JSON_FIXTURE)?.classification, "exempt-by-design");
  const replayPassed = runSuiteShifted(REPO_ROOT, "test/contract-manifest-fixtures.test.ts", 0);
  inertMeasurement = { results, replayPassed, before, after: snapshot() };
  return inertMeasurement;
}

test("W1-T17396 criterion 1: every inert consumer suite stays green under a +400 day shift", () => {
  const { results, replayPassed } = measureInertConsumers();
  for (const { file, passed } of results) assertInertConsumerGreen(file, passed);
  assert.equal(replayPassed, true, "the exempt-by-design contract replay stays green unshifted");
});

test("W1-T17396 criterion 2: a shifted-red inert consumer fails the check and names the file", () => {
  const file = "test/inert-red.test.ts";
  const root = shiftedRoot({ [file]: [
    'import { test } from "node:test";',
    'import assert from "node:assert/strict";',
    `test("inert consumer becomes clock-sensitive", () => assert.ok(Date.now() - performance.timeOrigin < ${DAY}));`,
  ].join("\n") });
  try {
    assertInertConsumerGreen(file, runSuiteShifted(root, file, 0));
    const passed = runSuiteShifted(root, file, INERT_SHIFT_DAYS);
    assert.throws(() => assertInertConsumerGreen(file, passed), {
      name: "AssertionError",
      message: /test\/inert-red\.test\.ts: inert consumer went red at \+400 days/,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17396 criterion 3: a temporary fixture stamped 400 days back goes red under the same shift", () => {
  const file = "test/clock-aged.test.ts";
  // Children shift from the host clock, even when this enclosing suite is itself shifted.
  const stamp = new Date(performance.timeOrigin + performance.now() - INERT_SHIFT_DAYS * DAY).toISOString();
  const root = shiftedRoot({
    "test/dated.json": JSON.stringify({ lastActivityAt: stamp }),
    [file]: [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { readFileSync } from "node:fs";',
      'const fixture = JSON.parse(readFileSync(new URL("./dated.json", import.meta.url), "utf8"));',
      `test("fixture has not crossed its age threshold", () => assert.ok(Date.now() - Date.parse(fixture.lastActivityAt) < ${(INERT_SHIFT_DAYS + 1) * DAY}));`,
    ].join("\n"),
  });
  try {
    const before = readFileSync(joinPath(root, "test/dated.json"));
    assert.deepEqual(runSuiteShifted(root, file, 0, { measure: true }), { passed: true, pass: 1, tests: 1, failing: [] });
    assert.deepEqual(runSuiteShifted(root, file, INERT_SHIFT_DAYS, { measure: true }), { passed: false, pass: 0, tests: 1, failing: ["fixture has not crossed its age threshold"] });
    assert.deepEqual(readFileSync(joinPath(root, "test/dated.json")), before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T17396 criterion 4: the shifted runs leave every fixture byte-identical", () => {
  const { before, after } = measureInertConsumers();
  for (const [file, bytes] of before) assert.deepEqual(after.get(file), bytes, `${file}: shifted runs changed fixture bytes`);
});

function readTrackedJsonFixtureIsoCounts(): Map<string, number> {
  return scanTrackedJsonFixtureIsoCounts({
    execFile: (cmd, args, options) => execFileSync(cmd, args, { ...options, cwd: PROJECT_ROOT }),
    readFile: (file) => readFileSync(joinPath(PROJECT_ROOT, file), "utf8"),
  });
}

function assertJsonFixtureIsoManifest(rows: readonly JsonFixtureIsoRow[], liveCounts: ReadonlyMap<string, number>): void {
  const classified = new Set<string>();
  for (const { file, count, classification } of rows) {
    assert.ok(JSON_FIXTURE_ISO_CLASSIFICATIONS.has(classification), `${file}: unknown classification ${classification}`);
    if (classification === "threshold-live") {
      assert.ok(file.startsWith("test/fixtures/"), `${file}: threshold-live row is outside the aging root test/fixtures/`);
    }
    const liveCount = liveCounts.get(file) ?? 0;
    assert.ok(liveCount === count, `${file}: found ${liveCount} ISO stamps, manifest records ${count}`);
    assert.ok(liveCount > 0, `${file}: manifest row has no tracked ISO stamps`);
    assert.ok(!classified.has(file), `${file}: duplicate manifest row`);
    classified.add(file);
  }
  const missing = [...liveCounts.keys()].filter((file) => !classified.has(file));
  assert.ok(missing.length === 0, `Missing ISO classification for ${missing.join(", ")}`);
}

test("W1-T19163 criterion 1: a threshold-live row outside test/fixtures is refused by name", () => {
  const rows = [{ file: CONTRACT_JSON_FIXTURE, count: 1, classification: "threshold-live", evidence: [] }];
  assert.throws(() => assertJsonFixtureIsoManifest(rows, new Map([[CONTRACT_JSON_FIXTURE, 1]])), {
    message: /^contracts\/automation-flow-v1-fixtures\.json:/,
  });
});

test("W1-T19163 criterion 3: a threshold-live row under test/fixtures still validates", () => {
  const file = "test/fixtures/aged/clock.json";
  const rows = [{ file, count: 1, classification: "threshold-live", evidence: [] }];
  assertJsonFixtureIsoManifest(rows, new Map([[file, 1]]));
});

test("W1-T19163 criterion 4: the exempt-by-design and inert rows still validate", () => {
  const rows = [
    { file: CONTRACT_JSON_FIXTURE, count: 1, classification: "exempt-by-design", evidence: [] },
    { file: "test/snapshots/result.json", count: 2, classification: "inert", evidence: [] },
  ];
  assertJsonFixtureIsoManifest(rows, new Map(rows.map(({ file, count }) => [file, count])));
});

test("W1-T17394 criterion 1: an ISO-bearing tracked JSON file with no manifest row fails the test", () => {
  const rows = readJsonFixtureIsoManifest().filter(({ file }) => file !== CONTRACT_JSON_FIXTURE);
  const counts = readTrackedJsonFixtureIsoCounts();
  assert.throws(() => assertJsonFixtureIsoManifest(rows, counts), {
    message: `Missing ISO classification for ${CONTRACT_JSON_FIXTURE}`,
  });
});

test("W1-T17394 criterion 2: a row whose recorded count differs from the live count fails the test", () => {
  const counts = readTrackedJsonFixtureIsoCounts();
  const liveCount = counts.get(CONTRACT_JSON_FIXTURE);
  assert.ok(liveCount !== undefined, `Expected to find ISO stamps in ${CONTRACT_JSON_FIXTURE}`);
  const rows = readJsonFixtureIsoManifest().map((row) => row.file === CONTRACT_JSON_FIXTURE
    ? { ...row, count: liveCount + 1 }
    : row);
  assert.throws(() => assertJsonFixtureIsoManifest(rows, counts), {
    message: `${CONTRACT_JSON_FIXTURE}: found ${liveCount} ISO stamps, manifest records ${liveCount + 1}`,
  });
});

test("W1-T17394 criterion 3: the population read finds contracts/automation-flow-v1-fixtures.json", () => {
  const counts = readTrackedJsonFixtureIsoCounts();
  assert.ok(counts.has(CONTRACT_JSON_FIXTURE), `Expected to find ISO stamps in ${CONTRACT_JSON_FIXTURE}`);
  assertJsonFixtureIsoManifest(readJsonFixtureIsoManifest(), counts);
});

test("W1-T17394 criterion 4: an unknown classification value fails the test", () => {
  const rows = readJsonFixtureIsoManifest().map((row) => row.file === CONTRACT_JSON_FIXTURE
    ? { ...row, classification: "unknown" }
    : row);
  const counts = readTrackedJsonFixtureIsoCounts();
  assert.throws(() => assertJsonFixtureIsoManifest(rows, counts), {
    message: `${CONTRACT_JSON_FIXTURE}: unknown classification unknown`,
  });
});

const JSON_ISO_REPORT_PREFIX = "expiring-fixture-census: JSON ISO report (report-only) ";
type FlaggedJsonRow = Omit<JsonFixtureIsoRow, "evidence">;

function parseJsonIsoReport(output: string[]) {
  const line = output.find((message) => message.startsWith(JSON_ISO_REPORT_PREFIX));
  assert.ok(line, "the census must emit its JSON ISO report");
  return JSON.parse(line.slice(JSON_ISO_REPORT_PREFIX.length)) as {
    flaggedFiles: number;
    classifiedOccurrences: number;
    actionablePositiveOccurrences: number;
    falsePositiveOccurrences: number;
    actionablePositives: FlaggedJsonRow[];
    falsePositives: FlaggedJsonRow[];
    unclassified: { file: string; observedCount: number }[];
  };
}

async function runJsonFixtureCensus({
  tests = {},
  json,
  manifest,
}: {
  tests?: Record<string, string>;
  json?: Record<string, string>;
  manifest?: FlaggedJsonRow[];
} = {}) {
  const output: string[] = [];
  const code = await main({
    execFile: (cmd, args, options) => {
      if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
      if (args[1] === "test/*.test.ts") return Object.keys(tests).join("\n");
      if (json === undefined) return execFileSync(cmd, args, { ...options, cwd: PROJECT_ROOT });
      assert.deepEqual(args, ["ls-files", "-z", "--", "test/**/*.json", "contracts/*-fixtures.json"]);
      return Object.keys(json).join("\0");
    },
    readFile: (file) => {
      if (file in tests) return tests[file];
      if (json === undefined) return readFileSync(joinPath(PROJECT_ROOT, file), "utf8");
      if (file === JSON_FIXTURE_ISO_MANIFEST && manifest !== undefined) return JSON.stringify(manifest);
      assert.ok(file in json, `${file} is absent from the fixture tree`);
      return json[file];
    },
    listJsonFixtures: () => [],
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: {},
    now: () => NOW,
    env: { CENSUS_MAIN_BRANCH_RUN: "1", RMD_CI_REPORT: "1" },
    log: (message) => output.push(message),
  });
  return { code, output };
}

const INERT_JSON_ROW = { file: "test/snapshots/history.json", count: 1, classification: "inert" };
const LIVE_JSON_ROW = { file: "test/fixtures/aged/clock.json", count: 2, classification: "threshold-live" };

function jsonWithIsoStamps(count: number) {
  return JSON.stringify(Array.from({ length: count }, () => ({ observedAt: at(-12 * DAY) })));
}

test("W1-T17395 criterion 1: the census verdict and exit code over test/*.test.ts are unchanged by the JSON arm", async () => {
  for (const { age, code } of [{ age: 1, code: 0 }, { age: 12, code: 1 }]) {
    const tests = { "test/fixture.test.ts": `lastActivityAt: "${at(-age * DAY)}",` };
    const control = await runJsonFixtureCensus({ tests, json: {}, manifest: [] });
    const measured = await runJsonFixtureCensus({
      tests,
      json: { [LIVE_JSON_ROW.file]: jsonWithIsoStamps(LIVE_JSON_ROW.count) },
      manifest: [LIVE_JSON_ROW],
    });
    assert.equal(parseJsonIsoReport(control.output).flaggedFiles, 0);
    assert.deepEqual(parseJsonIsoReport(measured.output).actionablePositives, [LIVE_JSON_ROW]);
    assert.equal(control.code, code);
    assert.equal(measured.code, control.code);
    assert.equal(control.output.some((message) => message.startsWith("::error")), code === 1);
    assert.deepEqual(measured.output.slice(0, -1), control.output.slice(0, -1));
  }
});

test("W1-T17395 criterion 2: the naive ISO rule's false-positive set is the non-threshold-live manifest rows", async () => {
  const manifest = readJsonFixtureIsoManifest().map(({ file, count, classification }) => ({ file, count, classification }));
  const expected = manifest.filter(({ classification }) => classification !== "threshold-live");
  assert.ok(expected.some(({ file }) => file === CONTRACT_JSON_FIXTURE), "the sample must include a contract fixture");
  const { output } = await runJsonFixtureCensus();
  const report = parseJsonIsoReport(output);
  assert.equal(report.flaggedFiles, manifest.length);
  assert.deepEqual(report.unclassified, []);
  assert.deepEqual(new Set(report.falsePositives), new Set(expected));
  assert.equal(report.falsePositiveOccurrences, expected.reduce((total, row) => total + row.count, 0));
  assert.equal(report.classifiedOccurrences, manifest.reduce((total, row) => total + row.count, 0));
});

test("W1-T17395 criterion 3: a threshold-live row is an actionable positive, not a false positive", async () => {
  const noDate = "test/fixtures/no-date.json";
  const { output } = await runJsonFixtureCensus({
    json: {
      [LIVE_JSON_ROW.file]: jsonWithIsoStamps(1),
      [INERT_JSON_ROW.file]: jsonWithIsoStamps(INERT_JSON_ROW.count),
      [noDate]: "{}",
    },
    manifest: [LIVE_JSON_ROW, INERT_JSON_ROW, { ...LIVE_JSON_ROW, file: noDate }],
  });
  const report = parseJsonIsoReport(output);
  assert.equal(report.flaggedFiles, 2);
  assert.deepEqual(report.actionablePositives, [LIVE_JSON_ROW]);
  assert.equal(report.actionablePositiveOccurrences, LIVE_JSON_ROW.count);
  assert.deepEqual(report.falsePositives, [INERT_JSON_ROW]);
  assert.equal(report.falsePositiveOccurrences, INERT_JSON_ROW.count);
  assert.equal(report.classifiedOccurrences, LIVE_JSON_ROW.count + INERT_JSON_ROW.count);
});

test("W1-T17395 criterion 4: a flagged JSON fixture leaves the census exit code at 0", async () => {
  const unclassified = "test/fixtures/unclassified.json";
  const { code, output } = await runJsonFixtureCensus({
    json: { [INERT_JSON_ROW.file]: jsonWithIsoStamps(INERT_JSON_ROW.count), [unclassified]: jsonWithIsoStamps(1) },
    manifest: [INERT_JSON_ROW],
  });
  const report = parseJsonIsoReport(output);
  assert.deepEqual(report.falsePositives, [INERT_JSON_ROW]);
  assert.deepEqual(report.unclassified, [{ file: unclassified, observedCount: 1 }]);
  assert.equal(code, 0);
  assert.ok(output.every((message) => !message.startsWith("::error")));
});

test("an unreadable JSON classification is reported without blocking the census", async () => {
  const { code, output } = await runJsonFixtureCensus({ json: {} });
  assert.match(output.at(-1) ?? "", /JSON ISO report \(report-only\) unavailable: .*json-fixture-iso-classification\.json/);
  assert.equal(code, 0);
});


async function mainRepairCensus({
  inherited = true,
  introduced = false,
  headRef = "run-main-repair-c76efd624ec7-1798275752170",
  unreadableBase = false,
  verdict = "confirmed",
  populationDrop = false,
  field = "lastActivityAt",
}: {
  inherited?: boolean;
  introduced?: boolean;
  headRef?: string;
  unreadableBase?: boolean;
  verdict?: "confirmed" | "control_failed" | "run_error";
  populationDrop?: boolean;
  field?: "lastActivityAt" | "deadline";
} = {}) {
  const fixture = `const row = { ${field}: "${at((field === "deadline" ? 0.5 : -13.5) * DAY)}" };`;
  const files = [inherited && "test/inherited.test.ts", introduced && "test/introduced.test.ts"].filter(Boolean) as string[];
  const output: string[] = [];
  const shifts: number[] = [];
  const code = await main({
    execFile: (cmd, args) => {
      if (cmd === "node") return JSON.stringify({ staleDays: THRESHOLD });
      if (args[0] === "ls-files") return files.join("\n");
      if (args[0] === "rev-parse" || args[0] === "merge-base") {
        if (unreadableBase) throw new Error("base unavailable");
        return "base-sha";
      }
      if (args[0] === "show") return args[1].endsWith(":test/inherited.test.ts") ? fixture : "";
      throw new Error(`unexpected command: ${cmd} ${args.join(" ")}`);
    },
    listJsonFixtures: () => [],
    readFile: () => fixture,
    now: () => NOW,
    assertAged: () => undefined,
    assertComplete: () => undefined,
    recordedPopulationByFile: Object.fromEntries(files.map(file => [file, populationDrop ? 2 : 1])),
    env: headRef ? { GITHUB_HEAD_REF: headRef } : {},
    log: line => output.push(line),
    runSuites: (batch, days) => {
      shifts.push(days);
      return new Map(batch.map(file => [file, verdict === "run_error" ? { error: new Error("runner unavailable") }
        : { passed: verdict === "confirmed" && days < 1, pass: days < 1 ? 1 : 0, tests: 1 }]));
    },
  });
  assert.ok(shifts.length > 0, "the near crossing reached the shifted-run producer");
  return { code, report: output.join("\n") };
}

test("a main repair reports a confirmed inherited fixture crossing without blocking", async () => {
  // The names the fleet has pushed: a repair, a revert and a ratchet repair.
  for (const headRef of ["run-main-repair-c76efd624ec7-1798275752170", "run-main-repair-revert-cdf2364a4bcf-1795740334310",
    "run-main-repair-ratchet-cdf2364a4bcf-1795740334310"]) {
    const { code, report } = await mainRepairCensus({ headRef });
    assert.equal(code, 0, headRef);
    assert.match(report, /expiring-fixture-census: CLEAR/);
    assert.doesNotMatch(report, /BLOCKED/);
    assert.match(report, /test\/inherited.test.ts:1.*goes red 2026-09-10.*inherited from the base/);
    assert.match(report, /confirmed/);
  }
});

test("a main repair that introduces a confirmed fixture crossing remains blocked", async () => {
  const { code, report } = await mainRepairCensus({ inherited: false, introduced: true });
  assert.equal(code, 1);
  assert.match(report, /BLOCKED/);
  assert.match(report, /test\/introduced.test.ts:1/);
  assert.match(report, /confirmed/);
  assert.doesNotMatch(report, /inherited from the base/);
});

test("a main repair charges only the introduced crossing beside an inherited one", async () => {
  const mixed = await mainRepairCensus({ introduced: true });
  assert.equal(mixed.code, 1);
  assert.match(mixed.report, /BLOCKED/);
  assert.match(mixed.report, /test\/inherited.test.ts:1.*inherited from the base/);
  assert.match(mixed.report, /test\/introduced.test.ts:1/);
  const inheritedOnly = await mainRepairCensus();
  assert.equal(inheritedOnly.code, 0, "removing the introduced crossing clears the run");
  assert.match(inheritedOnly.report, /CLEAR/);
});

test("a confirmed inherited fixture crossing still blocks outside the main repair lane", async () => {
  for (const headRef of ["run-feature-123", "main-repair-abcdef123456", "run-main-repair-notes-123", "feature/run-main-repair-abcdef123456-123", ""]) {
    const { code, report } = await mainRepairCensus({ headRef });
    assert.equal(code, 1, headRef || "absent head ref");
    assert.match(report, /BLOCKED/);
    assert.match(report, /inherited from the base/);
    assert.match(report, /confirmed/);
  }
});

test("main repair attribution stays strict with an unreadable base or a population drop", async () => {
  for (const options of [{ unreadableBase: true }, { populationDrop: true }]) {
    const { code, report } = await mainRepairCensus(options);
    assert.equal(code, 1);
    assert.match(report, /BLOCKED/);
  }
});


test("main repair leaves inherited control failures and runner errors charged", async () => {
  for (const verdict of ["control_failed", "run_error"] as const) {
    const { code, report } = await mainRepairCensus({ field: "deadline", verdict });
    assert.equal(code, 1);
    assert.match(report, /BLOCKED/);
    assert.match(report, /inherited from the base/);
    assert.ok(report.includes(verdict));
  }
});
