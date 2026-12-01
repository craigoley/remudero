import assert from "node:assert/strict";
import { test } from "node:test";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adaptiveWipBound } from "../src/lib/adaptive-wip.js";
import {
  DEFAULT_SWEEP_POLICY,
  checkQueueGovernor,
  logQueueGovernorDeferral,
  runSweep,
  type FixDispatchEvidence,
  type OpenPrView,
  type QueueGovernorResult,
  type SweepDeps,
  type SweepPolicy,
} from "./helpers/sweep-test.js";
import { readLedgerLines, type GitHub } from "../src/lib/status.js";
import { makeTempDir } from "../src/lib/tmp.js";
import { appendLedger } from "../src/lib/ledger.js";
import { loadPlan, type Plan } from "../src/lib/plan.js";
import { runDrain, type DrainDeps, type DrainSummary, type MergedSet } from "../src/lib/drain.js";
import { runDaemon, type DaemonDeps, type DaemonSummary } from "../src/lib/daemon.js";
import { checkDispatchGovernors } from "../src/lib/dispatch-governor.js";
import type { Config } from "../src/lib/config.js";
import { createOpenPrCountObservation, drainCommand, daemonCommand } from "../src/run-task.js";
import { appendGitConfigEnv } from "./setup/no-live-remote.js";

test("idle_starved: only a successful complete board read may prove zero open PRs", () => {
  const board = createOpenPrCountObservation();
  assert.equal(board.readConfirmed(), undefined, "no batch read is unknown, even with no projected PRs");
  board.observe(undefined);
  assert.equal(board.readConfirmed(), undefined, "a failed batch read is unknown");
  board.observe([]);
  assert.equal(board.readConfirmed(), 0, "a successful empty batch is affirmative evidence");
  board.observe([{ number: 1, url: "https://github.com/o/r/pull/1", state: "OPEN" }]);
  assert.equal(board.readConfirmed(), 1);
  board.reset();
  assert.equal(board.readConfirmed(), undefined, "the next tick cannot inherit an old zero");
});

test("W1-T15170: readOwnership counts an operator-authored run-<task> PR foreign and an authorless one owned", () => {
  const head = "run-W1-T15170-1795797802670";
  const board = createOpenPrCountObservation();
  board.observe([
    { number: 1, url: "https://github.com/o/r/pull/1", state: "OPEN", headRefName: head, authorLogin: "an-operator" },
    { number: 2, url: "https://github.com/o/r/pull/2", state: "OPEN", headRefName: head, authorLogin: "remudero-fleet[bot]" },
    { number: 3, url: "https://github.com/o/r/pull/3", state: "OPEN", headRefName: head },
  ]);
  assert.deepEqual(board.readOwnership(() => 0), { owned: 2, foreign: 1, ownedPrNumbers: [2, 3] });
});

// ── W1-T121 QUEUE GOVERNOR — a WIP limit on DISPATCH only; flow control
// throttles intake, never drainage (the 23-open-PR incident). ────────────────
//
// CORROBORATION (the governor's thesis, run by hand): with the dispatcher
// down and only the sweep loop running, the queue drained 23 -> 14 open PRs
// in a single pass window, and with dispatch halted again the remaining ten
// drained to ZERO — drainage is demonstrably healthy while intake is zero.
// These tests hold the SAME shape: the governor gates a synthetic dispatch
// decision while a REAL `runSweep` pass, in the very same test, proves
// sweep/heal/arm/merge are untouched.

function ledgerPath(): string {
  return join(mkdtempSync(join(tmpdir(), "rmd-queue-governor-")), "ledger.ndjson");
}

const NOW = Date.parse("2026-07-20T12:00:00Z");
const RECENT = "2026-07-19T12:00:00Z";

function pr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 1,
    prUrl: "https://github.com/o/r/pull/1",
    taskId: "W1-TX",
    reviewState: "pending",
    checksState: "pending",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: RECENT,
    headSha: "aaaa111",
    autoMergeArmed: false,
    ...over,
  };
}

// The SAME four-disposition golden seeded set sweep.test.ts's acceptance 1
// uses — one PR per disposition, so a single `runSweep` pass exercises
// mergeable/blocked-fixable/stale/blocked-ambiguous all at once.
function mergeablePr(): OpenPrView {
  return pr({ prNumber: 10, prUrl: "url/10", taskId: "W1-A", reviewState: "success", checksState: "green" });
}
function blockedFixablePr(): OpenPrView {
  return pr({
    prNumber: 11,
    prUrl: "url/11",
    taskId: "W1-B",
    reviewState: "failure",
    checksState: "green",
    priorStrikes: 0,
    unmetCriteria: [{ claim: "still needs work", proof: "unit test: x", met: false, reason: "not done", proof_exec: "executed_fail" }],
    reviewSummary: "one criterion unmet",
  });
}
  // W1-T3731: the supersession row closes only on a POSITIVE `superseded` verdict now, so a
  // fixture that means "this one really is a duplicate" states it. This suite's subject is
  // the queue governor, not the evidence rule, and its assertions are unchanged.
function supersededPr(): OpenPrView {
  return pr({
    prNumber: 12,
    prUrl: "url/12",
    taskId: "W1-C",
    supersededBy: 99,
    supersessionVerdict: {
      status: "superseded",
      evidence: { supersedingPrNumber: 99, taskId: "W1-C", diff: { rawLineCount: 40, matchedHunks: 3 } },
      detail: "every changed path is also changed by #99",
    },
  });
}
function blockedAmbiguousPr(): OpenPrView {
  return pr({ prNumber: 13, prUrl: "url/13", taskId: "W1-D", reviewState: "pending", checksState: "pending" });
}

function fakeDeps(overrides: Partial<SweepDeps> = {}): SweepDeps & {
  armed: OpenPrView[];
  closed: Array<{ pr: OpenPrView; reason: string }>;
  fixed: Array<{ pr: OpenPrView; evidence: FixDispatchEvidence }>;
  escalated: Array<{ pr: OpenPrView; reason: string }>;
} {
  const armed: OpenPrView[] = [];
  const closed: Array<{ pr: OpenPrView; reason: string }> = [];
  const fixed: Array<{ pr: OpenPrView; evidence: FixDispatchEvidence }> = [];
  const escalated: Array<{ pr: OpenPrView; reason: string }> = [];
  // W1-T14317: the mergeable PR's live verdict for its head; with no readable verdict history the sweep never arms.
  const path = ledgerPath();
  const ready = mergeablePr();
  appendLedger(path, { ts: RECENT, run_id: "REVIEW-10", task_id: ready.taskId!, step: "review.posted",
    pr_url: ready.prUrl, head_sha: ready.headSha, capped: false, plan_only: false });
  return {
    armed,
    closed,
    fixed,
    escalated,
    arm: (p) => { armed.push(p); },
    close: (p, reason) => { closed.push({ pr: p, reason }); },
    dispatchFix: (p, evidence) => { fixed.push({ pr: p, evidence }); },
    escalate: (p, reason) => { escalated.push({ pr: p, reason }); },
    ledgerPath: path,
    runId: "SWEEP-1",
    now: () => NOW,
    ...overrides,
  };
}

// ── acceptance 1: at the limit ─────────────────────────────────────────────

test("acceptance 1 — at the limit: checkQueueGovernor defers, a dispatch_deferred_wip ledger line carries the observed count, and sweep/heal/arm/merge in the SAME pass are unaffected", async () => {
  const policy: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 4 };
  const openPrCount = 4; // AT the limit

  const result = checkQueueGovernor(openPrCount, policy);
  assert.equal(result.deferred, true, "at the limit, dispatch is deferred");
  assert.equal(result.observedOpenCount, 4);
  assert.equal(result.wipLimit, 4);

  const path = ledgerPath();
  logQueueGovernorDeferral(result, appendLedger, path, "DAEMON-1");
  const lines = readLedgerLines(path);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].step, "dispatch_deferred_wip");
  assert.equal(lines[0].observed_open_count, 4, "the throttled ledger line carries the observed open count");
  assert.equal(lines[0].wip_limit, 4);

  // SAME PASS: a real runSweep over the four-disposition golden set — the
  // governor above must not have touched it. sweep/heal/arm/merge fire at
  // full depth, exactly as if the governor did not exist.
  const deps = fakeDeps();
  const summary = await runSweep(
    [mergeablePr(), blockedFixablePr(), supersededPr(), blockedAmbiguousPr()],
    deps,
  );
  assert.deepEqual(summary.byDisposition, {
    mergeable: 1,
    "blocked-fixable": 1,
    "refused-escalate": 0,
    stale: 1,
    "blocked-ambiguous": 1,
    "dep-review": 0,
    "post-review": 0,
    conflicted: 0,
    wait: 0,
    "held-draft": 0,
    "review-reused": 0,
    "discriminate-only": 0,
  });
  assert.equal(summary.actionsTaken, 4, "all four dispositions acted — drainage is ungated at any depth");
  assert.equal(deps.armed.length, 1, "merge-eligible PR still armed");
  assert.equal(deps.fixed.length, 1, "fixable PR still dispatched a fix worker");
  assert.equal(deps.closed.length, 1, "stale PR still closed");
  assert.equal(deps.escalated.length, 1, "ambiguous PR still escalated");
});

test("acceptance 1b — ABOVE the limit also defers (not just exactly-at)", () => {
  const policy: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 4 };
  const result = checkQueueGovernor(7, policy);
  assert.equal(result.deferred, true);
  assert.equal(result.observedOpenCount, 7);
});

// ── acceptance 2: below the limit ──────────────────────────────────────────

test("acceptance 2 — below the limit: dispatch proceeds normally (the falsifier proving the governor is not simply off or always-on)", () => {
  const policy: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 10 };
  const result = checkQueueGovernor(3, policy);
  assert.equal(result.deferred, false, "well below the limit, dispatch is NOT deferred");
  assert.equal(result.observedOpenCount, 3);
  assert.equal(result.wipLimit, 10);
});

test("acceptance 2b — one below the limit (boundary) also proceeds — the limit is inclusive on the deferred side only", () => {
  const policy: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 10 };
  const result = checkQueueGovernor(9, policy);
  assert.equal(result.deferred, false);
});

// ── acceptance 3: the limit is policy DATA, not a constant ────────────────

test("acceptance 3 — changing the limit is a policy-data row edit with zero code change: the SAME open-PR count flips disposition purely from a policy override", () => {
  const openPrCount = 5;

  const loose: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 10 };
  assert.equal(checkQueueGovernor(openPrCount, loose).deferred, false, "5 open PRs, limit 10 -> not deferred");

  const tight: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 5 };
  assert.equal(checkQueueGovernor(openPrCount, tight).deferred, true, "the SAME 5 open PRs, limit tightened to 5 -> deferred");

  const tighter: SweepPolicy = { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 };
  assert.equal(checkQueueGovernor(openPrCount, tighter).deferred, true, "limit tightened further -> still deferred");
});

test("acceptance 3b — DEFAULT_SWEEP_POLICY carries wipLimit as a table row (policy-as-data, not an inlined constant)", () => {
  assert.equal(typeof DEFAULT_SWEEP_POLICY.wipLimit, "number");
  assert.ok(DEFAULT_SWEEP_POLICY.wipLimit > 0);
});

// ── zero-open-PR edge (drainage-to-zero corroboration) ─────────────────────

test("zero open PRs never defers — the drained-to-zero end state is always dispatch-eligible", () => {
  const result = checkQueueGovernor(0, DEFAULT_SWEEP_POLICY);
  assert.equal(result.deferred, false);
});

// ── W1-T321: THE PREDICATE ABOVE IS REAL AND TESTED (W1-T121's own scope) — but nothing in the
// repo ever CALLED it: `checkQueueGovernor in src/` grepped to only its own definition, and
// neither drainCommand's nor daemonCommand's dep object carried it, so the WIP ceiling never
// gated a single dispatch in production despite shipping tested. W1-T317 wired the sibling cost
// governor and deliberately left this one alone — this is that wiring. THE TESTS ABOVE PIN
// checkQueueGovernor's OWN BEHAVIOR, which was never the gap — a hand-built open-PR count (exactly
// what every test above uses) proves nothing about whether any REAL caller ever asks. THESE TESTS
// DRIVE THE REAL drainCommand/daemonCommand AND the REAL runDrain/runDaemon loops, mirroring
// test/cost-governor.test.ts's identical "these tests drive the REAL command wiring, never a
// hand-built fixture" discipline for W1-T317 — the same class of gap (tested-but-inert) this
// task's own rationale names as its closest sibling. ──────────────────────────────────────────

const OFFLINE_GITHUB: GitHub = {
  prByRef: () => null,
  findMergedByTrailer: () => null,
  headRefName: () => undefined,
  prBody: () => undefined,
};

function queueGovernorFixtureConfig(): Config {
  return { claudeBin: "/bin/true", root: mkdtempSync(join(tmpdir(), "rmd-queue-governor-drain-")) } as Config;
}

function emptyPlanPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-governor-plan-"));
  const planPath = join(dir, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  return planPath;
}

/** Drives the REAL drainCommand, capturing the DrainDeps it hands to runDrain via the
 *  W1-T316 `deps.runDrain` seam (unchanged by this task, reused here for the SAME purpose). */
async function captureDrainDeps(config: Config, planPath: string): Promise<DrainDeps> {
  let captured: DrainDeps | undefined;
  const code = await drainCommand([], {
    readQueuePressure: (floorMib) => ({ availableMib: 16_384, floorMib }),
    config,
    planPath,
    skipGitSync: true,
    githubFactory: () => OFFLINE_GITHUB,
    notifyChannel: { send: () => true } as never,
    runDrain: async (_plan, deps): Promise<DrainSummary> => {
      captured = deps;
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, resumeCommand: "rmd drain" };
    },
  });
  assert.equal(code, 0, "the injected runDrain returns a clean 'stopped' summary -> exit 0");
  assert.ok(captured, "runDrain was reached and its DrainDeps captured");
  return captured;
}

function daemonFixtureHome(): { home: string; root: string; planPath: string } {
  const home = mkdtempSync(join(tmpdir(), "rmd-queue-governor-daemon-"));
  const root = join(home, "Remudero");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }));
  mkdirSync(join(root, "state"), { recursive: true });
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, "[]\n"); // an explicit --plan skips the git self-sync entirely
  return { home, root, planPath };
}

/** Drives the REAL daemonCommand, capturing the DaemonDeps it hands to runDaemon via its
 *  pre-existing (W1-T160) `deps.runDaemon` coverage seam. */
async function captureDaemonDeps(planPath: string): Promise<DaemonDeps> {
  let captured: DaemonDeps | undefined;
  const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
    readQueuePressure: (floorMib) => ({ availableMib: 16_384, floorMib }),
    runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
      captured = deps;
      return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
    },
  });
  assert.equal(code, 0, "the injected runDaemon returns a clean 'stopped' summary -> exit 0");
  assert.ok(captured, "runDaemon was reached and its DaemonDeps captured");
  return captured;
}

// ── acceptance — the wiring itself: the real command hands runDrain/runDaemon a real
// checkQueueGovernor, not the un-wired "field absent" shape ────────────────────────────────

test("W1-T321 REACHABILITY: drainCommand wires checkQueueGovernor into the DrainDeps it hands runDrain", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const deps = await captureDrainDeps(config, emptyPlanPath());
    assert.equal(typeof deps.checkQueueGovernor, "function", "drainCommand must wire the queue-governor gate");
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T4025 REACHABILITY: drainCommand's adaptive pressure route accepts an empty batch", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const deps = await captureDrainDeps(config, emptyPlanPath());
    assert.equal(typeof deps.onLifetimePressure, "function", "drainCommand must wire adaptive pressure");
    await deps.onLifetimePressure!([]);
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T321 REACHABILITY: daemonCommand wires checkQueueGovernor into the DaemonDeps it hands runDaemon", async () => {
  const { home, planPath } = daemonFixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const deps = await captureDaemonDeps(planPath);
    assert.equal(typeof deps.checkQueueGovernor, "function", "daemonCommand must wire the queue-governor gate");
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});

test("W1-T4025 REACHABILITY: daemonCommand's adaptive pressure route accepts an empty batch", async () => {
  const { home, planPath } = daemonFixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const deps = await captureDaemonDeps(planPath);
    assert.equal(typeof deps.onLifetimePressure, "function", "daemonCommand must wire adaptive pressure");
    await deps.onLifetimePressure!([]);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});

// ── the WIRED predicate reads a REAL open-PR count off the SAME projection `openPrCount`
// already feeds the W1-T172 lanes budget — never a hand-built figure — and, over the limit,
// the wired call site itself ledgers the deferral ──────────────────────────────────────────

/** A plan of `n` tasks, each carrying a `pr:` field GitHub resolves OPEN — status.ts's rung (b)
 *  (`task.pr` -> `deps.github.prByRef`), the simplest real path to an OPEN `StatusProjection`
 *  entry without a ledger `pr.opened` line. `openPrCount` (run-task.ts) counts these directly
 *  off the SAME `lastProj` `refreshMerged` populates — the identical mechanism the W1-T172 lanes
 *  budget already relies on, unchanged by this task. */
function planWithOpenPrs(n: number): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-governor-openplan-"));
  const planPath = join(dir, "tasks.yaml");
  const lines = Array.from(
    { length: n },
    (_, i) => `- id: W1-A${i}\n  title: a${i}\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  pr: ${i + 1}\n`,
  );
  writeFileSync(planPath, lines.join(""));
  return planPath;
}

const OPEN_GITHUB: GitHub = {
  prByRef: (ref) => ({ number: Number(ref), url: `https://github.com/o/r/pull/${ref}`, state: "OPEN" }),
  findMergedByTrailer: () => null,
  headRefName: () => undefined,
  prBody: () => undefined,
};

/** A complete open-board snapshot whose branches deliberately cannot be attributed to the one
 * plan task. The WIP ceiling governs the board, not only PRs that current main can map to a shard.
 *
 * W1-T4465: each head is still a real dispatched run's OWN branch (`run-W1-T9<n>-<epochMs>`) — a
 * fleet task whose shard merely is not on main yet, the exact W1-T3144 scenario this fixture
 * exists to prove — so it stays FLEET-OWNED under the ownership split (design (i)) and this
 * suite's pre-existing "every one of these still gates" assertions hold unchanged. A branch the
 * fleet genuinely did not author (an operator's `run-unfiled-*` session) is covered separately by
 * test/the-queue-governor-admits-a-draining-queue.test.ts. */
function boardWithUnplannedOpenPrs(count: number, onList?: () => void): GitHub {
  return {
    ...OPEN_GITHUB,
    listOpenHeadBranches: () => {
      onList?.();
      return Array.from({ length: count }, (_, i) => ({
        number: 10_000 + i,
        url: `https://github.com/o/r/pull/${10_000 + i}`,
        state: "OPEN",
        headRefName: `run-W1-T9${i}-1721400000000`,
      }));
    },
  };
}

/** Drives the REAL drainCommand exactly like {@link captureDrainDeps}, but ALSO calls the
 *  captured `refreshMerged()` once — the same populate-`lastProj`-before-`openPrCount` sequence
 *  `runDrain`'s own loop performs on every tick — so `checkQueueGovernor()` reads a live count. */
async function captureDrainDepsWithLiveProjection(config: Config, planPath: string, github: GitHub): Promise<DrainDeps> {
  let captured: DrainDeps | undefined;
  // drainCommand reads owner/repo from the checkout's origin before any injected dep is consulted,
  // and the proof sandbox checks the PR head out with NO origin remote. Give the composition its
  // own fixture origin through git's env config (appended, never clobbering the sandbox's entries),
  // then restore every key touched. The repo name matches the plan fixture's `repo: remudero`.
  const gitConfigIndex = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? "0", 10) || 0;
  const envKeys = ["GIT_CONFIG_COUNT", `GIT_CONFIG_KEY_${gitConfigIndex}`, `GIT_CONFIG_VALUE_${gitConfigIndex}`];
  const oldEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
  appendGitConfigEnv("remote.origin.url", "https://github.com/fixture/remudero.git");
  try {
    const code = await drainCommand([], {
      readQueuePressure: (floorMib) => ({ availableMib: 16_384, floorMib }),
      config,
      planPath,
      skipGitSync: true,
      githubFactory: () => github,
      notifyChannel: { send: () => true } as never,
      runDrain: async (_plan, deps): Promise<DrainSummary> => {
        deps.refreshMerged();
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, resumeCommand: "rmd drain" };
      },
    });
    assert.equal(code, 0);
  } finally {
    for (const [key, value] of oldEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.ok(captured);
  return captured;
}

test("W1-T321: drainCommand's WIRED checkQueueGovernor reads the REAL open-PR count — at DEFAULT_SWEEP_POLICY.wipLimit it defers, and the call site itself ledgers dispatch_deferred_wip", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const ledgerPath = join(config.root, "state", "ledger.ndjson");
    const planPath = planWithOpenPrs(DEFAULT_SWEEP_POLICY.wipLimit);
    const deps = await captureDrainDepsWithLiveProjection(config, planPath, OPEN_GITHUB);
    const result = deps.checkQueueGovernor!();
    assert.ok(result, "the REAL wiring — not a hand-built fixture — must defer once the live open-PR count reaches wipLimit");
    assert.equal(result!.observedOpenCount, DEFAULT_SWEEP_POLICY.wipLimit);
    // The real caller reads daemon cgroup headroom with a host fallback. The nominal policy is stable; the effective
    // bound is deliberately adaptive and may be lower on a busy Linux host.
    assert.equal(result!.baseWipLimit, DEFAULT_SWEEP_POLICY.wipLimit);
    assert.equal(result!.trailingMergedCount, 0);
    assert.equal(result!.trailingOpenedCount, 0);
    assert.equal(result!.wipLimit, adaptiveWipBound({
      baseLimit: DEFAULT_SWEEP_POLICY.wipLimit,
      trailingMergedCount: 0,
      headroomFraction: result!.headroomFraction,
    }));

    const afterLog = readLedgerLines(ledgerPath);
    const deferLine = afterLog.find((l) => l.step === "dispatch_deferred_wip");
    assert.ok(deferLine, "the call site itself must write the dispatch_deferred_wip line, not merely return a verdict");
    assert.equal(deferLine!.observed_open_count, DEFAULT_SWEEP_POLICY.wipLimit);
    assert.equal(deferLine!.base_wip_limit, DEFAULT_SWEEP_POLICY.wipLimit);
    assert.equal(deferLine!.wip_limit, result!.wipLimit);
    assert.equal(deferLine!.headroom_fraction, result!.headroomFraction ?? null);
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

/** Supply a private cgroup v2 namespace and host memory to the production readers. Returns the
 *  number of meminfo reads so the fallback cases can verify they reached the host reader. */
async function withControlledHeadroom(
  mode: "cgroup" | "low" | "healthy" | "unread",
  body: () => Promise<void>,
): Promise<number> {
  const original = fs.readFileSync;
  let reads = 0;
  const mib = 1024 * 1024;
  const cgroupFiles = new Map([
    ["/proc/self/cgroup", "0::/\n"],
    ["/sys/fs/cgroup/memory.high", mode === "cgroup" ? `${1024 * mib}\n` : "max\n"],
    ["/sys/fs/cgroup/memory.current", `${1008 * mib}\n`],
    ["/sys/fs/cgroup/memory.stat", `inactive_file ${16 * mib}\n`],
  ]);
  fs.readFileSync = ((path: unknown, ...args: unknown[]) => {
    const cgroup = typeof path === "string" ? cgroupFiles.get(path) : undefined;
    if (cgroup !== undefined) return cgroup;
    if (path !== "/proc/meminfo") return (original as (...a: unknown[]) => unknown)(path, ...args);
    reads += 1;
    if (mode === "unread") throw Object.assign(new Error("controlled meminfo unavailable"), { code: "ENOENT" });
    const text = `MemTotal: 1000000 kB\nMemAvailable: ${mode === "low" ? 270000 : 600000} kB\n`;
    const opt = args[0] as { encoding?: string } | string | undefined;
    return typeof opt === "string" || opt?.encoding ? text : Buffer.from(text);
  }) as typeof fs.readFileSync;
  syncBuiltinESMExports();
  try {
    await body();
  } finally {
    fs.readFileSync = original;
    syncBuiltinESMExports();
  }
  return reads;
}

test("W1-T15395 criterion 3: queue governor wiring preserves its base limit while cgroup or fallback host headroom adjusts the effective bound", async () => {
  const cases = [
    { mode: "cgroup", headroom: 32 / 1024, effective: 2, source: "cgroup" },
    { mode: "low", headroom: 0.27, effective: 9, source: "host" },
    { mode: "healthy", headroom: 0.6, effective: 10, source: "host" },
    { mode: "unread", headroom: undefined, effective: 10, source: null },
  ] as const;
  for (const { mode, headroom, effective, source } of cases) {
    const config = queueGovernorFixtureConfig();
    try {
      const ledgerPath = join(config.root, "state", "ledger.ndjson");
      const planPath = planWithOpenPrs(DEFAULT_SWEEP_POLICY.wipLimit);
      const seen: { result?: QueueGovernorResult } = {};
      const reads = await withControlledHeadroom(mode, async () => {
        const deps = await captureDrainDepsWithLiveProjection(config, planPath, OPEN_GITHUB);
        seen.result = deps.checkQueueGovernor!();
      });
      const result = seen.result;
      if (mode !== "cgroup") assert.ok(reads > 0, `${mode}: the real wiring read the controlled default meminfo reader`);
      assert.ok(result, `${mode}: ${DEFAULT_SWEEP_POLICY.wipLimit} open PRs reach the effective bound and defer`);
      assert.equal(result.baseWipLimit, DEFAULT_SWEEP_POLICY.wipLimit, `${mode}: the nominal base limit is preserved`);
      assert.equal(result.observedOpenCount, DEFAULT_SWEEP_POLICY.wipLimit);
      if (headroom === undefined) assert.equal(result.headroomFraction, undefined, `${mode}: unreadable memory is reported unread`);
      else assert.ok(Math.abs((result.headroomFraction ?? NaN) - headroom) < 1e-9, `${mode}: headroom ${headroom}, got ${result.headroomFraction}`);
      assert.equal(result.wipLimit, effective, `${mode}: effective bound`);
      assert.equal(result.wipLimit, adaptiveWipBound({
        baseLimit: DEFAULT_SWEEP_POLICY.wipLimit, trailingMergedCount: 0, headroomFraction: result.headroomFraction,
      }));
      const rows = readLedgerLines(ledgerPath);
      const observed = rows.find((row) => row.step === "dispatch_wip_observed");
      assert.equal(observed?.headroom_source, source, `${mode}: the ledger identifies the pool`);
      if (source === "host") assert.equal(observed?.headroom_fallback, "daemon cgroup memory.high reads max");
      const deferLine = rows.find((row) => row.step === "dispatch_deferred_wip");
      assert.ok(deferLine, `${mode}: the call site ledgers the deferral`);
      assert.equal(deferLine.base_wip_limit, DEFAULT_SWEEP_POLICY.wipLimit);
      assert.equal(deferLine.wip_limit, effective);
      assert.equal(deferLine.headroom_fraction, result.headroomFraction ?? null);
    } finally {
      rmSync(config.root, { recursive: true, force: true });
    }
  }
});

test("W1-T321: drainCommand's WIRED checkQueueGovernor reads the REAL open-PR count — well under wipLimit it reports undefined (proceed), no ledger line", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const ledgerPath = join(config.root, "state", "ledger.ndjson");
    const planPath = planWithOpenPrs(1);
    const deps = await captureDrainDepsWithLiveProjection(config, planPath, OPEN_GITHUB);
    assert.equal(deps.checkQueueGovernor!(), undefined, "1 open PR, well under wipLimit, the real wiring must NOT defer");
    const afterLog = readLedgerLines(ledgerPath);
    assert.equal(
      afterLog.some((l) => l.step === "dispatch_deferred_wip"),
      false,
      "no deferral line when the real wiring did not defer",
    );
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T321: daemonCommand's WIRED checkQueueGovernor reads the REAL open-PR count, deferred at / clear under wipLimit", async () => {
  const { home, root, planPath: emptyPath } = daemonFixtureHome();
  void emptyPath;
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const planPath = planWithOpenPrs(DEFAULT_SWEEP_POLICY.wipLimit);
    let captured: DaemonDeps | undefined;
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      // This board models Core alone; enrollment comes from the fixture, not the live checkout.
      repoRoot: root,
      readQueuePressure: (floorMib) => ({ availableMib: 16_384, floorMib }),
      githubFactory: (_owner, repo) => {
        assert.equal(repo, "remudero", "the fixture board belongs only to Core");
        return OPEN_GITHUB;
      },
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        deps.refreshMerged();
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.ok(captured);
    const result = captured!.checkQueueGovernor!();
    assert.ok(result, "the daemon's real wiring must read the actual live open-PR count, not a stub that always says clear");
    assert.equal(result!.observedOpenCount, DEFAULT_SWEEP_POLICY.wipLimit);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3144: drain WIP admission counts every open board PR even when current main cannot attribute it to a plan task", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const planPath = planWithOpenPrs(1);
    const github = boardWithUnplannedOpenPrs(DEFAULT_SWEEP_POLICY.wipLimit);
    const deps = await captureDrainDepsWithLiveProjection(config, planPath, github);

    const result = deps.checkQueueGovernor!();
    assert.ok(result, "ten open board PRs must defer new work even though the plan projection sees only one");
    assert.equal(result!.observedOpenCount, DEFAULT_SWEEP_POLICY.wipLimit);
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T3144: daemon WIP admission counts every open board PR even when current main cannot attribute it to a plan task", async () => {
  const { home, root } = daemonFixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const planPath = planWithOpenPrs(1);
    const github = boardWithUnplannedOpenPrs(DEFAULT_SWEEP_POLICY.wipLimit);
    let captured: DaemonDeps | undefined;
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0"], {
      repoRoot: root,
      readQueuePressure: (floorMib) => ({ availableMib: 16_384, floorMib }),
      githubFactory: (_owner, repo) => {
        assert.equal(repo, "remudero", "the fixture board belongs only to Core");
        return github;
      },
      runDaemon: async (_plan, deps): Promise<DaemonSummary> => {
        deps.refreshMerged();
        captured = deps;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.ok(captured);

    const result = captured!.checkQueueGovernor!();
    assert.ok(result, "ten open board PRs must defer new work even though the plan projection sees only one");
    assert.equal(result!.observedOpenCount, DEFAULT_SWEEP_POLICY.wipLimit);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T3144: the complete board count reuses projectPlan's one open-list read", async () => {
  const config = queueGovernorFixtureConfig();
  let listCalls = 0;
  try {
    const planPath = planWithOpenPrs(1);
    const github = boardWithUnplannedOpenPrs(DEFAULT_SWEEP_POLICY.wipLimit, () => { listCalls++; });
    const deps = await captureDrainDepsWithLiveProjection(config, planPath, github);

    assert.equal(deps.checkQueueGovernor!()?.observedOpenCount, DEFAULT_SWEEP_POLICY.wipLimit);
    assert.equal(listCalls, 1, "projection and WIP admission must share one open-board enumeration");
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T3144: an unreadable complete board count reaches the existing fail-closed queue governor path", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const planPath = planWithOpenPrs(1);
    const github: GitHub = { ...OPEN_GITHUB, listOpenHeadBranches: () => null };
    const deps = await captureDrainDepsWithLiveProjection(config, planPath, github);

    const verdict = checkDispatchGovernors({ checkQueueGovernor: deps.checkQueueGovernor }, undefined);
    assert.deepEqual(verdict, {
      kind: "unreadable",
      source: "queue",
      error: "open PR board count is unreadable",
    });
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

// ── the DISPATCH PATH itself: runDrain/runDaemon actually CONSULT checkQueueGovernor to hold
// back NEW dispatch, exercised against a REAL runnable task so a regression that stops
// consulting it would let that task dispatch instead ───────────────────────────────────────

const NONE_MERGED: MergedSet = () => false;

function onePlan(): Plan {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-governor-onetask-"));
  const f = join(dir, "tasks.yaml");
  writeFileSync(
    f,
    "- id: A\n  title: a\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n",
  );
  return loadPlan(f);
}

test("W1-T321: runDrain (single-lane) stops with queue_governor_deferred and never dispatches — a real runnable task sits ready and is not taken", async () => {
  const plan = onePlan();
  let runOneCalls = 0;
  const deps: DrainDeps = {
    refreshMerged: () => NONE_MERGED,
    runOne: async (id) => {
      runOneCalls++;
      return { taskId: id, runId: "R", merged: true, costUsd: 0, verdict: "merged" };
    },
    checkQueueGovernor: () => ({ deferred: true, observedOpenCount: 23, wipLimit: 20 }),
  };
  const summary = await runDrain(plan, deps);
  assert.equal(summary.stopReason, "queue_governor_deferred");
  assert.equal(runOneCalls, 0, "checkQueueGovernor must be consulted BEFORE nextRunnable ever offers a task to runOne");
  assert.deepEqual(summary.attempted, [], "a deferred task is never even attempted, unlike a genuine block");
});

test("W1-T321: runDrain (multi-lane, laneCount >= 2) ALSO stops with queue_governor_deferred and never dispatches", async () => {
  const plan = onePlan();
  let runOneCalls = 0;
  const deps: DrainDeps = {
    refreshMerged: () => NONE_MERGED,
    runOne: async (id) => {
      runOneCalls++;
      return { taskId: id, runId: "R", merged: true, costUsd: 0, verdict: "merged" };
    },
    checkQueueGovernor: () => ({ deferred: true, observedOpenCount: 23, wipLimit: 20 }),
  };
  const summary = await runDrain(plan, deps, { laneCount: 2 });
  assert.equal(summary.stopReason, "queue_governor_deferred");
  assert.equal(runOneCalls, 0, "the multi-lane path must apply the SAME governor gate as the single-lane path");
});

test("W1-T321: runDrain proceeds normally (unchanged behavior) when checkQueueGovernor is omitted entirely", async () => {
  const plan = onePlan();
  const mergedIds = new Set<string>();
  const deps: DrainDeps = {
    refreshMerged: () => (id) => mergedIds.has(id),
    runOne: async (id) => {
      mergedIds.add(id);
      return { taskId: id, runId: "R", merged: true, costUsd: 0, verdict: "merged" };
    },
    // no checkQueueGovernor
  };
  const summary = await runDrain(plan, deps);
  assert.deepEqual(summary.merged, ["A"], "omitted governor ⇒ dispatch behaves exactly as before this task");
});

test("W1-T321: runDaemon IDLES (never dispatches) while checkQueueGovernor defers, and dispatches the SAME real task the moment it clears", async () => {
  const plan = onePlan();
  const dispatched: string[] = [];
  let governorCalls = 0;
  const deps: DaemonDeps = {
    refreshMerged: () => NONE_MERGED,
    runOne: async (id) => {
      dispatched.push(id);
      return { taskId: id, runId: "R", merged: true, costUsd: 0, verdict: "merged" };
    },
    // Defers the first two consultations, then clears — proving BOTH halves in one pass: no
    // dispatch while held back, and automatic resumption once the count is no longer at/over the
    // limit (the daemon is PERSISTENT, unlike drain's bounded one-shot stop).
    checkQueueGovernor: () => {
      governorCalls++;
      return governorCalls <= 2 ? { deferred: true, observedOpenCount: 23, wipLimit: 20 } : undefined;
    },
    // Terminates the otherwise-infinite loop right after the one real dispatch happens.
    checkStop: () => (dispatched.length > 0 ? "test done" : undefined),
    sleep: async () => {},
  };
  const summary = await runDaemon(plan, deps);
  assert.equal(summary.stopReason, "stopped");
  assert.deepEqual(dispatched, ["A"], "exactly one dispatch, only AFTER the governor stopped deferring");
  assert.ok(governorCalls >= 3, "the governor must be re-consulted on every idle tick, not cached past the first defer");
});

// Operator ruling 2026-10-09: "I hate hard ceilings" — the drain gate admits above the base WIP limit once the owned PRs
// are parked (moved here from the adaptive-WIP suite so that suite need not import run-task).
const WIP_BASE_LIMIT = 10;
const WIP_NOW = Date.parse("2026-10-09T22:00:00.000Z");
const wipDisposed = (pr: number, blocker: string, ageMin: number) => ({
  ts: new Date(WIP_NOW - 60_000).toISOString(), step: "sweep.disposed", pr_number: pr, blocker,
  blocker_age_ms: ageMin * 60_000,
});

test("the wired drain gate ledgers admission above the base limit when its owned PRs are stuck", async () => {
  const root = makeTempDir("adaptive-wip-drain");
  const planPath = join(root, "tasks.yaml");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const owned = WIP_BASE_LIMIT + 2;
  const github: GitHub = {
    prByRef: () => null,
    findMergedByTrailer: () => null,
    headRefName: () => undefined,
    prBody: () => undefined,
    listOpenHeadBranches: () => Array.from({ length: owned }, (_, i) => ({
      number: i + 1, url: `https://github.com/o/r/pull/${i + 1}`, state: "OPEN",
      headRefName: `run-W1-T${i + 1}-1791586243048`,
    })),
  };
  try {
    mkdirSync(join(root, "state"));
    writeFileSync(planPath, "[]\n");
    let gate: DrainDeps["checkQueueGovernor"];
    const code = await drainCommand([], {
      readQueuePressure: (floorMib) => ({ availableMib: 16_384, floorMib }),
      config: { claudeBin: "/bin/true", root } as Config,
      planPath,
      skipGitSync: true,
      githubFactory: () => github,
      notifyChannel: { send: () => true } as never,
      now: () => WIP_NOW,
      runDrain: async (_plan, deps): Promise<DrainSummary> => {
        deps.refreshMerged();
        gate = deps.checkQueueGovernor;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, resumeCommand: "rmd drain" };
      },
    });
    assert.equal(code, 0);
    assert.ok(gate);

    const blocked = gate();
    assert.equal(blocked?.deferred, true, "without blocker evidence, all owned PRs still occupy slots");
    for (let pr = 1; pr <= owned; pr++) {
      writeFileSync(ledgerPath, JSON.stringify(wipDisposed(pr, "operator-hold", 1)) + "\n", { flag: "a" });
    }

    assert.equal(gate(), undefined, "the same above-base board is admitted once its PRs are parked");
    const lines = readLedgerLines(ledgerPath);
    const admitted = lines.filter((line) => line.step === "dispatch_admitted_adaptive_wip");
    assert.equal(admitted.length, 1, "the real gate writes one admission row");
    assert.equal(admitted[0].run_id, lines.find((line) => line.step === "drain.start")?.run_id);
    assert.equal(admitted[0].task_id, "GOVERNOR");
    assert.equal(admitted[0].observed_open_count, owned);
    assert.equal(admitted[0].base_wip_limit, DEFAULT_SWEEP_POLICY.wipLimit);
    assert.equal(admitted[0].stuck_owned_count, owned);
    assert.equal(admitted[0].tier, "under_limit");
    assert.equal(admitted[0].trailing_merged_count, 0);
    assert.equal(admitted[0].trailing_opened_count, 0);
    // The real headroom reader reads /proc/meminfo: readable on the Linux host and CI, absent on a Mac. Either way the
    // row must say which, never a silent number.
    if (admitted[0].headroom_unread === false) {
      assert.equal(admitted[0].headroom_error, null);
      assert.equal(typeof admitted[0].headroom_fraction, "number");
    } else {
      assert.equal(admitted[0].headroom_unread, true);
      assert.equal(typeof admitted[0].headroom_error, "string", "an unread headroom names its error");
    }
    assert.ok(Number(admitted[0].wip_limit) <= DEFAULT_SWEEP_POLICY.wipLimit);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── W1-T15171: the expedite past a WIP-only hold reads its history from the ledger drainCommand and daemonCommand
// wire, not from a test's injected reader (review at 68a97a865c: no production caller supplied it). ───────────────

const EXPEDITE_GROWING = checkQueueGovernor(3, { ...DEFAULT_SWEEP_POLICY, wipLimit: 3 });

function expeditedPlan(): Plan {
  const dir = mkdtempSync(join(tmpdir(), "rmd-queue-governor-expedite-"));
  const f = join(dir, "tasks.yaml");
  writeFileSync(f, [
    "- id: ORDINARY\n  title: o\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  priority: 1\n",
    "- id: FIRST\n  title: f\n  repo: remudero\n  type: implement\n  depends_on: []\n  status: queued\n  priority: 10\n  expedite: \"fleet repair\"\n",
  ].join(""));
  return loadPlan(f);
}

/** The captured command's own history reader and ledger log, over a hold the expedite can pass. */
async function drainWithCommandHistory(deps: Pick<DrainDeps, "readExpeditePastWipHistory" | "log">, prUrl?: string) {
  const started: string[] = [];
  const summary = await runDrain(expeditedPlan(), {
    refreshMerged: () => NONE_MERGED,
    checkQueueGovernor: () => EXPEDITE_GROWING,
    readExpeditePastWipHistory: deps.readExpeditePastWipHistory,
    log: deps.log,
    runOne: async (id) => {
      started.push(id);
      return { taskId: id, runId: `${id}-run`, prUrl, merged: prUrl === undefined, costUsd: 0, verdict: prUrl ? "awaiting_merge" : "merged" };
    },
  }, { laneCount: 3, wipLimit: 3, max: 1 });
  return { summary, started };
}

test("W1-T15171 criterion 1: drainCommand's own deps admit one expedited build past a WIP-only hold", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const deps = await captureDrainDeps(config, emptyPlanPath());
    assert.equal(typeof deps.readExpeditePastWipHistory, "function", "drainCommand must wire the expedite history");
    const { started } = await drainWithCommandHistory(deps);
    assert.deepEqual(started, ["FIRST"]);
    const rows = readLedgerLines(join(config.root, "state", "ledger.ndjson")).filter((row) => row.step === "dispatch.expedite_past_wip");
    assert.deepEqual(rows.map((row) => row.task_id), ["FIRST"]);
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T15171 criterion 2: a restarted drainCommand reads the admitted build in flight from its ledger", async () => {
  const config = queueGovernorFixtureConfig();
  try {
    const prUrl = "https://github.com/o/r/pull/77";
    assert.deepEqual((await drainWithCommandHistory(await captureDrainDeps(config, emptyPlanPath()), prUrl)).started, ["FIRST"]);
    const restarted = await drainWithCommandHistory(await captureDrainDeps(config, emptyPlanPath()));
    assert.equal(restarted.summary.stopReason, "queue_governor_deferred");
    assert.deepEqual(restarted.started, []);
    appendLedger(join(config.root, "state", "ledger.ndjson"), { run_id: "SWEEP", task_id: "FIRST", step: "pr.terminal", state: "closed", pr_url: prUrl });
    assert.deepEqual((await drainWithCommandHistory(await captureDrainDeps(config, emptyPlanPath()))).started, ["FIRST"]);
  } finally {
    rmSync(config.root, { recursive: true, force: true });
  }
});

test("W1-T15171 criterion 1: daemonCommand's own deps let the core loop admit one expedited task past a WIP-only hold", async () => {
  const { home, root, planPath } = daemonFixtureHome();
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  try {
    const captured = await captureDaemonDeps(planPath);
    assert.equal(typeof captured.readExpeditePastWipHistory, "function", "daemonCommand must wire the expedite history");
    const core = async () => {
      const dispatched: string[] = [];
      let sleeps = 0;
      await runDaemon(expeditedPlan(), {
        refreshMerged: () => NONE_MERGED,
        checkQueueGovernor: () => EXPEDITE_GROWING,
        readExpeditePastWipHistory: captured.readExpeditePastWipHistory,
        log: captured.log,
        runOne: async (id) => {
          dispatched.push(id);
          const pr = "https://github.com/o/r/pull/88";
          appendLedger(join(root, "state", "ledger.ndjson"), { run_id: `${id}-run`, task_id: id, step: "run.start" });
          appendLedger(join(root, "state", "ledger.ndjson"), { run_id: `${id}-run`, task_id: id, step: "pr.opened", pr_url: pr });
          return { taskId: id, runId: `${id}-run`, prUrl: pr, merged: false, costUsd: 0, verdict: "awaiting_merge" };
        },
        checkStop: () => (dispatched.length > 0 || sleeps >= 2 ? "test done" : undefined),
        sleep: async () => { sleeps++; },
      }, { laneCount: 3, wipLimit: 3 });
      return dispatched;
    };
    assert.deepEqual(await core(), ["FIRST"]);
    // The build ended with its PR open: the next tick's history still holds a second one until the PR is terminal.
    assert.deepEqual(await core(), []);
    const rows = readLedgerLines(join(root, "state", "ledger.ndjson")).filter((row) => row.step === "dispatch.expedite_past_wip");
    assert.deepEqual(rows.map((row) => row.task_id), ["FIRST"]);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(home, { recursive: true, force: true });
  }
});
