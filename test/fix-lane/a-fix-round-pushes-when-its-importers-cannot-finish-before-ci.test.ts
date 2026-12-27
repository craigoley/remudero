// A round that changed a widely imported file selected 605 suites at the median and finished 30 of them before CI's own
// answer time ended the preflight. The wait bought a part of an answer that CI was about to give whole.
import assert from "node:assert/strict";
import { test } from "node:test";

import { importersPastBudgetMs } from "#src/cli/commands/fix.js";
import { passingTitle, runRound, sibling, source } from "#test/helpers/fix-preflight-round.js";

const manifest = "scripts/test-tier-manifest.json";
const cheap = "test/fix-lane/b-cheap-importer.test.ts";
const reader = "test/fix-lane/c-reader.test.ts";
const importsSource = `import { test } from "node:test";\nimport { stamp } from "#src/cli/commands/fix.js";\ntest("cheap importer", () => { void stamp; });\n`;
const readsSource = `import { ok } from "node:assert";\nimport { readFileSync } from "node:fs";\nimport { test } from "node:test";\n` +
  `test("reads the source", () => ok(readFileSync("${source}", "utf8").includes("stamp")));\n`;
const seed = (costs: Record<string, number>, files: Record<string, string> = {}) => ({ [manifest]: JSON.stringify({ files: costs }), ...files });

test("importers whose measured cost is past the time left go to CI, and the round pushes without running one", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { budgetMs: 120_000,
    seed: seed({ [sibling]: 9_000_000, [cheap]: 5, [reader]: 5 }, { [cheap]: importsSource, [reader]: readsSource }) });
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.suites_selected, preflight?.suites_ran, preflight?.first_left_to_ci],
    ["partial", 3, 1, cheap], `the reader runs, both importers are left: ${JSON.stringify(preflight)}`);
  assert.match(String(preflight?.reason), /^2 suite\(s\) that only import the change need about \d+ms, past the \d+ms left$/);
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});

test("importers that fit the time left all run, so a regression one of them shows still refuses the round", async t => {
  const red = await runRound(t, [fx => fx.writeSource("lost", 1)], { budgetMs: 120_000,
    seed: seed({ [sibling]: 50, [cheap]: 5 }, { [cheap]: importsSource }) });
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]);
  assert.deepEqual(red.pushes, []);
});

test("a changed suite runs whatever its measured cost, so its own regression still refuses the round", async t => {
  const red = await runRound(t, [fx => {
    fx.writeSource("lost", 1);
    fx.write(sibling, fx.repo.git("show", `HEAD:${sibling}`) + "\n// touched by the round\n");
  }], { budgetMs: 120_000, seed: seed({ [sibling]: 9_000_000 }) });
  assert.equal(red.rows.find(row => row.step === "fix.commit_refused")?.reason, "affected-suite-red", JSON.stringify(red.preflightRows));
  assert.deepEqual(red.pushes, []);
});

test("the estimate adds each suite's overhead to its measured cost, and an unmeasured suite adds only the overhead", () => {
  const costs = new Map([["a", 1_000], ["b", 2_000]]);
  assert.equal(importersPastBudgetMs(["a", "b"], costs, 0, 3_000), undefined, "a set that just fits runs");
  assert.equal(importersPastBudgetMs(["a", "b"], costs, 0, 2_999), 3_000);
  assert.equal(importersPastBudgetMs(["a", "b", "new"], costs, 500, 4_499), 4_500);
  assert.equal(importersPastBudgetMs(["new"], costs, 0, 1), undefined, "with nothing measured there is no reason to stop");
});
