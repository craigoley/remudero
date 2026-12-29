// @not-a-rule-suite: tests sweep execution, with no CI census, ratchet roster or baseline reads.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { DEFAULT_SWEEP_POLICY, readBaselineRatchetWorktreeState, type BuildSweepEffectsDeps, type OpenPrView } from "#src/lib/sweep.js";
import { buildSweepEffects, createFixRungWorktree } from "#test/helpers/run-task-test.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const BRANCH = "run-W1-T19353-1798529589214";
const BASELINE = "scripts/comment-load-baseline.json";

function executor(t: TestContext, parked: boolean) {
  const root = ownedFixtureDir(t, "ratchet-recovery").dir;
  const { origin, clone } = originWithClone(join(root, "repo"), {
    scope: t,
    seed: { [BASELINE]: "{}\n" },
  });
  clone.git("config", "user.name", "probe");
  clone.git("config", "user.email", "probe@example.invalid");
  clone.git("branch", BRANCH);
  clone.git("push", "--quiet", "origin", BRANCH);
  const originSha = clone.git("rev-parse", `origin/${BRANCH}`);
  let localSha = originSha;
  if (parked) {
    clone.git("checkout", "--quiet", BRANCH);
    writeFileSync(join(clone.dir, "local-only.txt"), "unpublished work\n");
    clone.git("add", "local-only.txt");
    clone.git("commit", "--no-verify", "--quiet", "-m", "chore: local work");
    localSha = clone.git("rev-parse", "HEAD");
    clone.git("checkout", "--quiet", "main");
  }
  const recoveryRef = `refs/rmd-recovery/fix/${BRANCH}/${localSha}`;
  const logs: Array<{ step: string; extra: Record<string, unknown> | undefined }> = [];
  const generators: string[] = [];
  let generatedSha = "";
  const task = { id: "W1-T19353", title: "ratchet recovery", risk: "high", acceptance: [], files: [], status: "queued" };
  const pr = {
    prNumber: 19353,
    prUrl: "https://github.com/craigoley/remudero/pull/19353",
    taskId: task.id,
    headSha: originSha,
    headRefName: BRANCH,
  } as OpenPrView;
  mkdirSync(join(root, "state", "inflight"), { recursive: true });
  const deps: BuildSweepEffectsDeps = {
    owner: "craigoley", repo: "remudero", repoRoot: clone.dir, localRepoName: "remudero",
    config: { root, claudeBin: "/bin/true" } as Config,
    ledgerPath: join(root, "state", "ledger.ndjson"), runId: "SWEEP-W1-T19353",
    plan: { tasks: [task], byId: new Map([[task.id, task]]) } as unknown as Plan,
    log: (step, extra) => { logs.push({ step, extra }); },
    policy: DEFAULT_SWEEP_POLICY,
    nowMsImpl: () => 1_798_529_589_214,
    reviewRunner: async () => 0,
    issuesImpl: { create: () => "https://github.com/craigoley/remudero/issues/19353" },
    ghJsonImpl: () => ({ headRefName: BRANCH, headRefOid: originSha, body: "Remudero-Task: W1-T19353\n" }),
    registeredWorktreeOwnerImpl: () => undefined,
    fixBranchClaimKeyImpl: () => "W1-T19353-ratchet-claim",
    createFixRungWorktreeImpl: createFixRungWorktree,
    readBaselineRatchetWorktreeStateImpl: readBaselineRatchetWorktreeState,
    readPackageScriptsImpl: () => ({ "comment-load-ratchet": "generator", "comment-load-signal": "signal" }),
    runNpmScriptImpl: (script: string, worktree: string) => {
      generators.push(script);
      assert.equal(clone.git("-C", worktree, "rev-parse", "HEAD"), originSha);
      if (parked) {
        assert.deepEqual(logs, [{ step: "sweep.fix.checkout_recovered", extra: {
          site: "rung.ratchet_repair", pr_number: pr.prNumber, task_id: task.id,
          branch: BRANCH, local_sha: localSha, origin_sha: originSha, recovery_ref: recoveryRef,
        } }]);
        assert.equal(clone.git("rev-parse", recoveryRef), localSha);
      } else {
        assert.deepEqual(logs, []);
      }
      if (script === "comment-load-ratchet") writeFileSync(join(worktree, BASELINE), '{"repaired":true}\n');
      return { status: 0 };
    },
    commitGeneratorOutputImpl: ({ cwd, paths, message }: { cwd: string; paths: string[]; message: string }) => {
      clone.git("-C", cwd, "add", "--", ...paths);
      clone.git("-C", cwd, "commit", "--no-verify", "--quiet", "-m", message);
      generatedSha = clone.git("-C", cwd, "rev-parse", "HEAD");
      return { changed: true, sha: generatedSha };
    },
    gitPushRunBranchImpl: (worktree, opts = {}) => {
      assert.equal(clone.git("-C", worktree, "rev-parse", "HEAD"), opts.expectedHeadSha);
      clone.git("-C", worktree, "push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
    },
    worktreeRemoveImpl: (_repo: string, worktree: string) => { clone.git("worktree", "remove", worktree); },
  };
  return {
    effects: buildSweepEffects(deps), pr, logs, generators, clone, originSha, localSha, recoveryRef,
    assertPublished() {
      const pushed = origin.git("rev-parse", `refs/heads/${BRANCH}`);
      assert.equal(pushed, generatedSha);
      assert.equal(origin.git("rev-list", "--count", `${originSha}..${pushed}`), "1");
      assert.equal(origin.git("rev-parse", `${pushed}^`), originSha);
      assert.equal(origin.git("diff", "--name-only", originSha, pushed), BASELINE);
      assert.equal(logs.at(-1)?.step, "sweep.ratchet_repair_executor_applied");
    },
  };
}

test("W1-T19353 criterion 1: a parked local-only tip is ledgered by the ratchet repair before its generator runs", async (t) => {
  const fixture = executor(t, true);
  assert.equal(await fixture.effects.repairRecordableRatchet!(fixture.pr, ["comment-load-ratchet"]), true);
  assert.deepEqual(fixture.generators, ["comment-load-ratchet", "comment-load-signal"]);
  assert.equal(fixture.logs.length, 2);
  fixture.assertPublished();
});

test("W1-T19353 criterion 2: a fix worktree opened over an unpushed commit starts at origin's head and keeps that commit under its recovery ref", async (t) => {
  const fixture = executor(t, true);
  assert.equal(await fixture.effects.repairRecordableRatchet!(fixture.pr, ["comment-load-ratchet"]), true);
  assert.equal(fixture.clone.git("rev-parse", fixture.recoveryRef), fixture.localSha);
  assert.notEqual(fixture.localSha, fixture.originSha);
  fixture.assertPublished();
});

test("W1-T19353 criterion 3: a repair with no parked tip writes no recovery row and still ends with the applied row", async (t) => {
  const fixture = executor(t, false);
  assert.equal(await fixture.effects.repairRecordableRatchet!(fixture.pr, ["comment-load-ratchet"]), true);
  assert.deepEqual(fixture.logs.map(({ step }) => step), ["sweep.ratchet_repair_executor_applied"]);
  fixture.assertPublished();
  fixture.logs.length = 0;
  assert.equal(await fixture.effects.repairRecordableRatchet!(fixture.pr, []), false);
  assert.deepEqual(fixture.logs, [{ step: "sweep.ratchet_repair_executor_declined", extra: {
    pr_number: fixture.pr.prNumber, head_sha: fixture.originSha, reason: "unratified_script_set",
  } }]);
});
