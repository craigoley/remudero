// W1-T16624: on 2026-12-11 one fix round spent 04:49-08:54Z in its commit preflight (PR #22013, 660 of 1,411 suites),
// while CI answers for every suite in well under an hour. The preflight now ends when CI would have answered.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { ciSuiteAnswerMs } from "#src/cli/commands/fix.js";
import { passingTitle, runRound, sibling, source } from "#test/helpers/fix-preflight-round.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const workflow = ".github/workflows/ci.yml";
const manifest = "scripts/test-tier-manifest.json";
const ciYml = (shards: number) => `jobs:\n  coverage-shard:\n    name: coverage-shard (\${{ matrix.shard }}/${shards})\n`;
const costs = (...ms: number[]) => JSON.stringify({ files: Object.fromEntries(ms.map((cost, i) => [`test/s${i}.test.ts`, cost])) });

function tree(t: TestContext, name: string, files: Record<string, string>): string {
  const { dir } = ownedFixtureDir(t, name);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  return dir;
}

test("W1-T16624 criterion 1: a production round's preflight ends at CI's own answer time, and the round still pushes", async t => {
  const run = await runRound(t, [fx => fx.write(source, `
import { setTimeout as sleep } from "node:timers/promises";
await sleep(60_000);
export const stamp: string = "stored";
export const revision = 1;
`)], { seed: { [workflow]: ciYml(16), [manifest]: costs(100_000, 28_000) } });
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.reason, preflight?.first_left_to_ci],
    ["partial", "affected-suite budget exhausted (8000ms, CI's own answer time)", sibling], JSON.stringify(preflight));
  assert.deepEqual(run.pushes, [run.remoteHead()]);
});

test("W1-T16624 criterion 2: CI's answer time is the measured cost of every suite over ci.yml's coverage shards", t => {
  assert.equal(ciSuiteAnswerMs(tree(t, "ci-answer", { [workflow]: ciYml(4), [manifest]: costs(1000, 2001) })), 751);
  assert.equal(ciSuiteAnswerMs(tree(t, "ci-answer-no-manifest", { [workflow]: ciYml(4) })), undefined);
  assert.equal(ciSuiteAnswerMs(tree(t, "ci-answer-no-workflow", { [manifest]: costs(1000) })), undefined);
  assert.equal(ciSuiteAnswerMs(tree(t, "ci-answer-no-shards", { [workflow]: "jobs: {}\n", [manifest]: costs(1000) })), undefined);
  // The live tree must stay measurable: a renamed shard job would otherwise bring the four-hour bound back in silence.
  const live = ciSuiteAnswerMs(REPO_ROOT);
  assert.ok(live !== undefined && live > 0, `ci.yml or the manifest no longer gives an answer time: ${live}`);
});

test("W1-T16624 criterion 3: a regression confirmed inside the bound still refuses the round", async t => {
  const red = await runRound(t, [fx => fx.writeSource("lost", 1)], { seed: { [workflow]: ciYml(1), [manifest]: costs(600_000) } });
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]);
  assert.deepEqual(red.pushes, []);
});
