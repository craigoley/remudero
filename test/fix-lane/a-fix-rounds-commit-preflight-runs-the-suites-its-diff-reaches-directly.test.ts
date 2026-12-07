import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixAffectedSuites } from "#src/cli/commands/fix.js";
import { passingTitle, runRound, sibling, source, typedTest } from "#test/helpers/fix-preflight-round.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T16291 criterion 1: select direct importers, suites reached through helpers and changed suites", t => {
  const { dir } = ownedFixtureDir(t, "fix-preflight-imports");
  const files = {
    "package.json": JSON.stringify({ imports: { "#src/*": "./src/*", "#scripts/*": "./scripts/*", "#test/*": "./test/*" } }),
    "src/lib/a.ts": "export const a = 1;",
    "src/lib/b.ts": 'import "#src/lib/a.js";',
    "scripts/uses-a.ts": 'import "#src/lib/a.js";',
    "test/helpers/h.ts": 'import "#src/lib/a.js";',
    "test/direct.test.ts": 'import "#src/lib/a.js";',
    "test/via-helper.test.ts": 'import "#test/helpers/h.js";',
    "test/transitive.test.ts": 'import "#src/lib/b.js";',
    "test/via-script.test.ts": 'import "#scripts/uses-a.js";',
    "test/changed.test.ts": "",
    "test/unrelated.test.ts": "",
  };
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  const tracked = Object.keys(files).join("\0");
  assert.deepEqual(fixAffectedSuites(dir, tracked, ["src/lib/a.ts"]),
    ["test/direct.test.ts", "test/via-helper.test.ts"]);
  assert.deepEqual(fixAffectedSuites(dir, tracked, ["src/lib/a.ts", "test/changed.test.ts"]),
    ["test/changed.test.ts", "test/direct.test.ts", "test/via-helper.test.ts"]);

  writeFileSync(join(dir, "test/helpers/outer.ts"), 'import "#test/helpers/h.js";');
  writeFileSync(join(dir, "test/via-two-helpers.test.ts"), 'import "#test/helpers/outer.js";');
  assert.deepEqual(fixAffectedSuites(dir, `${tracked}\0test/helpers/outer.ts\0test/via-two-helpers.test.ts`, ["src/lib/a.ts"]),
    ["test/direct.test.ts", "test/via-helper.test.ts", "test/via-two-helpers.test.ts"]);
});

test("W1-T16291 criterion 2: a first head failure clears on the rerun and is recorded as unconfirmed", async t => {
  for (const redAtStart of [false, true]) {
    const run = await runRound(t, [fx => fx.write(source, `
import { existsSync, writeFileSync } from "node:fs";
const marker = new URL("./first-run", import.meta.url);
export const stamp: string = existsSync(marker) ? "stored" : "lost";
export const revision = 1;
writeFileSync(marker, "");
`)], { redAtStart });
    assert.deepEqual(run.pushes, [run.repo.git("rev-parse", "HEAD")], JSON.stringify(run.preflightRows));
    assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
    assert.deepEqual(run.preflightRows, [{ outcome: "passed", suites: 1, unconfirmed: [sibling],
      start_head_sha: run.start, head_sha: run.pushes[0] }]);
  }
});

test("W1-T16291 criterion 3: one preflight start row identifies the round, suite count and compared commits", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)]);
  const done = run.rows.find(row => row.step === "fix.done");
  assert.equal(typeof done?.round_id, "string");
  const started = run.rows.filter(row => row.step === "fix.preflight_started");
  assert.deepEqual(started.map(row => [row.round_id, row.suite_count, row.head_sha, row.start_head_sha]),
    [[done?.round_id, 1, run.remoteHead(), run.start]]);
  assert.ok(run.rows.indexOf(started[0]) < run.rows.findIndex(row => row.step === "fixture.push"));
  assert.ok(done && run.rows.indexOf(started[0]) < run.rows.indexOf(done));
});

test("W1-T16291 criterion 4: confirmed regressions keep the refusal detail and typecheck runs before suites", async t => {
  const red = await runRound(t, [fx => fx.writeSource("lost", 1)]);
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]);
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  const typecheckRed = await runRound(t, [fx => {
    fx.writeSource("lost", 1);
    fx.write(typedTest, "export const reviewed: string = 42;\n");
  }]);
  const typecheckRefusal = typecheckRed.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(typecheckRefusal?.reason, "typecheck-red");
  assert.match(String(typecheckRefusal.detail), /fix-types\.test\.ts.*TS2322/);
  assert.deepEqual(typecheckRed.rows.filter(row => row.step === "fix.preflight_started"), []);
  assert.deepEqual(typecheckRed.pushes, []);
  assert.equal(red.rows.filter(row => row.step === "fix.preflight_started").length, 1);
});
