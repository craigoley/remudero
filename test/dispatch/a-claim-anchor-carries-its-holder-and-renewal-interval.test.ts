import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { runDaemon } from "#src/lib/daemon.js";
import { dispatchClaimRef, gitClaimRunnerAsync, gitDispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { ENVIRONMENTAL_BLOCK_COOLDOWN_MS } from "#src/lib/status.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { cleanIsolationExec, holdingContainmentExec, OFFLINE_GITHUB, planFor, readLedger, runTask, TASK_ID } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MINUTE = 60_000;
const PID = 4242;
const HOST = "claim-holder.example";
const iso = (ms: number) => new Date(ms).toISOString();

async function dispatchAgainstClaim(t: TestContext, renewalMinutes: readonly number[] | undefined, boundMs: number) {
  const nowMs = Date.now();
  const mintedAtMs = nowMs - 60 * MINUTE;
  const minted = iso(mintedAtMs);
  const renewals = (renewalMinutes ?? []).map((minutes) => iso(mintedAtMs + minutes * MINUTE));
  const root = ownedFixtureDir(t, "claim-cadence").dir;
  const planPath = join(root, "tasks.yaml");
  const yaml = planFor("grep: cadence proof in README.md");
  writeFileSync(planPath, yaml);
  mkdirSync(join(root, "repos"));
  const { origin, clone } = originWithClone(join(root, "repos", "remudero"), {
    scope: t, seed: { "README.md": "seed\n", "plan/tasks.yaml": yaml },
  });
  clone.git("config", "user.name", "Dispatch test");
  clone.git("config", "user.email", "dispatch-test@example.invalid");
  const claimant = gitRepo({ scope: t });
  claimant.addRemote("origin", origin.dir);
  const tree = claimant.git("hash-object", "-t", "tree", "/dev/null");
  const message = renewalMinutes === undefined ? "unreadable claim identity" : `rmd-dispatch claim ${PID}@${HOST} ${minted}`;
  let holder = claimant.git("commit-tree", tree, "-m", message);
  claimant.git("push", "--quiet", "origin", `${holder}:${dispatchClaimRef(TASK_ID)}`);

  const git = gitClaimRunnerAsync(claimant.dir);
  const reserver = gitDispatchClaimReserverAsync({ run: (args) => args[0] === "commit-tree"
    ? Promise.resolve({ status: 0, stdout: claimant.git(...args), stderr: "" })
    : git(args) });
  for (const timestamp of renewals) {
    const clock = t.mock.method(systemClock, "iso", () => timestamp);
    try {
      const renewal = await withLiveWritesAllowed(() => reserver.renew!(TASK_ID, holder));
      assert.equal(renewal.outcome, "renewed");
      holder = renewal.sha;
    } finally {
      clock.mock.restore();
    }
  }

  let tick = 0;
  let claimedAgain = false;
  let ledger: ReturnType<typeof readLedger> = [];
  const dispatchTicks: number[] = [];
  const deferrals: Record<string, unknown>[] = [];
  const offsets = [0, boundMs - 1, boundMs];
  await runDaemon(loadPlanFromYaml(yaml, planPath), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(nowMs + (offsets[tick - 1] ?? 0)),
    sleep: async () => {},
    checkStop: () => tick > offsets.length ? "test tick cap" : undefined,
    refreshMerged: () => () => claimedAgain,
    log: (step, fields) => {
      if (step === "daemon.tick") tick++;
      if (step === "dispatch.claim_held_deferred" && fields) deferrals.push(fields);
    },
    readLedgerLines: () => ledger.map((row) => JSON.stringify(row.step === "dispatch.claim" ? {
      ...row, reason: "Another worker holds the claim (held by 0000000000000000000000000000000000000000).",
    } : row)),
    runOne: async (id) => {
      dispatchTicks.push(tick);
      if (dispatchTicks.length > 1) {
        claimedAgain = true;
        return { taskId: id, runId: "retried-run", merged: true, verdict: "merged", costUsd: 0 };
      }
      const result = await withLiveWritesAllowed(() => runTask(id, {
        config: { root, installRoot: REPO_ROOT, claudeBin: "/bin/true" },
        owner: "acme", planPath, skipGitSync: true, github: OFFLINE_GITHUB,
        containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec,
        spawn: async () => assert.fail("a claim refusal must precede any worker spawn"),
      }));
      assert.equal(result.verdict, "blocked_inflight");
      ledger = readLedger(root);
      return result;
    },
  }, { max: 10, laneCount: 1 });

  const refusal = ledger.find((row) => row.step === "dispatch.claim" && row.outcome === "taken");
  assert.ok(refusal);
  assert.equal(deferrals.length, 1);
  return { refusal, deferral: deferrals[0]!, dispatchTicks, holder, minted, renewals, nowMs };
}

test("W1-T13357 criterion 1: a refusal carries the holder's identity and the daemon waits three median renewal intervals", async (t) => {
  // Gaps of 4, 8 and 20 minutes distinguish the median from the latest gap, the mean and time since mint.
  for (const [minutes, intervalMs] of [[[10, 14], 4 * MINUTE], [[10, 14, 22, 42], 8 * MINUTE]] as const) {
    await t.test(`${minutes.length} renewals`, async (t) => {
      const boundMs = 3 * intervalMs;
      const { refusal, deferral, dispatchTicks, holder, minted, renewals, nowMs } = await dispatchAgainstClaim(t, minutes, boundMs);
      assert.deepEqual(dispatchTicks, [1, 3]);
      assert.equal(refusal.holder, holder);
      assert.equal(refusal.holder_pid, PID);
      assert.equal(refusal.holder_host, HOST);
      assert.equal(refusal.holder_minted_at, minted);
      assert.equal(refusal.holder_renewed_at, renewals.at(-1));
      assert.deepEqual(refusal.holder_renewals, renewals);
      assert.equal(deferral.holder, holder, "the conflicting SHA in reason does not identify the holder");
      assert.equal(deferral.holder_identity, `${PID}@${HOST}`);
      assert.equal(deferral.bound_basis, "claim_renewal_cadence");
      assert.equal(deferral.renewal_interval_ms, intervalMs);
      assert.equal(deferral.bound_ms, boundMs);
      assert.equal(deferral.deferred_until, iso(nowMs + boundMs));
    });
  }
});

test("W1-T13357 criterion 2: zero or one renewal and an unreadable anchor use the environmental cooldown", async (t) => {
  for (const [name, history] of [["mint only", []], ["one renewal", [10]], ["unreadable anchor", undefined]] as const) {
    await t.test(name, async (t) => {
      const cooldown = ENVIRONMENTAL_BLOCK_COOLDOWN_MS;
      const { refusal, deferral, dispatchTicks, holder, minted, renewals, nowMs } = await dispatchAgainstClaim(t, history, cooldown);
      assert.deepEqual(dispatchTicks, [1, 3]);
      assert.equal(refusal.holder, holder);
      assert.equal(refusal.holder_minted_at, history === undefined ? undefined : minted);
      assert.deepEqual(refusal.holder_renewals, history === undefined ? undefined : renewals);
      assert.equal(refusal.holder_renewed_at, renewals.at(-1));
      assert.equal(deferral.holder, holder);
      assert.equal(deferral.bound_basis, "environmental_cooldown");
      assert.equal(deferral.bound_ms, cooldown);
      assert.equal(deferral.deferred_until, iso(nowMs + cooldown));
    });
  }
});
