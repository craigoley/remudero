import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { budgetEndedFixPreflight, fixAffectedSuites } from "#src/cli/commands/fix.js";
import { passingTitle, runRound, sibling, source } from "#test/helpers/fix-preflight-round.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** A fixture tree, and its paths in `git ls-files -z` form. */
function tree(t: TestContext, name: string, files: Record<string, string>): { dir: string; tracked: string } {
  const { dir } = ownedFixtureDir(t, name);
  const all = { "package.json": JSON.stringify({ imports: { "#src/*": "./src/*", "#test/*": "./test/*" } }), ...files };
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return { dir, tracked: Object.keys(all).join("\0") };
}

const readsA = 'import { readFileSync } from "node:fs";\nreadFileSync("src/lib/a.ts", "utf8");\n';

test("W1-T16376 criterion 1: a suite that reads a changed file as text is selected beside its importers", t => {
  const { dir, tracked } = tree(t, "fix-preflight-readers", {
    "src/lib/a.ts": "export const a = 1;",
    "src/lib/other.ts": "export const other = 1;",
    "test/importer.test.ts": 'import "#src/lib/a.js";',
    "test/declares.test.ts": "// @census-reads: src/lib/a.ts\nexport {};\n",
    "test/reads.test.ts": readsA,
    "test/reads-other.test.ts": 'import { readFileSync } from "node:fs";\nreadFileSync("src/lib/other.ts", "utf8");\n',
    "test/walks-dir.test.ts": "// @census-reads: src/lib/\nexport {};\n",
  });
  const selected = fixAffectedSuites(dir, tracked, ["src/lib/a.ts"]);
  assert.deepEqual([...selected].sort(), ["test/declares.test.ts", "test/importer.test.ts", "test/reads.test.ts"],
    "exact-file readers join; a reader of another file and a directory walk do not");
});

test("W1-T16376 criterion 2: changed suites run first, then text readers, then importers by measured cost", t => {
  const { dir, tracked } = tree(t, "fix-preflight-rank", {
    "src/lib/a.ts": "export const a = 1;",
    "test/a-costly.test.ts": 'import "#src/lib/a.js";',
    "test/b-cheap.test.ts": 'import "#src/lib/a.js";',
    "test/c-unmeasured.test.ts": 'import "#src/lib/a.js";',
    "test/y-importing-reader.test.ts": `import "#src/lib/a.js";\n${readsA}`,
    "test/z-reader.test.ts": readsA,
    "test/zz-changed.test.ts": 'import "#src/lib/a.js";',
    "scripts/test-tier-manifest.json": JSON.stringify({ files: {
      "test/a-costly.test.ts": 90_000, "test/b-cheap.test.ts": 400, "test/y-importing-reader.test.ts": 999_999,
      "test/z-reader.test.ts": 999_999 } }),
  });
  assert.deepEqual(fixAffectedSuites(dir, tracked, ["src/lib/a.ts", "test/zz-changed.test.ts"]), [
    "test/zz-changed.test.ts", "test/y-importing-reader.test.ts", "test/z-reader.test.ts", "test/b-cheap.test.ts", "test/a-costly.test.ts",
    "test/c-unmeasured.test.ts",
  ], "a suite that imports and reads a changed file ranks as a reader, ahead of every plain importer");
  writeFileSync(join(dir, "scripts/test-tier-manifest.json"), "{ not json");
  assert.deepEqual(fixAffectedSuites(dir, tracked, ["src/lib/a.ts"]), [
    "test/y-importing-reader.test.ts", "test/z-reader.test.ts", "test/a-costly.test.ts", "test/b-cheap.test.ts", "test/c-unmeasured.test.ts",
    "test/zz-changed.test.ts",
  ], "an unreadable manifest keeps path order among importers and drops no suite");
});

test("W1-T16376 criterion 3: a budget that ends after selection records how far the preflight got", () => {
  const reason = "affected-suite budget exhausted (14400000ms)";
  const suites = ["test/reader.test.ts", "test/one.test.ts", "test/two.test.ts"];
  assert.deepEqual(budgetEndedFixPreflight(reason, suites, 1),
    { outcome: "partial", reason, suites_selected: 3, suites_ran: 1, first_left_to_ci: "test/one.test.ts" });
  assert.deepEqual(budgetEndedFixPreflight(reason, [], 0), { outcome: "skipped", reason }, "nothing selected stays skipped");
});

test("W1-T16376 criterion 3: a round whose budget ends inside a slow suite logs partial and still pushes", async t => {
  const run = await runRound(t, [fx => fx.write(source, `
import { setTimeout as sleep } from "node:timers/promises";
await sleep(120_000);
export const stamp: string = "stored";
export const revision = 1;
`)], { budgetMs: 8_000 });
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.suites_selected, preflight?.suites_ran, preflight?.first_left_to_ci],
    ["partial", 1, 0, sibling], JSON.stringify(preflight));
});

test("W1-T16376 criterion 4: a confirmed regression refuses as before, and a typecheck-red candidate before any suite", async t => {
  const red = await runRound(t, [fx => fx.writeSource("lost", 1)]);
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]);
  assert.deepEqual(red.pushes, []);
  const typecheckRed = await runRound(t, [fx => {
    fx.writeSource("lost", 1);
    fx.write("test/fix-lane/fix-types.test.ts", "export const reviewed: string = 42;\n");
  }]);
  assert.equal(typecheckRed.rows.find(row => row.step === "fix.commit_refused")?.reason, "typecheck-red");
  assert.deepEqual(typecheckRed.rows.filter(row => row.step === "fix.preflight_started"), []);
  assert.deepEqual(typecheckRed.pushes, []);
});
