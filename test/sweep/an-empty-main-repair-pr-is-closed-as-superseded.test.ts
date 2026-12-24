import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { buildSweepEffects, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const REPAIR_BASE = "a".repeat(12);
const MAIN = "b".repeat(40);
const HEAD = "c".repeat(40);
const PRESERVED_REF = "refs/rmd-preserved/pr-42";
const NOW = Date.parse("2026-12-18T12:00:00Z");

function fixture(changedFiles: number | undefined, checkout?: { dir: string; repairBase: string; main: string; head: string }) {
  const pr: OpenPrView = {
    prNumber: 42, prUrl: "https://github.com/o/r/pull/42",
    headRefName: `run-main-repair-${checkout?.repairBase ?? REPAIR_BASE}-1797595200000`, headSha: checkout?.head ?? HEAD,
    changedFiles: ["src/lib/sweep.ts"],
    checksState: "pending", reviewState: "none", autoMergeArmed: false,
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW).toISOString(),
  };
  const ledger: Record<string, unknown>[] = [];
  const events: Array<readonly string[]> = [];
  const ledgerPath = "/dev/null/main-repair-supersession.ndjson";
  const live = { state: "open", changed_files: changedFiles, base: { ref: "main", sha: checkout?.main ?? MAIN },
    head: { ref: pr.headRefName, sha: pr.headSha } };
  let reads = 0;
  let preserveError: Error | undefined;
  let afterPreserve: (() => void) | undefined;
  const effects = buildSweepEffects({
    owner: "o", repo: "r", repoRoot: checkout?.dir, config: { root: "/dev/null" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan, ledgerPath, runId: "main-repair-test", log: () => {},
    readJsonImpl: async (args, options) => {
      assert.deepEqual(args, ["api", "repos/o/r/pulls/42"]);
      assert.deepEqual(options, { fresh: true, alone: true });
      reads++;
      return structuredClone(live);
    },
    mainRepairGitImpl: checkout ? undefined : async (_cwd, args) => {
      events.push(args);
      if (args[0] === "update-ref") {
        if (preserveError) throw preserveError;
        afterPreserve?.();
      }
      return "";
    },
    ghRunImpl: (_file, args) => { events.push(args); },
  });
  const deps: SweepDeps = {
    ledgerPath, runId: "main-repair-test", now: () => NOW,
    arm: () => { throw new Error("unexpected arm"); },
    dispatchFix: () => { throw new Error("unexpected fix"); },
    escalate: () => { throw new Error("unexpected escalation"); },
    close: effects.close, closeSupersededMainRepair: effects.closeSupersededMainRepair,
    readLedger: () => ledger, appendLine: (_path, row) => { ledger.push(row); },
  };
  return { pr, deps, ledger, events, live, reads: () => reads,
    failPreservation: () => { preserveError = new Error("ref write failed"); },
    onPreserve: (callback: () => void) => { afterPreserve = callback; } };
}

test("W1-T14607: an empty main repair pr is closed as superseded by main", async (t) => {
  const origin = gitRepo({ scope: t });
  const checkout = gitRepo({ scope: t, cloneFrom: origin.dir });
  const repairBase = origin.git("rev-parse", "--short=12", "main");
  origin.git("checkout", "-qb", `run-main-repair-${repairBase}-1797595200000`);
  const patch = join(origin.dir, "repair.txt");
  writeFileSync(patch, "repaired\n");
  origin.git("add", "repair.txt");
  origin.git("commit", "-qm", "repair on PR branch");
  assert.equal(origin.git("diff", "--name-only", "main...HEAD"), "repair.txt");
  origin.git("checkout", "-q", "main");
  writeFileSync(patch, "repaired\n");
  origin.git("add", "repair.txt");
  origin.git("commit", "-qm", "repair lands on main");
  const main = origin.git("rev-parse", "HEAD");
  origin.git("checkout", "-q", "-");
  origin.git("merge", "--no-edit", "main");
  const head = origin.git("rev-parse", "HEAD");
  origin.git("update-ref", "refs/pull/42/head", head);
  const diff = origin.git("diff", "--name-only", "main...HEAD");
  assert.equal(diff, "");

  const { pr, deps, ledger, events } = fixture(diff ? 1 : 0, { dir: checkout.dir, repairBase, main, head });
  const close = deps.close;
  deps.close = (pr, reason) => {
    assert.equal(checkout.git("rev-parse", "--verify", PRESERVED_REF), head);
    return close(pr, reason);
  };
  const summary = await runSweep([pr], deps);

  const reason = `superseded by main — no changed files remain after ${repairBase}..${main}`;
  assert.deepEqual(events, [["pr", "close", pr.prUrl, "--comment", `Closed by rmd sweep: ${reason}`]]);
  assert.equal(summary.actions[0]?.disposition, "stale");
  const record = ledger.find((row) => row.step === "sweep.repair_superseded");
  assert.equal(record?.head_sha, head);
  assert.equal(record?.preserved_ref, PRESERVED_REF);
  assert.equal(record?.main_sha, main);
  assert.equal(record?.reason, reason);
});

test("W1-T14607: a main repair pr with a changed file stays open", async () => {
  const { pr, deps, ledger, events, reads } = fixture(1);
  const summary = await runSweep([pr], deps);

  assert.equal(summary.actions[0]?.disposition, "wait");
  assert.equal(reads(), 1, "the sweep checked the live diff before keeping the ordinary wait");
  assert.deepEqual(events, []);
  assert.equal(ledger.some((row) => row.step === "sweep.repair_superseded"), false);
});

test("an absent changed-file count and an ordinary head leave the PR in its usual lane", async () => {
  const unread = fixture(undefined);
  const ordinary = fixture(0);
  ordinary.pr.headRefName = "run-unfiled-1797595200000";
  ordinary.live.head.ref = ordinary.pr.headRefName;
  for (const { pr, deps, events } of [unread, ordinary]) {
    const summary = await runSweep([pr], deps);
    assert.equal(summary.actions[0]?.disposition, "wait");
    assert.deepEqual(events, []);
  }
  assert.equal(ordinary.reads(), 0);
});

test("failed preservation and a diff that changes during preservation both prevent closing", async () => {
  const failed = fixture(0);
  failed.failPreservation();
  const moved = fixture(0);
  moved.onPreserve(() => { moved.live.changed_files = 1; });
  for (const { pr, deps, ledger, events } of [failed, moved]) {
    const summary = await runSweep([pr], deps);
    assert.equal(summary.actions[0]?.disposition, "wait");
    assert.deepEqual(events.map(([verb]) => verb), ["fetch", "update-ref"]);
    assert.equal(ledger.some((row) => row.step === "sweep.repair_superseded"), false);
  }
});
