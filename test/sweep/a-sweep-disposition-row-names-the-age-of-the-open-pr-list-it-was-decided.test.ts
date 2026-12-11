import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { readLedgerLines } from "#src/lib/status.js";
import { createTickReadProducer, openPrListReadStart, type TickReadFacts } from "#src/lib/tick-read-worker.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { buildSweepHook, buildSweepLightHook } from "#test/helpers/run-task-test.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const NOW = Date.UTC(2026, 9, 10, 15, 0);
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString();
const HEAD = "2b739554aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function pr(): OpenPrView {
  return {
    prNumber: 10001, prUrl: "https://github.com/o/r/pull/10001", taskId: "W1-T10001",
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: minutesAgo(5), createdAt: minutesAgo(30), headSha: HEAD, autoMergeArmed: false,
  };
}

async function disposedRow(over: Partial<SweepDeps>): Promise<Record<string, unknown>> {
  const p = pr();
  const { path } = writeLedger([{ ts: minutesAgo(10), run_id: "REVIEW-10001", task_id: p.taskId, step: "review.posted",
    pr_url: p.prUrl, head_sha: HEAD, capped: false, plan_only: false }]);
  const deps: SweepDeps = {
    arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: () => {},
    readLiveStateAtAct: () => ({ ok: true, state: "OPEN", headSha: HEAD }),
    readLedgerUnion: () => ({ complete: false, lines: [] }),
    ledgerPath: path, runId: "DAEMON-T15341", now: () => NOW, ...over,
  };
  await runSweep([p], deps, DEFAULT_SWEEP_POLICY);
  const row = readLedgerLines(path).find((r) => r.step === "sweep.disposed");
  assert.ok(row, "a disposed row was written");
  return row;
}

test("W1-T15341 criterion 1: a disposition row names the age of the list it was decided from", async () => {
  const row = await disposedRow({ listReadStartedAtMs: NOW - 120_000, snapshotPublishedAtMs: NOW - 90_000 });
  assert.equal(row.list_age_ms, 120_000);
  assert.equal(row.snapshot_age_ms, 90_000);
  assert.notEqual(row.list_age_ms, row.snapshot_age_ms);
});

test("W1-T15341 criterion 2: a disposition row with no list read start writes a null list_age_ms", async () => {
  const row = await disposedRow({ snapshotPublishedAtMs: NOW - 90_000 });
  assert.equal(row.list_age_ms, null);
  assert.equal(row.snapshot_age_ms, 90_000);
});

test("W1-T15341 criterion 3: list_age_ms exceeds snapshot_age_ms by the list-read-to-publish gap", async () => {
  const listStart = NOW - 150_000;
  const published = NOW - 100_000;
  const row = await disposedRow({ listReadStartedAtMs: listStart, snapshotPublishedAtMs: published });
  assert.equal(Number(row.list_age_ms) - Number(row.snapshot_age_ms), published - listStart);
});

// ── the production passes ─────────────────────────────────────────────────────────────────────────

const EMPTY_PLAN = { tasks: [], byId: new Map() };

/** A throwaway root with every `gh` read answered `[]`. */
function passRoot(t: TestContext): { root: string; ledgerPath: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15341-`));
  mkdirSync(join(root, "state"));
  const shim = ghShim([{ when: "", stdout: "[]" }], { kind: "t15341-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  t.after(() => {
    process.env.PATH = oldPath;
    rmSync(shim.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  return { root, ledgerPath: join(root, "state", "ledger.ndjson") };
}

const waitingPr = (): OpenPrView => ({ ...pr(), reviewState: "none", checksState: "pending",
  lastActivityAt: new Date().toISOString(), createdAt: new Date().toISOString() });

function tickFacts(over: Record<string, unknown>): TickReadFacts & { servedPublishedAtMs: number } {
  return { plan: EMPTY_PLAN, openPrViews: [waitingPr()], openPrRows: [], projection: [], creditUpdates: [], creditCandidates: [],
    escalationCandidates: [], boardItems: [], staleGateWorkflowsByPr: new Map(), behindMainByPr: new Map(),
    baseChangedFilesByPr: new Map(), mergedFixPrNumbers: [], postFixCiFailuresByPr: new Map(), closedPrs: [],
    ...over } as unknown as TickReadFacts & { servedPublishedAtMs: number };
}

async function fullPassRow(t: TestContext, over: Record<string, unknown>): Promise<Record<string, unknown>> {
  const { root, ledgerPath } = passRoot(t);
  const hook = buildSweepHook("o", "r", { root, claudeBin: "/bin/true" } as Config, ledgerPath, "DAEMON-T15341", EMPTY_PLAN, () => {},
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    undefined, undefined, async () => tickFacts(over));
  await hook();
  const row = readLedgerLines(ledgerPath).find((r) => r.step === "sweep.disposed" && r.pr_number === 10001);
  assert.ok(row, "the full pass wrote the PR's row");
  return row;
}

test("W1-T15341 criterion 1: the daemon's full pass ages its rows from the served tick read's own list read start", async (t) => {
  const published = Date.now() - 600_000;
  const row = await fullPassRow(t, { servedPublishedAtMs: published, readStageMs: { before_open_pr_list: 240_000 } });
  // Both ages are read at one write, so their difference is the gap between the two clocks, give or take that write.
  const gap = Number(row.snapshot_age_ms) - Number(row.list_age_ms);
  assert.ok(Math.abs(gap - 240_000) < 1_000, JSON.stringify({ snapshot: row.snapshot_age_ms, list: row.list_age_ms }));
  const unstamped = await fullPassRow(t, { servedPublishedAtMs: published });
  assert.equal(unstamped.list_age_ms, null, "a tick read that names no list read start is never given its publish time");
});

test("W1-T15341 criterion 1: the daemon's light pass ages its rows from the list it decided from", async (t) => {
  const { root, ledgerPath } = passRoot(t);
  const served = Object.assign(Promise.resolve([waitingPr()]), { servedReadStartedAtMs: Date.now() - 180_000 });
  const hook = buildSweepLightHook("o", "r", { root } as never, ledgerPath, "LIGHT-T15341", EMPTY_PLAN, () => {}, undefined,
    () => false, () => EMPTY_PLAN, undefined, undefined, {
      openPrViews: () => served, readCompare: async () => ({ ahead_by: 0, files: [] }),
    });
  await hook({ reviewOnly: true, scope: "idle" });
  const row = readLedgerLines(ledgerPath).find((r) => r.step === "sweep.disposed" && r.pr_number === 10001);
  assert.ok(row, "the light pass wrote the PR's row");
  const age = Number(row.list_age_ms);
  assert.ok(age >= 180_000 && age < 240_000, `list_age_ms ${String(row.list_age_ms)}`);
});

test("W1-T15341 criterion 1: the tick read stamps the open-PR list's own read start", async (t) => {
  const { root, ledgerPath } = passRoot(t);
  const planYaml = "- {id: A, title: a, repo: r, type: implement, files: [src/a.ts], depends_on: [], status: queued}\n";
  writeFileSync(join(root, "tasks.yaml"), planYaml);
  writeFileSync(ledgerPath, "");
  let listReadAtMs: number | undefined;
  const produce = createTickReadProducer({ owner: "o", repo: "r", config: { root, claudeBin: process.execPath }, ledgerPath, checkoutRoot: root } as never, {
    fetchAsync: async (args) => {
      if (args.join(" ").includes("state=open")) listReadAtMs ??= Date.now();
      return [];
    },
  });
  const before = Date.now();
  const facts = await produce({ plan: loadPlanFromYaml(planYaml, "tasks.yaml") });
  const stamped = openPrListReadStart(before, facts.readStageMs);
  assert.ok(listReadAtMs !== undefined, "the control saw the list read");
  assert.ok(stamped !== undefined && stamped >= before && stamped <= listReadAtMs && stamped > listReadAtMs - 1_000,
    `${before} <= ${stamped} <= ${listReadAtMs}`);
  assert.ok(facts.readStageMs.open_pr_reads !== undefined, "the list read keeps its own stage");
  const reselection = await produce({ plan: loadPlanFromYaml(planYaml, "tasks.yaml"), purpose: "catalog-reselection" });
  assert.equal(openPrListReadStart(before, reselection.readStageMs), undefined, "a read that skips the list names no list read start");
});
