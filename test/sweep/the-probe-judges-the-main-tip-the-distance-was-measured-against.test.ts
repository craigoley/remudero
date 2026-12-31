import assert from "node:assert/strict";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readPassBehindMain } from "#src/cli/commands/sweep.js";
import { appendLedger } from "#src/lib/ledger.js";
import { MERGE_PROBE_STEP, probeOpenPrMerges, type MergeProbeGit } from "#src/lib/merge-probe.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { runDaemonSweep } from "#test/helpers/daemon-sweeps.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const PIN = "a".repeat(40);
const FETCHED = "b".repeat(40);
const TREE = "c".repeat(40);
const PR: OpenPrView = {
  prNumber: 42, prUrl: "https://example.test/pull/42", headSha: "d".repeat(40),
  reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
  autoMergeArmed: false, lastActivityAt: "0001", body: "Stacked on #7",
};

function observations(t: TestContext, pinStatus = 0, fetchStatus = 0) {
  const ledger = writeLedger([], { scope: t });
  const rows: Array<Record<string, unknown>> = [];
  const calls: string[][] = [];
  const tips = { fetched: FETCHED };
  const git: MergeProbeGit = async (args) => {
    calls.push([...args]);
    if (args[0] === "fetch") return { status: fetchStatus, stdout: "" };
    if (args[0] === "rev-parse") return { status: 0, stdout: `${tips.fetched}\n` };
    if (args[0] === "cat-file") return { status: pinStatus, stdout: "" };
    if (args[0] === "merge-tree") return { status: 0, stdout: `${TREE}\n` };
    throw new Error(`unexpected git command: ${args.join(" ")}`);
  };
  const log = (step: string, extra: Record<string, unknown> = {}) => {
    rows.push({ step, ...extra });
    appendLedger(ledger.path, { run_id: "probe-pin", task_id: "W1-T19284", step, ...extra });
  };
  return { ledger, rows, calls, tips, git, log };
}

test("W1-T19284 criterion 1: a pinned main present in the clone is the commit the probe judges, not the fetched tip", async (t) => {
  const f = observations(t);
  const effects = { readMainTip: async () => PIN };
  const compares: string[] = [];
  const behindMainByPr = await readPassBehindMain("o", "r", [PR], effects, 1, new Map(), f.log,
    (args) => { compares.push(args[1]!); return { ahead_by: 2 }; });
  const pinnedMainSha = await effects.readMainTip();
  const summary = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git, behindMainByPr, pinnedMainSha });
  assert.deepEqual(compares, [`repos/o/r/compare/${PR.headSha}...${PIN}`]);
  assert.equal(summary.mainSha, PIN);
  assert.equal(summary.probed, 1);
  assert.deepEqual(f.calls, [
    ["fetch", "--no-tags", "--quiet", "origin", "main"], ["rev-parse", "FETCH_HEAD"],
    ["cat-file", "-e", `${PIN}^{commit}`],
    ["fetch", "--no-tags", "--quiet", "origin", "refs/pull/42/head"],
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", PR.headSha, PIN],
  ]);
  assert.deepEqual(f.rows[0], { step: "sweep.merge_probe.main_pinned", pinned_main_sha: PIN, fetched_main_sha: FETCHED });
  assert.equal(f.rows[1]!.main_sha, PIN);
  assert.equal(f.rows[1]!.behind_by, 2);
  f.tips.fetched = "e".repeat(40);
  const reused = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git, pinnedMainSha });
  assert.equal(reused.mainSha, PIN);
  assert.equal(reused.probed, 0, "reuse is keyed by the pin even when the fetched main advances");
  assert.deepEqual(f.rows[2], { step: "sweep.merge_probe.main_pinned", pinned_main_sha: PIN, fetched_main_sha: f.tips.fetched });
});

test("W1-T19284 criterion 2: an absent pinned main falls back to the fetched tip and ledgers the absence with both shas", async (t) => {
  const f = observations(t, 128);
  const summary = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git, pinnedMainSha: PIN });
  assert.equal(summary.mainSha, FETCHED);
  assert.equal(summary.probed, 1);
  assert.deepEqual(f.rows[0], { step: "sweep.merge_probe.main_pin_absent", pinned_main_sha: PIN, fetched_main_sha: FETCHED });
  assert.deepEqual(f.calls[2], ["cat-file", "-e", `${PIN}^{commit}`]);
  assert.deepEqual(f.calls.at(-1), ["merge-tree", "--write-tree", "--name-only", "--no-messages", PR.headSha, FETCHED]);
  assert.equal(f.rows[1]!.main_sha, FETCHED);
  const reused = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git, pinnedMainSha: PIN });
  assert.equal(reused.probed, 0, "an absent pin reuses the fetched pair");
});

test("W1-T19284 criterion 3: with no pinned main the probe judges the fetched tip and ledgers the same rows as before", async (t) => {
  const f = observations(t);
  const summary = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git, behindMainByPr: new Map([[42, 3]]) });
  assert.deepEqual(summary, { probed: 1, mainSha: FETCHED, conflictsByPr: new Map() });
  assert.deepEqual(f.calls, [
    ["fetch", "--no-tags", "--quiet", "origin", "main"], ["rev-parse", "FETCH_HEAD"],
    ["fetch", "--no-tags", "--quiet", "origin", "refs/pull/42/head"],
    ["merge-tree", "--write-tree", "--name-only", "--no-messages", PR.headSha, FETCHED],
  ]);
  assert.deepEqual(f.rows, [{ step: MERGE_PROBE_STEP, pr_number: 42, head_sha: PR.headSha, main_sha: FETCHED,
    verdict: "clean", conflict_paths: [], github_mergeable_state: "absent", stacked_on: [7], behind_by: 3 }]);
  const reused = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git });
  assert.equal(reused.probed, 0);
  assert.equal(f.rows.length, 1);
});

test("W1-T19284 criterion 4: a failed origin/main fetch still stands down with main_unreadable whether or not a main is pinned", async (t) => {
  for (const pinnedMainSha of [undefined, PIN]) {
    const f = observations(t, 0, 128);
    const summary = await probeOpenPrMerges([PR], f.ledger.path, f.log, "unused", { git: f.git, pinnedMainSha });
    assert.deepEqual(summary, { probed: 0, conflictsByPr: new Map() });
    assert.deepEqual(f.calls, [["fetch", "--no-tags", "--quiet", "origin", "main"]]);
    assert.deepEqual(f.rows, [{ step: "sweep.merge_probe.main_unreadable", git_status: 128 }]);
  }
});

test("the full sweep supplies its main tip to the real git probe and records the pin in its pass summary", async (t) => {
  const root = ownedFixtureDir(t, "main-pin-pass").dir;
  const origin = gitRepo({ scope: t });
  const mainTip = origin.git("rev-parse", "HEAD");
  origin.git("update-ref", "refs/pull/42/head", mainTip);
  origin.git("commit", "--quiet", "--allow-empty", "-m", "main advances after the pass read");
  const fetchedMain = origin.git("rev-parse", "HEAD");
  mkdirSync(join(root, "repos"));
  renameSync(gitRepo({ cloneFrom: origin.dir, scope: t }).dir, join(root, "repos", "r"));
  const rows: Array<Record<string, unknown>> = [];
  await withGhShim([{ when: "", stdout: "[]" }], async () => {
    await runDaemonSweep("full", { root, mainTip, rows,
      prs: [{ ...PR, headSha: mainTip, reviewState: "pending", checksState: "pending" }],
      judge: async () => ({ action: "proceed", reason: "pin test" }) });
  });
  assert.equal(rows.find(row => row.step === MERGE_PROBE_STEP)?.main_sha, mainTip);
  const pass = rows.find(row => row.step === "sweep.full_prelude");
  assert.equal(pass?.merge_probe_main_pin, "sweep.merge_probe.main_pinned");
  assert.equal(pass?.merge_probe_pinned_main_sha, mainTip);
  assert.equal(pass?.merge_probe_fetched_main_sha, fetchedMain);
});
