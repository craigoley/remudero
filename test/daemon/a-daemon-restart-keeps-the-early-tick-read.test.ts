import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import type { daemonCommand as daemonImplementation } from "#src/cli/commands/daemon.js";
import type { DaemonDeps, DaemonSummary, LightPassScope } from "#src/lib/daemon.js";
import type { SweepDeps } from "#src/lib/sweep.js";

type Deps = NonNullable<Parameters<typeof daemonImplementation>[1]>;
type Plan = NonNullable<Parameters<NonNullable<DaemonDeps["refreshMergedAsync"]>>[0]>;
type Row = Record<string, unknown> & { step: string };
const MAX_AGE_MS = 5 * 60_000;
const BOOT: LightPassScope = { reviewOnly: true, scope: "boot" };
const stopped: DaemonSummary = { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "rmd-first-tick-early-"));
  mkdirSync(join(root, "state"));
  const planPath = join(root, "tasks.yaml");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(planPath, "[]\n");
  const transport = ghShim([{ when: "", stdout: "[]" }], { kind: "first-tick-early" });
  const keys = ["PATH", "RMD_GH_CACHE_HOME", "RMD_GH_TRANSPORT_FLOOR", "RMD_GH_SHARED_READ_GAP_MS"] as const;
  const env = keys.map((key) => [key, process.env[key]] as const);
  process.env.PATH = `${transport.dir}:${process.env.PATH ?? ""}`;
  process.env.RMD_GH_CACHE_HOME = join(root, "gh-cache");
  process.env.RMD_GH_TRANSPORT_FLOOR = "advisory";
  process.env.RMD_GH_SHARED_READ_GAP_MS = "0";
  const clock = { ms: Date.now() };
  const reads: unknown[] = [];
  const purposes: Array<string | undefined> = [];
  const answers: Array<(plan: unknown, n: number) => Promise<unknown>> = [];
  const generation = (plan: unknown, n: number, publishedAtMs = clock.ms) => ({
    generation: n, source: "inline", publishedAtMs, settledAtMs: clock.ms,
    facts: { plan, projection: [], openBranches: [], creditUpdates: [], openPrViews: [] },
  });
  const rows = (): Row[] => readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const ownReads = () => transport.calls().filter((call) => call.includes("pulls?state=open")).length;
  const effects: SweepDeps = {
    ledgerPath, runId: "first-tick-early", readLedger: () => [], readActiveWorkerCount: () => 0,
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    postReview: () => assert.fail("unexpected review"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"),
  };
  const deps: Deps = {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, now: () => clock.ms,
    startGithubAppRefresh: () => ({ armed: false }),
    applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    buildSweepHook: () => async () => {},
    buildSweepLightHook: (...args: Parameters<typeof buildSweepLightHook>) => {
      // Each hook gets its own repository namespace so transport caches cannot mask a read.
      args[0] = "o";
      args[1] = basename(root);
      args[11] = undefined;
      args[12] = { ...args[12], effects: () => effects, clock: { now: () => clock.ms } };
      return buildSweepLightHook(...args);
    },
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    startGitCredentialSocket: async () => undefined, startMemoryCensus: () => () => {},
    startReadPlane: (() => ({
      read: async ({ plan, purpose }: { plan: unknown; purpose?: string }) => {
        reads.push(plan);
        purposes.push(purpose);
        return answers[reads.length - 1]?.(plan, reads.length) ?? generation(plan, reads.length);
      },
      stop: async () => {},
    })) as never,
  };
  return { clock, reads, purposes, answers, generation, ownReads,
    hasStatus: () => existsSync(join(root, "state", "status.json")),
    status: () => JSON.parse(readFileSync(join(root, "state", "status.json"), "utf8")).tasks,
    firstTickRows: () => rows().filter((row) => row.step === "daemon.first_tick_read"),
    viewsSources: () => rows().filter((row) => row.step === "sweep_light.pre_review_timing").map((row) => row.views_source),
    run: (loop: (plan: Plan, deps: DaemonDeps) => Promise<void>) => daemonCommand(
      ["--allow-self-target", "--plan", planPath],
      { ...deps, runDaemon: async (plan, ports) => { await loop(plan, ports); return stopped; } }),
    cleanup: () => {
      env.forEach(([key, value]) => {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      });
      rmSync(transport.dir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The production shape: private tasks make the tick's plan a new object while the public plan stands. */
const composed = (plan: Plan): Plan => ({ ...plan });
const merged = (id: string) => [id, { taskId: id, merged: true, status: "merged", source: "credit" }];
const withFacts = (generation: { facts: object }, facts: Record<string, unknown>) =>
  ({ ...generation, facts: { ...generation.facts, ...facts } });

test("W1-T18559 criterion 1: a first tick for another plan makes one full read and one dispatch-only read", async () => {
  const f = fixture();
  try {
    assert.equal(await f.run(async (plan, deps) => {
      const tickPlan = composed(plan);
      f.clock.ms += 10_000;
      await deps.refreshMergedAsync!(tickPlan);
      assert.deepEqual(f.purposes, [undefined, "lane-refill"], "the second read is for dispatch only");
      assert.equal(f.reads[1], tickPlan, "it is made for the tick's own plan");
      await deps.refreshMergedAsync!(composed(plan));
      assert.deepEqual(f.purposes, [undefined, "lane-refill", undefined], "a later tick makes its full read as before");
    }), 0);
  } finally { f.cleanup(); }
});

test("W1-T18559 criterion 2: the boot pass is served the early read's open pull requests", async () => {
  const f = fixture();
  try {
    assert.equal(await f.run(async (plan, deps) => {
      f.clock.ms += 10_000;
      await deps.refreshMergedAsync!(composed(plan));
      assert.equal(f.purposes.filter((purpose) => purpose === undefined).length, 1, "only the early read was a full one");
      await deps.sweepLight!(BOOT);
      assert.deepEqual(f.viewsSources(), ["tick_read"]);
      assert.equal(f.ownReads(), 0, "the boot pass read no list of its own");
      f.clock.ms += MAX_AGE_MS + 1;
      await deps.sweepLight!(BOOT);
      assert.deepEqual(f.viewsSources(), ["tick_read", "own_read"], "positive control: an expired read is not served");
      assert.equal(f.ownReads(), 1);
    }), 0);
  } finally { f.cleanup(); }
});

test("W1-T18559 criterion 3: the merged set and the status file come from the read for the tick's own plan", async () => {
  const f = fixture();
  let statusAtDispatchRead: boolean | undefined;
  f.answers[0] = async (plan, n) => withFacts(f.generation(plan, n), { projection: [merged("PUBLIC-EARLY")] });
  f.answers[1] = async (plan, n) => {
    statusAtDispatchRead = f.hasStatus();
    return withFacts(f.generation(plan, n), { projection: [merged("PRIVATE")] });
  };
  try {
    assert.equal(await f.run(async (plan, deps) => {
      const isMerged = await deps.refreshMergedAsync!(composed(plan));
      assert.equal(isMerged("PRIVATE"), true);
      assert.equal(isMerged("PUBLIC-EARLY"), false, "the early read decides nothing for dispatch");
      assert.deepEqual(Object.keys(f.status()), ["PRIVATE"]);
      assert.equal(statusAtDispatchRead, false, "no status file without the private tasks was written before it");
    }), 0);
  } finally { f.cleanup(); }
});

test("W1-T18559 criterion 4: a stale, failed or listless early read leaves the first tick its one full read", async () => {
  for (const kind of ["stale", "failed", "open_list_failed"] as const) {
    const f = fixture();
    if (kind === "failed") f.answers[0] = async () => { throw new Error("fixture early read failure"); };
    if (kind === "open_list_failed") {
      f.answers[0] = async (plan, n) => withFacts(f.generation(plan, n), { openPrError: "fixture open list failure" });
    }
    try {
      assert.equal(await f.run(async (plan, deps) => {
        const tickPlan = composed(plan);
        f.clock.ms += kind === "stale" ? MAX_AGE_MS + 1 : 10_000;
        await deps.refreshMergedAsync!(tickPlan);
        assert.deepEqual(f.purposes, [undefined, undefined], `${kind}: one new full read`);
        assert.equal(f.reads[1], tickPlan);
        assert.deepEqual(f.firstTickRows().map((row) => [row.source, "early_published" in row]), [["plan_changed", false]], kind);
      }), 0);
    } finally { f.cleanup(); }
  }
});

test("W1-T18559 criterion 5: the first tick's row says the early read was published, with the time of both parts", async () => {
  const f = fixture();
  f.answers[1] = async (plan, n) => { f.clock.ms += 7_000; return f.generation(plan, n); };
  try {
    assert.equal(await f.run(async (plan, deps) => {
      await deps.refreshMergedAsync!(composed(plan));
      await deps.refreshMergedAsync!(composed(plan));
      const [row, ...more] = f.firstTickRows();
      assert.equal(more.length, 0, "one row for each start");
      assert.equal(row?.source, "plan_changed");
      assert.equal(row?.early_published, true);
      assert.equal(row?.first_tick_read_ms, 7_000, "the dispatch read's time is in it");
    }), 0);
  } finally { f.cleanup(); }
});
