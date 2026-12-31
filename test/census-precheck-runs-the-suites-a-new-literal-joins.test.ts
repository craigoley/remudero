import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gitRepo } from "./helpers/git-repo.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as precheck from "../scripts/census-precheck.mjs";

const SKILL = "test/rules/every-applies-to-skill-is-selectable-and-bounded.test.ts";
const LEDGER = "test/ledger-rotation.test.ts";
const UNION = "test/a-union-read-of-an-unretained-step-is-refused.test.ts";
const SPEND = "test/spend-is-counted-once-at-its-producer.test.ts";
const ENV = "test/env-var-registry.test.ts";
const ERROR = "test/error-subclass-census.test.ts";
const REACH = "test/the-affected-suite-reach-ratchet.test.ts";
const STEPS = [LEDGER, UNION, SPEND];
const SOURCE = "src/lib/sweep-plan.ts";

function evaluate(head: string | null, base: string | null = "", changed = [SOURCE], fail: string[] = []) {
  const runs: string[][] = [];
  const reads: string[] = [];
  const result = precheck.evaluateAdmittedCensusSuites({
    changed,
    readHead: (path: string) => { reads.push(path); return path === SOURCE ? head : null; },
    readBase: (path: string) => { reads.push(path); return path === SOURCE ? base : null; },
    loadMembers: () => [],
    runSuites: (files: string[]) => { runs.push(files); return fail; },
  });
  assert.equal(runs.flat().filter((file) => file === SKILL).length, changed.length > 0 ? 1 : 0,
    "the mandatory skill census runs exactly once for a nonempty diff");
  const subjectRuns = runs.map((files) => files.filter((file) => file !== SKILL)).filter((files) => files.length > 0);
  return { result, runs: subjectRuns, reads };
}

test("test/census-precheck-runs-the-suites-a-new-literal-joins.test.ts: the #9041-shaped step diff runs and refuses ledger and spend; env additions run; no new literal starts no triggered child", () => {
  const base = 'if (row.step === "sweep.existing") return true;';
  const head = base + '\nif (row.step === "sweep.plan_round.pushed") return true;\nlog("sweep.plan_round.worker", { total_cost_usd: 3 });';
  const found = evaluate(head, base, [SOURCE], [LEDGER, SPEND]);
  assert.deepEqual(found.runs, [STEPS]);
  assert.equal(found.result.unmeasured, null);
  assert.equal(found.result.violations.length, 2);
  assert.match(found.result.violations[0], /^census-suite: test\/ledger-rotation\.test\.ts fails — run npm run census:ledger-rotation.*src\/lib\/ledger\.ts/);
  assert.match(found.result.violations[1], /census:spend.*src\/lib\/spend-rows\.ts/);
  assert.ok(found.reads.every((path) => path === SOURCE), "unchanged registry files are never read to select suites");
  assert.deepEqual(evaluate("process.env.RMD_NEW_CENSUS_TOKEN", "").runs, [[ENV]]);
  assert.deepEqual(evaluate("const value = 2;", "const value = 1;").runs, []);
});

test("W1-T5692: each step spelling joins all three ledger censuses; existing or removed literals do not", () => {
  for (const text of [
    'row.step === "fresh.step"', "step === 'fresh.step'", 'case "fresh.step": break;',
    'log("fresh.step", {})', "deps.logWorker('fresh.step', {})", '({ step: "fresh.step" })',
    'log(`fresh.step`, {})',
  ]) {
    assert.deepEqual(evaluate(text).runs, [STEPS], text);
    assert.deepEqual(evaluate(text + "\nconst value = 2;", text).runs, [], text);
    assert.deepEqual(evaluate("", text).runs, [], `${text}: removing a literal keeps the source in the graph`);
    assert.deepEqual(evaluate(null, text).runs, [[REACH]],
      `${text}: deleting the source runs only reach, not the ledger censuses`);
  }
  assert.deepEqual(evaluate('log("fresh.step", {})', null).runs, [STEPS]);
  assert.deepEqual(evaluate('const unrelated = "fresh.step";').runs, []);
  assert.deepEqual(evaluate('log("fresh.step", {})', "", ["test/example.test.ts"]).runs, []);
});

test("W1-T5692: env and direct Error class additions are compared with base token sets", () => {
  for (const text of ["process.env.RMD_NEW_TOKEN", "process.env.REMUDERO_NEW_TOKEN", "'RMD_NEW_TOKEN'"]) {
    assert.deepEqual(evaluate(text).runs, [[ENV]]);
    assert.deepEqual(evaluate(text + "; changed();", text).runs, []);
  }
  assert.deepEqual(evaluate("class FreshError extends Error {}").runs, [[ERROR]]);
  assert.deepEqual(evaluate("class FreshError extends Errorish {}").runs, []);
  assert.deepEqual(evaluate("class FreshError extends RmdError {}").runs, []);
  assert.deepEqual(evaluate("class FreshError extends Error {}", "class FreshError extends Error {}").runs, []);
});

test("W1-T5692: changing a census registry starts its suites even without literal growth", () => {
  for (const [path, files] of [
    ["src/lib/ledger.ts", STEPS], ["src/lib/spend-rows.ts", STEPS],
    ["src/lib/config-schema.ts", [ENV]], ["scripts/error-subclass-baseline.json", [ERROR]],
  ] as [string, string[]][]) assert.deepEqual(evaluate("", "", [path]).runs, [files]);
});

test("W1-T5692: triggered and admitted suites share one deduplicated child; unreadable content and failed children name their reason", () => {
  const runs: string[][] = [];
  const input = {
    changed: [SOURCE], readHead: () => 'log("fresh.step", {}); process.env.RMD_NEW_TOKEN; class FreshError extends Error {}',
    readBase: () => "", loadMembers: () => [{ testFile: LEDGER, script: "census:ledger-rotation", walks: ["src/"] }],
    runSuites: (files: string[]) => { runs.push(files); return []; },
  };
  assert.deepEqual(precheck.evaluateAdmittedCensusSuites(input), { violations: [], unmeasured: null });
  assert.deepEqual(runs, [[...STEPS, ENV, ERROR, SKILL]]);
  const unread = precheck.evaluateAdmittedCensusSuites({ ...input, readHead: () => { throw new Error("cannot read head"); } });
  assert.deepEqual(unread, { violations: [], unmeasured: "cannot read head" });
  const failed = precheck.evaluateAdmittedCensusSuites({ ...input, runSuites: () => { throw new Error("child timed out"); } });
  assert.deepEqual(failed, { violations: [], unmeasured: "child timed out" });
  const empty = precheck.evaluateAdmittedCensusSuites({ ...input, changed: [], loadMembers: () => { throw new Error("must not load"); } });
  assert.deepEqual(empty, { violations: [], unmeasured: null });
});

test("W1-T5692: triggered suite registrations expose executable scripts and leave the CI-only baseline", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const scripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts;
  const ciOnly = JSON.parse(readFileSync(join(root, precheck.PRECHECK_PARITY_BASELINE), "utf8")).ciOnly;
  for (const member of precheck.PRECHECK_TRIGGERED_SUITES) {
    assert.deepEqual(precheck.PRECHECK_PARITY[member.testFile], { run: member.script });
    assert.equal(typeof member.trigger, "function");
    assert.ok(scripts[member.script].endsWith(member.testFile));
    assert.ok(!ciOnly.includes(member.testFile));
  }
  assert.deepEqual(precheck.PRECHECK_TRIGGERED_SUITES.map((member: { testFile: string }) => member.testFile), [
    ...STEPS, ENV, ERROR,
    "test/cycle-ratchet.test.ts",
    "test/source-size-baseline-is-enforced.test.ts",
    "test/citation-anchor-census.test.ts",
    "test/the-affected-suite-reach-ratchet.test.ts",
    "test/node-24-runtime-compatibility.test.ts",
    "test/every-priced-ledger-step-is-in-the-config-garden-read.test.ts",
    "test/host-capability-fixtures.test.ts",
    "test/no-test-drives-a-real-preflight-against-the-repository-root.test.ts",
    "test/a-near-fixture-crossing-blocks-only-once-a-shifted-run-proves-it-red.test.ts",
    "test/every-host-git-spawn-into-a-worktree-uses-the-hardened-leaf.test.ts",
    "test/worktree-creation-census.test.ts",
  ]);
});

test("W1-T5692: the CLI supplies head and merge-base readers to the triggered suites", (t) => {
  const repo = gitRepo({ kind: "literal-census-precheck" });
  try {
    mkdirSync(join(repo.dir, "src", "lib"), { recursive: true });
    writeFileSync(join(repo.dir, SOURCE), 'log("sweep.existing", {});');
    mkdirSync(join(repo.dir, "test"));
    writeFileSync(join(repo.dir, SPEND), "// suite supplied through the injected runner\n");
    repo.git("add", "src", "test");
    repo.git("commit", "--quiet", "-m", "base source");
    repo.git("switch", "--quiet", "-c", "work");
    writeFileSync(join(repo.dir, SOURCE), 'log("sweep.plan_round.worker", { total_cost_usd: 3 });');
    const runs: string[][] = [];
    const errors: string[] = [];
    t.mock.method(console, "error", (...args: unknown[]) => errors.push(args.join(" ")));
    assert.equal(precheck.main(["--root", repo.dir, "--base", "main"], {
      admitted: () => [],
      runSuites: ({ root, files }: { root: string; files: string[] }) => {
        runs.push(files);
        if (root === repo.dir) {
          assert.equal(readFileSync(join(root, SOURCE), "utf8"), 'log("sweep.plan_round.worker", { total_cost_usd: 3 });');
          return [SPEND];
        }
        assert.equal(readFileSync(join(root, SOURCE), "utf8"), 'log("sweep.existing", {});');
        return [];
      },
    }), 1);
    assert.deepEqual(runs, [[...STEPS, SKILL], [SPEND]]);
    assert.ok(errors.some((line) => line.includes("census:spend; declare SPEND_STEP_ROLES in src/lib/spend-rows.ts")));
  } finally {
    repo.cleanup();
  }
});

test("W1-T5692: the existing real suite child reports a triggered failure", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-literal-census-"));
  try {
    mkdirSync(join(root, "test"));
    const file = "test/literal.test.ts";
    writeFileSync(join(root, file), 'import { test } from "node:test"; import assert from "node:assert/strict"; test("a registration is required", () => assert.equal(1, 2));');
    assert.deepEqual(precheck.runCensusSuitesViaChild({ root, files: [file] }), [file]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T19926: a change that can move the census of live ledger reads asks it before the push, and no other change does", () => {
  const suite = "test/every-live-ledger-decision-step-survives-rotation.test.ts";
  const row = precheck.PRECHECK_PATH_TRIGGERED_SUITES.find((it: { testFile: string }) => it.testFile === suite);
  const asks = (head: string | null, base: string | null, path = SOURCE, present = true): boolean => row.trigger({
    changed: [path],
    readHead: (file: string) => file === suite ? (present ? "here" : null) : head,
    readBase: (file: string) => file === suite ? "here" : base,
  });
  const reader = (name: string, body: string) => `export function ${name}(rows) {\n  ${body}\n}\n`;
  const constant = reader("latest", "return rows.findLast((row) => row.step === RETRO_LEDGER_READ_STEP);");
  const reads = [
    constant,
    reader("share", "return rows.some(row => row.step !== steps.OPERATOR_INTERVENTION_STEP);"),
    reader("probe", 'if (step === "sweep.merge_probe.main_pinned") return true;'),
    reader("cause", 'switch (row.step) {\n    case "daemon.pause": return 1;\n  }'),
    reader("archived", "return readLedgerUnionLines(dir);"),
  ];
  for (const text of reads) {
    assert.equal(asks(text, "const a = 1;"), true, `added: ${text}`);
    assert.equal(asks("const a = 1;", text), true, `removed, which leaves a stale entry: ${text}`);
    assert.equal(asks(null, text), true, `deleted: ${text}`);
    assert.equal(asks(text.replace("function ", "function renamed_"), text), true, `moved to a new name: ${text}`);
    assert.equal(asks(`const a = 1;\n${text}`, text), false, `untouched: ${text}`);
    assert.equal(asks(text, "", "test/example.test.ts"), false, "a test file is not in the census");
    assert.equal(asks(text, "", SOURCE, false), false, "a tree without the suite starts no child");
  }
  for (const text of [
    "// row.step === RETRO_LEDGER_READ_STEP", 'if (typeof step === "string") return;',
    'switch (kind) {\n  case "daemon.pause": return 1;\n}', 'import { readLedgerUnionLines } from "./ledger-union.js";',
  ]) assert.equal(asks(text, ""), false, text);
  assert.equal(asks("", "", "src/lib/ledger.ts"), true, "the retained steps live there");
  assert.equal(asks("", "", suite), true, "the suite's own entries");
});
