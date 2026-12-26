// W1-T15823: expedited review order, share and audit row, proved through the readers the daemon command builds.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
// Loads the run-task entry first: the daemon module and its host import each other.
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { daemonSweepTaskReaders } from "#src/cli/commands/daemon.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, type Plan } from "#src/lib/plan.js";
import { drainInFlightReviews, runSweep, runSweepLightPass, withSweepTaskReaders, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-11-29T11:00:00Z");
const OPS = "fixture-private/ops";

function pr(prNumber: number, minutesAgo: number): OpenPrView {
  const createdAt = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    prNumber, prUrl: `https://github.com/fixture/repo/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headRefName: `run-W1-T${prNumber}-1`, headSha: `head-${prNumber}`, createdAt, lastActivityAt: createdAt,
    reviewState: "none", checksState: "green", mergeState: "clean", changedFiles: ["src/fixture.ts"],
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
  };
}

type Declared = { pr: OpenPrView; expedite?: string; origin?: string };

function planText(tasks: readonly Declared[]): string {
  return JSON.stringify(tasks.map(({ pr: candidate, expedite, origin }) => ({
    id: candidate.taskId, title: "fixture", repo: "remudero", status: "queued", type: "implement", verify: "auto",
    depends_on: [], attempts: 0, files: ["src/fixture.ts"], expedite, origin,
  })));
}

const planOf = (tasks: readonly Declared[]): Plan => mergePlanBlobs([{ label: "fixture.yaml", text: planText(tasks) }]);

/** One pass under the daemon's own reader seam, over a public plan and an ops catalog snapshot. */
function throughDaemonReaders<T>(publicTasks: readonly Declared[], opsTasks: readonly Declared[], pass: () => T): T {
  const activePlanRef = { current: planOf(publicTasks) };
  const opsPlan = planOf(opsTasks);
  return withSweepTaskReaders(daemonSweepTaskReaders({
    activePlanRef, opsRepository: () => OPS, currentOpsCatalog: () => ({ outcome: "ok", plan: opsPlan }),
  }), pass)();
}

/** Sweep ports whose reviews stay in flight until released, so the expedite share can be read while it is full. */
function fixture(width: number) {
  const rows: Record<string, unknown>[] = [];
  const started: number[] = [];
  const holds: Array<() => void> = [];
  let finishing = false;
  const deps: SweepDeps = {
    ledgerPath: "/unused/daemon-expedite.ndjson", runId: "daemon-expedite", now: () => NOW,
    readLedger: () => [], appendLine: (_path, row) => { rows.push(row); },
    readActiveWorkerCount: () => 0, selectAdaptiveReviewWidth: () => width,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    postReview: async (candidate) => {
      started.push(candidate.prNumber);
      if (!finishing) await new Promise<void>((resolve) => holds.push(resolve));
    },
  };
  const finish = async () => {
    finishing = true;
    for (const resolve of holds) resolve();
    await drainInFlightReviews({ boundMs: 1000 });
  };
  const expeditedRows = () => rows.filter((row) => row.step === "sweep.review_expedited")
    .map(({ pr_number, task_id, head_sha, reason, share, expedited_in_flight }) =>
      ({ pr_number, task_id, head_sha, reason, share, expedited_in_flight }));
  return { deps, rows, started, finish, expeditedRows };
}

const row = (candidate: OpenPrView, reason: string, share: number, expedited_in_flight: number) =>
  ({ pr_number: candidate.prNumber, task_id: candidate.taskId, head_sha: candidate.headSha, reason, share, expedited_in_flight });

async function eventuallyStarted(started: number[], count: number): Promise<void> {
  for (let turn = 0; turn < 100 && started.length < count; turn++) await setImmediate();
  assert.ok(started.length >= count, `expected ${count} reviews to start, saw ${started.join(", ")}`);
}

/** Give a review that should not start every chance to start before the assertion reads the list. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 100; turn++) await setImmediate();
}

const SLUG_PREFIX = `repos/${OPS}`;
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");

/** A GET-only fake GitHub holding one ops commit whose whole plan is `text`. */
function opsApi(text: string): OpsCatalogApi {
  const [commit, tree, planTree] = ["commit", "root", "plan"].map((kind) => sha1(`${kind} ${text}`)) as [string, string, string];
  const blob = sha1(`blob ${Buffer.byteLength(text)}\0${text}`);
  const entry = (path: string, sha: string, type: "tree" | "blob") => ({ path, sha, type, mode: type === "tree" ? "040000" : "100644" });
  const routes = new Map<string, unknown>([
    [SLUG_PREFIX, { id: 42, full_name: OPS, default_branch: "main" }],
    [`${SLUG_PREFIX}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${SLUG_PREFIX}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
    [`${SLUG_PREFIX}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [entry("plan", planTree, "tree")] }],
    [`${SLUG_PREFIX}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [entry("tasks.yaml", blob, "blob")] }],
    [`${SLUG_PREFIX}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }],
  ]);
  return async (path) => {
    if (!routes.has(path)) throw new Error(`fixture: no route for ${path}`);
    return routes.get(path);
  };
}

/** Run the real `daemonCommand` up to its loop, then call the two sweep hooks it wired, once each. */
async function driveDaemonHooks(t: TestContext, o: {
  publicTasks: readonly Declared[]; opsTasks: readonly Declared[]; full: () => Promise<void>; light: () => Promise<void>;
}): Promise<void> {
  const { dir: home } = ownedFixtureDir(t, "daemon-expedite-wiring");
  const root = join(home, "Remudero");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: "/bin/true" }));
  const planPath = join(home, "tasks.yaml");
  writeFileSync(planPath, planText(o.publicTasks));
  const shim = ghShim([{ when: "", exit: 1, stderr: "fixture: GitHub is unavailable" }], { kind: "daemon-expedite-gh" });
  const oldHome = process.env.HOME;
  const oldPath = process.env.PATH;
  process.env.HOME = home;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  let drove = false;
  try {
    const code = await daemonCommand(["--allow-self-target", "--plan", planPath, "--max", "0", "--shadow-ops-catalog", OPS], {
      config: { root, claudeBin: "/bin/true" }, repoRoot: root, opsCatalogApi: opsApi(planText(o.opsTasks)),
      githubFactory: () => ({}) as never,
      startGithubAppRefresh: () => ({ armed: false }),
      applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
      daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
      checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
      bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
      wireSweepWake: () => ({ sleep: async () => "timeout" as const, acknowledge: () => {}, close: () => {} }),
      buildSweepHook: () => o.full,
      buildSweepLightHook: () => o.light,
      runDaemon: async (_plan, wired) => {
        for (let waited = 0; wired.secondaryCatalogShadowSource?.()?.outcome !== "ok" && waited < 10_000; waited += 10) await delay(10);
        assert.equal(wired.secondaryCatalogShadowSource?.()?.outcome, "ok", "positive control: the ops catalog was read");
        await wired.sweep?.();
        await wired.sweepLight?.();
        drove = true;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    });
    assert.equal(code, 0);
    assert.ok(drove, "positive control: the command reached its runDaemon call and both hooks ran");
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    await rm(shim.dir, { recursive: true, force: true });
  }
}

test("the daemon builds its sweep task readers through one exported seam", async (t) => {
  const activePlanRef = { current: planOf([]) };
  let repository: string | undefined;
  const snapshot = { outcome: "stale" as const };
  const readers = daemonSweepTaskReaders({ activePlanRef, opsRepository: () => repository, currentOpsCatalog: () => snapshot });
  const reloaded = planOf([{ pr: pr(158231, 1) }]);
  activePlanRef.current = reloaded;
  repository = OPS;
  assert.equal(readers.reloadPlanForFixImpl(), reloaded, "a reloaded plan is read, not the one held at build time");
  assert.equal(readers.opsCatalogForContract.repository, OPS, "a repository named after the build is read");
  assert.equal(readers.opsCatalogForContract.current(), snapshot);

  // Both hooks the command wires answer from its own public plan and its own ops catalog.
  const [fullOrdinary, fullPublic, fullOps] = [pr(158232, 60), pr(158233, 10), pr(158234, 9)];
  const [lightOrdinary, lightPublic, lightOps] = [pr(158235, 60), pr(158236, 10), pr(158237, 9)];
  const full = fixture(3);
  const light = fixture(3);
  const fullOrder: number[] = [];
  try {
    await driveDaemonHooks(t, {
      publicTasks: [{ pr: fullOrdinary }, { pr: fullPublic, expedite: "public ask" },
        { pr: lightOrdinary }, { pr: lightPublic, expedite: "public ask" }],
      opsTasks: [{ pr: fullOps, expedite: "ops ask" }, { pr: lightOps, expedite: "ops ask" }],
      full: async () => {
        await runSweep([fullOrdinary, fullOps, fullPublic], { ...full.deps, repairAdmissionSurface: "full",
          postReview: (candidate) => { fullOrder.push(candidate.prNumber); } });
      },
      light: async () => {
        await runSweepLightPass([lightOrdinary, lightOps, lightPublic], light.deps);
        await eventuallyStarted(light.started, 3);
      },
    });
    assert.deepEqual(fullOrder, [fullPublic, fullOps, fullOrdinary].map((candidate) => candidate.prNumber));
    assert.deepEqual(full.expeditedRows().map(({ pr_number, reason }) => [pr_number, reason]),
      [[fullPublic.prNumber, "public ask"], [fullOps.prNumber, "ops ask"]]);
    assert.deepEqual(light.expeditedRows().map(({ pr_number, reason }) => [pr_number, reason]),
      [[lightPublic.prNumber, "public ask"], [lightOps.prNumber, "ops ask"]]);
  } finally {
    await light.finish();
  }
});

test("an expedited review is admitted ahead of the oldest-first ordinary queue through the daemon readers", async () => {
  const cases = [
    { where: "the public plan", ordinary: pr(158241, 60), expedited: pr(158242, 10), inOps: false },
    { where: "only the ops catalog", ordinary: pr(158243, 60), expedited: pr(158244, 10), inOps: true },
  ];
  for (const { where, ordinary, expedited, inOps } of cases) {
    const live = fixture(1);
    const declared = [{ pr: expedited, expedite: "operator ask" }];
    try {
      await throughDaemonReaders(inOps ? [{ pr: ordinary }] : [{ pr: ordinary }, ...declared], inOps ? declared : [],
        () => runSweepLightPass([ordinary, expedited], live.deps));
      await eventuallyStarted(live.started, 1);
      await settle();
      assert.deepEqual(live.started, [expedited.prNumber], `declared in ${where}`);
    } finally {
      await live.finish();
    }
  }
});

test("a full expedite share holds the next expedited review through the daemon readers", async () => {
  const [ordinary, first, next] = [pr(158251, 60), pr(158252, 10), pr(158253, 9)];
  const declared = [{ pr: first, expedite: "first ask" }, { pr: next, expedite: "next ask" }];
  const live = fixture(2);
  try {
    await throughDaemonReaders(declared, [], () => runSweepLightPass([first], live.deps));
    await eventuallyStarted(live.started, 1);
    await throughDaemonReaders(declared, [], () => runSweepLightPass([ordinary, next], live.deps));
    await eventuallyStarted(live.started, 2);
    await settle();
    assert.deepEqual(live.started, [first.prNumber, ordinary.prNumber], "the one share slot is taken, so the ordinary head goes");
    assert.deepEqual(live.expeditedRows(), [row(first, "first ask", 1, 0)]);
  } finally {
    await live.finish();
  }
});

test("each expedited admission appends one sweep.review_expedited row through the daemon readers", async () => {
  const [ordinary, first, second] = [pr(158261, 60), pr(158262, 10), pr(158263, 9)];
  const live = fixture(3);
  try {
    await throughDaemonReaders([{ pr: first, expedite: "public ask" }], [{ pr: second, expedite: "ops ask" }],
      () => runSweepLightPass([ordinary, second, first], live.deps));
    await eventuallyStarted(live.started, 3);
    await settle();
    assert.deepEqual(live.expeditedRows(), [row(first, "public ask", 2, 0), row(second, "ops ask", 2, 1)]);
  } finally {
    await live.finish();
  }
});

test("an operator-ruling task with no declared expedite is reviewed as expedited through the daemon readers", async () => {
  const [ordinary, ruled] = [pr(158271, 60), pr(158272, 10)];
  const live = fixture(1);
  try {
    await throughDaemonReaders([{ pr: ordinary }, { pr: ruled, origin: "operator-ruling#42" }], [],
      () => runSweepLightPass([ordinary, ruled], live.deps));
    await eventuallyStarted(live.started, 1);
    await settle();
    assert.deepEqual(live.started, [ruled.prNumber]);
    assert.deepEqual(live.expeditedRows(), [row(ruled, "operator ruling", 1, 0)]);
  } finally {
    await live.finish();
  }
});

test("the expedited share is width minus one with a floor of one through the daemon readers", async () => {
  for (const [width, share] of [[1, 1], [2, 1], [3, 2], [4, 3]] as const) {
    const base = 158280 + width * 10;
    // Waits short enough that an expedited head still outscores each ordinary one (W1-T15565 ages a long wait past it).
    const ordinary = [pr(base, 60), pr(base + 1, 55), pr(base + 2, 50)];
    const expedited = [pr(base + 3, 10), pr(base + 4, 9), pr(base + 5, 8), pr(base + 6, 7)];
    const live = fixture(width);
    try {
      await throughDaemonReaders(expedited.map((candidate) => ({ pr: candidate, expedite: "ask" })), [],
        () => runSweepLightPass([...ordinary, ...expedited], live.deps));
      await eventuallyStarted(live.started, width);
      await settle();
      assert.deepEqual([...live.started].sort(), [...expedited.slice(0, share), ...ordinary.slice(0, width - share)]
        .map((candidate) => candidate.prNumber).sort(), `width ${width}`);
      assert.deepEqual(live.expeditedRows(), expedited.slice(0, share).map((candidate, held) => row(candidate, "ask", share, held)),
        `width ${width}`);
    } finally {
      await live.finish();
    }
  }
});
