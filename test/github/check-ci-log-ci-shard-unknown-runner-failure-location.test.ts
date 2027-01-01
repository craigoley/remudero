import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runPushGate, worktreePushExecAsync } from "#src/lib/git-push.js";
import { runSweep, type FixDispatchEvidence } from "#test/helpers/sweep-test.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const registry = "src/run-task.ts";
const inventory = "test/help-renders-a-summary-not-a-paragraph.test.ts";
const reviewed = (added = "") => `const BASELINE_COMMAND_NAMES = ["receipt", \`preflight\`${added}].sort();\n`;

function pushGateFixture(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "push-inventory");
  const hooks = join(dir, "hooks");
  mkdirSync(hooks);
  const hook = join(hooks, "pre-push");
  writeFileSync(hook, "#!/bin/sh\nexit 0\n");
  chmodSync(hook, 0o755);
  const oldHooks = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.RMD_HARNESS_HOOKS_DIR = hooks;
  t.after(() => {
    if (oldHooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR;
    else process.env.RMD_HARNESS_HOOKS_DIR = oldHooks;
  });

  // Reduced #26053 replay: keep the registry and reviewed literal shapes, including the
  // template entry, and replay the added rebuild-credit verb without its inventory entry.
  const commands = (added: string) =>
    `const COMMANDS: readonly CommandSpec[] = [ { name: "receipt" }, { name: "preflight" }, ${added}\n] as const;\n`;
  const { clone } = originWithClone(join(dir, "work"), { scope: t, seed: {
    [registry]: commands(""),
    [inventory]: reviewed(),
  } });
  clone.git("switch", "-c", "run-W1-T18624-1798797069741");
  writeFileSync(join(clone.dir, registry), commands('{ name: "rebuild-credit" },'));
  clone.git("add", registry);
  clone.git("commit", "-m", "feat(plan): credit originals from merged rebuild prs");
  clone.git("config", "core.hooksPath", hooks);
  const verdicts = { dir: join(dir, "verdicts"), log: () => {}, recipe: () => "commit:fixture" };
  return { clone, verdicts };
}

test("W1-T20585: check:ci-log:ci-shard:unknown-runner-failure-location is prevented, not retried", async t => {
  const { clone, verdicts } = pushGateFixture(t);
  let released = 0;
  const outcome = await runPushGate(clone.dir, { verdicts, onScanned: () => { released++; } });
  assert.equal(outcome.kind, "refused", JSON.stringify(outcome));
  assert.match(outcome.detail, /add rebuild-credit to BASELINE_COMMAND_NAMES/);
  assert.equal(released, 0, "the red candidate never reaches the hosted publication callback");
  const push = worktreePushExecAsync(clone.dir, {
    verdicts,
    push: async () => assert.fail("the refusing gate must stop the push transport"),
  });
  await assert.rejects(async () => push("git", ["-C", clone.dir, "push", "origin", "HEAD"], { stdio: "ignore" }),
    /add rebuild-credit to BASELINE_COMMAND_NAMES/);
});

test("W1-T20585: a failure the remedy does not heal still gets its fix round", async t => {
  const { clone, verdicts } = pushGateFixture(t);
  assert.equal((await runPushGate(clone.dir, { verdicts })).kind, "refused");
  writeFileSync(join(clone.dir, inventory), reviewed(', "rebuild-credit"'));
  clone.git("add", inventory);
  clone.git("commit", "-m", "test(cli): include rebuild-credit in reviewed command inventory");
  let released = 0;
  assert.equal((await runPushGate(clone.dir, { verdicts, onScanned: () => { released++; } })).kind, "pass");
  assert.equal(released, 1);

  const ledger = writeLedger([], { scope: t });
  const failures = [{
    name: "ci-shard (6/8)",
    logTail: [
      "not ok 1 - each gate read that throws before the next strike names its error, and the strike is still spent",
      "  ---",
      "  location: '/home/runner/work/remudero/remudero/test/a-fix-round-that-ends-after-ci-not-green-names-its-outcome.test.ts:159:1'",
      "  failureType: 'testCodeFailure'",
      "  ...",
    ].join("\n"),
  }];
  const rounds: FixDispatchEvidence[] = [];
  await runSweep([{
    prNumber: 26033,
    prUrl: "https://github.com/craigoley/remudero/pull/26033",
    headSha: clone.git("rev-parse", "HEAD"),
    headRefName: clone.git("branch", "--show-current"),
    reviewState: "none",
    checksState: "red",
    ciFailures: failures,
    redRequiredChecks: failures.map(({ name }) => name),
    priorStrikes: 0,
    lastActivityAt: new Date().toISOString(),
    unmetCriteria: [],
    autoMergeArmed: false,
  }], {
    ledgerPath: ledger.path,
    runId: "inventory-failure",
    arm: () => assert.fail("red CI cannot arm"),
    close: () => assert.fail("red CI cannot close"),
    escalate: () => assert.fail("the first fix round must dispatch"),
    dispatchFix: (_pr, evidence) => { rounds.push(evidence); },
  });
  assert.deepEqual(rounds.map(round => round.ciFailures), [failures]);
});
