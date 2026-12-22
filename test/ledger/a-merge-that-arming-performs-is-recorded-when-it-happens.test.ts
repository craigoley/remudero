/**
 * W1-T17885 — `gh pr merge --auto` merges a pull request that is already mergeable at once and exits 0, as it does
 * for an arm. On the core ledger, 2026-12-22 09:01Z to 12:04Z, 24 of 24 merges were recorded late (median 31 min), and
 * passes on an old open-PR list kept acting on the merged pull requests meanwhile.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { attemptArm, attemptArmAsync, logArmAttribution, realArmDepsAsync, type ArmDeps } from "#src/lib/arm-auto-merge.js";
import type { LightPassScope } from "#src/lib/daemon.js";
import { PR_TERMINAL_STEP } from "#src/lib/ledger-carry.js";
import { ghJsonAsync } from "#src/lib/github-transport.js";
import { withoutMergedPrs } from "#src/lib/light-pass-open-pr-list.js";
import type { Plan } from "#src/lib/plan.js";
import { reviewInputDigest } from "#src/lib/review.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";

const PR = "https://github.com/craigoley/remudero/pull/17885";
const HEAD = "reviewed-head";

function scene(isMerged: ArmDeps<true>["isMerged"]) {
  const calls: string[] = [];
  const said: string[] = [];
  const deps = {
    armAuto: () => { calls.push("arm"); },
    mergeDirect: () => { assert.fail("the arm succeeded, so nothing merges directly"); },
    say: (line: string) => { said.push(line); },
    isMerged: (url: string) => { calls.push("read"); return isMerged!(url); },
  };
  return { deps, calls, said };
}

/** The rows the arm's own attribution site writes for `outcome`. */
function rowsFor(result: Awaited<ReturnType<typeof attemptArmAsync>>): Array<Record<string, unknown>> {
  const rows: Array<Record<string, unknown>> = [];
  logArmAttribution((step, extra) => rows.push({ step, ...extra }), result.outcome, PR, "W1-T17885", "sweep");
  return rows;
}

test("W1-T17885 criterion 1: an arm that merged the pull request at once is recorded as its merge", async () => {
  const sync = scene(() => true);
  const later = scene(async () => true);
  const results = [attemptArm(PR, sync.deps as Parameters<typeof attemptArm>[1], HEAD), await attemptArmAsync(PR, later.deps, HEAD)];
  for (const [i, result] of results.entries()) {
    assert.equal(result.outcome, "direct-merged");
    assert.deepEqual([sync, later][i]!.calls, ["arm", "read"], "one read, after the arm");
    const terminal = rowsFor(result).filter((row) => row.step === PR_TERMINAL_STEP);
    assert.deepEqual(terminal.map((row) => [row.pr_url, row.state]), [[PR, "merged"]]);
  }
});

test("W1-T17885 criterion 2: an arm still waiting for its checks, or whose read fails, stays an arm", async () => {
  const unread = async () => { throw new Error("gh api: timed out after 60000 ms"); };
  for (const [name, isMerged] of [["still open", async () => false], ["read failed", unread]] as const) {
    const s = scene(isMerged);
    const result = await attemptArmAsync(PR, s.deps, HEAD);
    assert.equal(result.outcome, "armed", name);
    assert.deepEqual(s.calls, ["arm", "read"], name);
    assert.equal(rowsFor(result).some((row) => row.step === PR_TERMINAL_STEP), false, name);
    assert.equal(s.said.some((line) => line.includes("timed out after 60000 ms")), name === "read failed", name);
  }
});

test("W1-T17885 criterion 3: the read after an arm never joins a read that left before the merge", async () => {
  const home = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17885-gh-`));
  const answer = (merged: boolean) => JSON.stringify({ state: merged ? "closed" : "open", merged, merged_at: merged ? "2026-12-22T12:03:46Z" : null });
  const before = ghShim([{ when: "/pulls/17885", stdout: answer(false), delaySeconds: 1 }], { kind: "t17885-before" });
  const after = ghShim([{ when: "/pulls/17885", stdout: answer(true) }], { kind: "t17885-after" });
  const saved = { PATH: process.env.PATH, RMD_GH_TRANSPORT_FLOOR: process.env.RMD_GH_TRANSPORT_FLOOR,
    RMD_GH_SHARED_READ_GAP_MS: process.env.RMD_GH_SHARED_READ_GAP_MS, RMD_GH_CACHE_HOME: process.env.RMD_GH_CACHE_HOME };
  try {
    Object.assign(process.env, { PATH: `${before.dir}:${saved.PATH}`, RMD_GH_TRANSPORT_FLOOR: "advisory",
      RMD_GH_SHARED_READ_GAP_MS: "0", RMD_GH_CACHE_HOME: home });
    const early = ghJsonAsync(["api", "repos/craigoley/remudero/pulls/17885"]);
    while (before.calls().length === 0) await sleep(10);
    process.env.PATH = `${after.dir}:${saved.PATH}`;
    assert.equal(await realArmDepsAsync().isMerged!(PR), true);
    assert.equal(((await early) as { state: string }).state, "open", "control: the earlier read answered from before the merge");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    for (const dir of [home, before.dir, after.dir]) rmSync(dir, { recursive: true, force: true });
  }
});

function view(prNumber: number): OpenPrView {
  return {
    prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`, headSha: `head-${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1`, lastActivityAt: new Date().toISOString(), reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, mergeState: "clean",
    changedFiles: ["src/subject.ts"], reviewInputDigest: reviewInputDigest(`head-${prNumber}`, `Remudero-Task: W1-T${prNumber}`),
  };
}

test("W1-T17885 criterion 4: a light pass on an old list leaves out a pull request the ledger holds as merged", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17885-`));
  try {
    const ledgerPath = join(root, "ledger.ndjson");
    const terminal = (prNumber: number, state: string, repo = "r", atMs = Date.now()) =>
      ({ ts: new Date(atMs).toISOString(), run_id: "T17885", task_id: "SWEEP", step: PR_TERMINAL_STEP, pr_number: prNumber, pr_url: `https://github.com/o/${repo}/pull/${prNumber}`, state });
    const readStartedAtMs = Date.now() - 60_000;
    writeFileSync(ledgerPath, [terminal(1, "merged"), terminal(2, "closed"), terminal(3, "merged", "other"),
      terminal(4, "merged", "r", readStartedAtMs - 45_000)]
      .map((row) => JSON.stringify(row)).join("\n") + "\n");
    assert.deepEqual((await withoutMergedPrs([view(1), view(2), view(3)], ledgerPath, readStartedAtMs)).map((pr) => pr.prNumber), [2, 3],
      "a closed pull request can reopen, and another repository's number is another pull request");
    assert.deepEqual(await withoutMergedPrs([view(4)], ledgerPath, readStartedAtMs), [],
      "a list answered from the broker's cache can hold a pull request that merged before the read began");

    const posted: number[] = [];
    const plan: Plan = { tasks: [], byId: new Map() };
    const scope: LightPassScope = { reviewOnly: false, scope: "idle" };
    const effects: SweepDeps = {
      ledgerPath, runId: "T17885", readLedger: () => [], appendLine: () => {}, readLedgerUnion: () => ({ complete: true, lines: [] }),
      readActiveWorkerCount: () => 0, arm: () => assert.fail("unexpected arm"), postReview: (pr) => { posted.push(pr.prNumber); },
      close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
      escalate: () => assert.fail("unexpected escalation"),
      readLiveState: (pr) => ({ ok: true, state: "OPEN", headSha: pr.headSha }), rereadPrAtAct: async (pr) => pr,
      readMainTip: async () => "main-1",
    };
    const ports = { effects: () => effects, readCompare: async () => ({ ahead_by: 0, files: [] }),
      openPrViews: () => Object.assign(Promise.resolve([view(1), view(2)]), { servedReadStartedAtMs: readStartedAtMs }) };
    await buildSweepLightHook("o", "r", { root } as never, ledgerPath, "T17885", plan, () => {}, undefined, () => false,
      () => plan, undefined, undefined, ports)(scope);
    assert.deepEqual(posted, [2], "the open pull request is reviewed and the merged one is not");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
