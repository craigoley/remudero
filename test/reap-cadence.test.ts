/**
 * Automatic branch reaping: the expensive classifier is level-triggered, while the remote branch
 * set is checked cheaply on every full sweep. The light in-flight pass never reaches the delete.
 */
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  AUTOMATIC_BRANCH_REAP_INTERVAL_MS,
  decideAutomaticBranchReap,
  type AutomaticBranchReapState,
} from "#src/lib/branch-reaper.js";
import { runAutomaticBranchReapRung } from "#src/run-task.js";
import { orphanRunBranchReleased } from "#src/lib/drain.js";
import type { Config } from "#src/lib/config.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const runTaskSrc = readFileSync(join(REPO_ROOT, "src", "run-task.ts"), "utf8");

test("automatic branch cadence: first pass fires, an unchanged set is throttled, a changed set fires, and the time bound re-arms it", () => {
  const state: AutomaticBranchReapState = {};
  const first = decideAutomaticBranchReap(state, ["main", "old"], 1000);
  assert.deepEqual(first, { fire: true, reason: "first-pass", branchFingerprint: "main\u0000old" });
  state.lastRunAtMs = 1000;
  state.lastBranchFingerprint = first.branchFingerprint;

  assert.equal(decideAutomaticBranchReap(state, ["old", "main"], 1001).fire, false);
  assert.equal(decideAutomaticBranchReap(state, ["main", "new"], 1001).reason, "branch-set-changed");
  assert.equal(
    decideAutomaticBranchReap(state, ["main", "old"], 1000 + AUTOMATIC_BRANCH_REAP_INTERVAL_MS).reason,
    "interval-elapsed",
  );
});

test("automatic branch cadence: the pure helper exposes an empty fingerprint, while the production rung owns the refusal", () => {
  const state: AutomaticBranchReapState = {};
  const decision = decideAutomaticBranchReap(state, [], 1000);
  assert.equal(decision.fire, true, "the pure decision does not invent an I/O refusal");
  assert.equal(decision.branchFingerprint, "");
});

test("automatic branch cadence: an empty remote listing is refused before the classifier or deleter", () => {
  const calls: string[][] = [];
  const logs: Array<[string, Record<string, unknown>]> = [];
  const state: AutomaticBranchReapState = {};
  runAutomaticBranchReapRung(
    "other-owner",
    "target-repo",
    { root: REPO_ROOT, claudeBin: "/bin/true" } as Config,
    join(REPO_ROOT, "state", "test-ledger.ndjson"),
    "SWEEP-EMPTY",
    (step, extra = {}) => logs.push([step, extra]),
    state,
    { root: REPO_ROOT, exec: fakeExec(() => [], calls), clock: { now: () => 1000 } },
  );
  assert.deepEqual(calls.filter((call) => call.includes("--delete")), []);
  assert.equal(state.lastRunAtMs, undefined);
  assert.deepEqual(logs, [["branch_reap.sweep.failed", { outcome: "unreadable", reason: "remote branch listing was empty" }]]);
});

function fakeExec(names: () => string[], calls: string[][]): (cmd: string, args: string[]) => string {
  return (cmd, args) => {
    calls.push([cmd, ...args]);
    if (args[0] === "ls-remote") return names().map((name) => `sha-${name}\trefs/heads/${name}`).join("\n");
    if (args[0] === "for-each-ref") return args.includes("--merged=origin/main")
      ? names().map((name) => `origin/${name}`).join("\n")
      : names().map((name) => `origin/${name}\tsha-${name}\t1`).join("\n");
    if (args[0] === "merge-base") return "";
    if (args[0] === "log") return "1\n";
    if (args[0] === "rev-parse") return "deadbeef\n";
    if (args[0] === "grep" && args.includes("-o")) return "";
    if (args[0] === "grep") throw new Error("exit 1: no source match");
    if (cmd === "gh") return "";
    return "";
  };
}

test("automatic branch cadence: the full rung prunes through the existing manifest deleter once, then suppresses an unchanged repeat", () => {
  const calls: string[][] = [];
  let names = ["main", "old"];
  const state: AutomaticBranchReapState = {};
  const logs: Array<[string, Record<string, unknown>]> = [];
  const log = (step: string, extra: Record<string, unknown> = {}) => logs.push([step, extra]);
  const exec = fakeExec(() => names, calls);
  const config = { root: REPO_ROOT, claudeBin: "/bin/true" } as Config;
  const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-cadence-`));
  const ledgerPath = join(scratch, "ledger.ndjson");
  try {
    runAutomaticBranchReapRung("other-owner", "target-repo", config, ledgerPath, "SWEEP-1", log, state, {
      exec,
      root: REPO_ROOT,
      clock: { now: () => 1000 },
    });
    assert.equal(calls.filter((call) => call.includes("--delete")).length, 1, "the first pass reaches the existing guarded deleter");
    assert.ok(calls.some((call) => call.some((arg) => arg.includes("repos/other-owner/target-repo"))), "the automatic rung uses the supplied target owner/repo");
    assert.ok(logs.some(([step]) => step === "branch_reap.sweep.started"));
    assert.ok(logs.some(([step]) => step === "branch_reap.sweep.completed"));

    calls.length = 0;
    runAutomaticBranchReapRung("other-owner", "target-repo", config, ledgerPath, "SWEEP-2", log, state, {
      exec,
      root: REPO_ROOT,
      clock: { now: () => 1001 },
    });
    assert.deepEqual(calls.filter((call) => call.includes("--delete")), [], "an unchanged corpus is throttled");

    names = ["main", "old", "new"];
    runAutomaticBranchReapRung("other-owner", "target-repo", config, ledgerPath, "SWEEP-3", log, state, {
      exec,
      root: REPO_ROOT,
      clock: { now: () => 1002 },
    });
    assert.equal(calls.filter((call) => call.includes("--delete")).length, 1, "a changed branch set re-arms the classifier");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("automatic branch cadence contains a classifier exception and records the failed pass", () => {
  let branchReads = 0;
  const logs: Array<[string, Record<string, unknown>]> = [];
  const exec = (cmd: string, args: string[]): string => {
    if (args[0] === "ls-remote") {
      branchReads += 1;
      if (branchReads > 1) throw new Error("classifier unavailable");
      return "a1\trefs/heads/main\nb2\trefs/heads/old\n";
    }
    return "";
  };
  runAutomaticBranchReapRung(
    "other-owner",
    "target-repo",
    { root: REPO_ROOT, claudeBin: "/bin/true" } as Config,
    join(REPO_ROOT, "state", "test-ledger.ndjson"),
    "SWEEP-EXCEPTION",
    (step, extra = {}) => logs.push([step, extra]),
    {},
    { root: REPO_ROOT, exec, clock: { now: () => 1000 } },
  );
  assert.deepEqual(logs.at(-1), [
    "branch_reap.sweep.failed",
    { outcome: "exception", reason: "first-pass", error: "classifier unavailable" },
  ]);
});

test("automatic branch cadence: the remote write is wired to the full sweep hook, never the light hook", () => {
  const fullStart = runTaskSrc.indexOf("export function buildSweepHook(");
  const lightStart = runTaskSrc.indexOf("export function buildSweepLightHook(");
  const full = runTaskSrc.slice(fullStart, lightStart);
  const light = runTaskSrc.slice(lightStart);
  assert.match(full, /runAutomaticBranchReapRung\(/);
  assert.doesNotMatch(light, /runAutomaticBranchReapRung\(/);
});

// W1-T13325: the pass awaits its merge-credit read, so it is awaited here.
async function rungCompletedRow(exec: (cmd: string, args: string[]) => string, prior: AutomaticBranchReapState = {}): Promise<Record<string, unknown>> {
  const logs: Array<[string, Record<string, unknown>]> = [];
  const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reap-cause-`));
  try {
    await runAutomaticBranchReapRung(
      "other-owner",
      "target-repo",
      { root: REPO_ROOT, claudeBin: "/bin/true" } as Config,
      join(scratch, "ledger.ndjson"),
      "SWEEP-CAUSE",
      (step, extra = {}) => logs.push([step, extra]),
      prior,
      { root: REPO_ROOT, exec, clock: { now: () => 5000 } },
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const row = logs.find(([step]) => step === "branch_reap.sweep.completed");
  assert.ok(row, `a completed row: ${logs.map(([s]) => s).join(",")}`);
  return row[1];
}

test("a reap pass names the trigger apart from the cause of its non-zero exit", async () => {
  // The fleet pushes branches all day, so the trigger is branch-set-changed on nearly every pass;
  // on 09-30 all 130 completed rows read reason=branch-set-changed and hid the guard-list drift.
  const prior: AutomaticBranchReapState = { lastRunAtMs: 4000, lastBranchFingerprint: "main" };
  const row = await rungCompletedRow(fakeExec(() => ["main", "run-W1-T3720-1790578461549"], []), prior);
  assert.equal(row.trigger, "branch-set-changed");
  assert.equal(row.code, 1);
  assert.match(String(row.reason), /^guard-list drift: .*orphan_declarations=\d+/);
});

test("a reap pass names a failed or refused prune as its cause", async () => {
  const names = () => ["main", "old"];
  const failing = fakeExec(names, []);
  const failedPush = await rungCompletedRow((cmd, args) => {
    if (args.includes("--delete")) throw new Error("remote rejected");
    return failing(cmd, args);
  });
  assert.match(String(failedPush.reason), /^prune-failed: 1 branch\(es\) still on origin/);
  const refused = await rungCompletedRow((cmd, args) => {
    if (cmd === "gh" && args.some((a) => a.includes("state=open"))) throw new Error("HTTP 403");
    return failing(cmd, args);
  });
  assert.match(String(refused.reason), /^prune-refused: the open pull requests could not be re-read/);
});

// W1-T18628. On 2026-12-24 the branch clean-up listed WRECK-T40's run branch at 06:12:32Z and recorded "no pull request" for
// its tip. Four seconds later the build pushed a new tip. The clean-up ran again only when a branch NAME changed or after six
// hours, so its proof kept naming the old commit, and the dispatcher held a finished, repaired task.
const MOVED_RUN = "run-SITE-T1-1791800000000";

/** The real clean-up rung over a remote whose tips the test moves. No branch has a pull request. */
function movingRemote(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}moved-run-branch-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const tips = new Map([["main", "m1"], [MOVED_RUN, "a1"]]);
  /** The checkout's own remote-tracking refs, as they stood when the pass began. */
  let local = new Map(tips);
  const state: AutomaticBranchReapState = {};
  const started: unknown[] = [];
  let pullReads: "none" | "broken" = "none";
  let duringPass: (() => void) | undefined;
  const exec = (cmd: string, args: string[]): string => {
    if (cmd === "gh") {
      duringPass?.();
      duringPass = undefined;
      if (pullReads === "broken") throw new Error("GitHub is away");
      return "";
    }
    if (args[0] === "ls-remote") return [...tips].map(([name, sha]) => `${sha}\trefs/heads/${name}`).join("\n");
    if (args[0] === "for-each-ref") return args.some((arg) => arg.startsWith("--merged")) ? "origin/main"
      : [...local].map(([name, sha]) => `origin/${name}\t${sha}\t1`).join("\n");
    if (args[0] === "grep" && !args.includes("-o")) throw new Error("exit 1: no source match");
    return "";
  };
  let now = 1_000;
  return {
    state, tips, started,
    breakPullReads: () => { pullReads = "broken"; },
    duringNextPass: (act: () => void) => { duringPass = act; },
    pass: (afterMs = 1) => {
      now += afterMs;
      local = new Map(tips);
      const before = started.length;
      runAutomaticBranchReapRung("other-owner", "target-repo", { root, claudeBin: "/bin/true" } as Config, join(root, "ledger.ndjson"), "SWEEP-1",
        (step, extra = {}) => { if (step === "branch_reap.sweep.started") started.push(extra.reason); }, state,
        { root, exec, plan: () => undefined, clock: { now: () => now } });
      return started.slice(before);
    },
  };
}
const released = (state: AutomaticBranchReapState, sha: string) => orphanRunBranchReleased({ ref: MOVED_RUN, sha, taskId: "SITE-T1" }, {
  noPrHeadShas: state.noPrHeadShas ?? {}, nowMs: 1, liveTaskIds: new Set(), endedRunIds: new Set([MOVED_RUN.slice("run-".length)]),
});

test("W1-T18628 criterion 1: a run branch that moves under the same name is proven again on the next pass and frees its task", (t) => {
  const r = movingRemote(t);
  assert.deepEqual(r.pass(), ["first-pass"]);
  assert.equal(released(r.state, "a1"), true);
  assert.deepEqual(r.pass(), [], "an unmoved branch starts no pass");

  r.tips.set(MOVED_RUN, "a2");
  assert.equal(released(r.state, "a2"), false, "the old proof frees nothing at the new tip");
  assert.deepEqual(r.pass(), ["run-branch-moved"]);
  assert.equal(released(r.state, "a2"), true);
  assert.deepEqual(r.pass(), [], "one extra pass per move");
});

test("W1-T18628 criterion 2: a branch or tip pushed while a pass runs gets the next pass", (t) => {
  const r = movingRemote(t);
  r.duringNextPass(() => r.tips.set("run-SITE-T2-1791800000001", "b1"));
  assert.deepEqual(r.pass(), ["first-pass"]);
  assert.deepEqual(r.pass(), ["branch-set-changed"], "the first pass never saw the new branch");
  assert.equal(r.state.noPrHeadShas?.["run-SITE-T2-1791800000001"], "b1");

  r.tips.set(MOVED_RUN, "a2");
  r.duringNextPass(() => r.tips.set(MOVED_RUN, "a3"));
  assert.deepEqual(r.pass(), ["run-branch-moved"]);
  assert.deepEqual(r.pass(), ["run-branch-moved"], "the tip moved again under that pass");
  assert.equal(released(r.state, "a3"), true);
  assert.deepEqual(r.pass(), []);
});

test("W1-T18628 criterion 3: a moved tip that cannot be proven frees nothing and does not start a pass on every sweep", (t) => {
  const r = movingRemote(t);
  r.pass();
  r.breakPullReads();
  r.tips.set(MOVED_RUN, "a2");
  assert.deepEqual(r.pass(), ["run-branch-moved"]);
  assert.equal(released(r.state, "a2"), false);
  assert.deepEqual(r.pass(), []);
  assert.deepEqual(r.pass(AUTOMATIC_BRANCH_REAP_INTERVAL_MS), ["interval-elapsed"]);
});
