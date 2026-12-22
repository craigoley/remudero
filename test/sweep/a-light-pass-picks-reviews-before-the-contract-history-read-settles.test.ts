/**
 * W1-T17738 — a light pass read the contract-refresh history before its later review batch and its ready batches, though
 * only a blocked-fixable head uses the answer. Reviews and merges now start on the refresh decisions alone; the other
 * heads' batch still waits, and the pass's timing row names how long the read took.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSweepLightHook, type SweepCommandHost } from "#src/cli/commands/sweep.js";
import { createReadyPrCompareReader } from "#src/lib/light-pass-compare.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";

type Row = Record<string, unknown>;

function pr(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    headSha: `head-${prNumber}`, headRefName: `run-W1-T${prNumber}-1`, lastActivityAt: new Date().toISOString(),
    reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, mergeState: "clean",
    changedFiles: ["src/subject.ts"], ...over };
}

/** The composition root's helpers a light pass calls. The order of its batches, the subject here, is not among them. */
const host = {
  repoRoot: process.cwd(),
  createPlanFilingClassificationTelemetry: () => () => {}, fixRungAllowedBesideInFlight: () => true,
  inFlightTaskIdsFrom: () => [], blockedFixableIsRequeueOnly: () => false, reviewOnlyLightPassDeps: () => ({}),
  lightPassActionable: (d: string) => ["post-review", "mergeable", "blocked-fixable"].includes(d),
  createLightPassCompareReader: createReadyPrCompareReader,
  handedOffHeadRiskJudge: () => undefined, codeScanningJudgeDeps: () => ({}),
} as unknown as SweepCommandHost;

/** A pass over `prs` whose contract-history read stays open until `release` is called. */
function heldPass(prs: OpenPrView[], contractFailure?: Error, effectsLogFailure?: Error) {
  const root = mkdtempSync(join(tmpdir(), "rmd-t17738-"));
  const shim = ghShim([{ when: "", stdout: "[]" }]);
  const env = { PATH: `${shim.dir}:${process.env.PATH}`, RMD_GH_CACHE_HOME: join(root, "gh-cache"),
    RMD_GH_TRANSPORT_FLOOR: "advisory", RMD_GH_SHARED_READ_GAP_MS: "0" };
  const saved = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const rows: Row[] = prs.filter((p) => p.reviewState === "success").map((p) => ({ step: "review.posted", task_id: p.taskId,
    pr_url: p.prUrl, head_sha: p.headSha, state: "success", capped: false, plan_only: false }));
  const logs: Row[] = [];
  const acted: string[] = [];
  let release!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reading = new Promise<void>((resolve) => { entered = resolve; });
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "T17738", readLedger: () => rows,
    log: (step, extra) => {
      if (effectsLogFailure && step === "sweep.head_contract_refresh.unreadable") throw effectsLogFailure;
      logs.push({ step, ...extra });
    },
    appendLine: (_path, row) => { rows.push(row); }, readLedgerUnion: () => ({ complete: true, lines: rows }),
    readHeadContractRefreshHistory: async () => {
      entered(); await gate;
      if (contractFailure) throw contractFailure;
      return { complete: true, lines: rows };
    },
    readActiveWorkerCount: () => 0, close: () => assert.fail("unexpected close"), escalate: () => {},
    arm: (p) => { acted.push(`merge ${p.prNumber}`); return "armed"; },
    postReview: (p) => { acted.push(`review ${p.prNumber}`); },
    dispatchFix: (p) => { acted.push(`fix ${p.prNumber}`); },
    readMainTip: async () => "main-1", readLiveState: (p) => ({ ok: true, state: "OPEN", headSha: p.headSha }),
    rereadPrAtAct: async (p) => p, readActionsStatusSummary: async () => ({ components: [], incidents: [] }),
    readBranchProtectionStrict: async () => false, updateBranch: () => "updated",
  };
  const pass = buildSweepLightHook(host, "o", "r", { root } as never, effects.ledgerPath, "T17738", { tasks: [], byId: new Map() } as never,
    (step, extra) => { logs.push({ step, ...extra }); }, undefined, undefined, undefined, undefined, undefined, {
      openPrViews: async () => prs, effects: () => effects, readCompare: async () => ({ ahead_by: 0, files: [] }),
    })();
  /** Waits for `done`, or for a bound long enough that a pass blocked on the read is not mistaken for a slow one. */
  const until = async (done: () => boolean): Promise<void> => {
    for (let i = 0; i < 300 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const finish = async (): Promise<void> => {
    release();
    await pass;
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    rmSync(shim.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  };
  return { acted, logs, reading, release, pass, until, finish };
}

test("W1-T17738 criterion 1: a review starts and a reviewed head merges while the contract history is still being read", { timeout: 30_000 }, async () => {
  // An armed head without a review joins the later review batch, not the early one.
  const f = heldPass([pr(1773811, { autoMergeArmed: true }), pr(1773812, { reviewState: "success" }),
    pr(1773813, { checksState: "red", failedChecks: ["ci"] } as Partial<OpenPrView>)]);
  let whileHeld: string[];
  try {
    await f.reading;
    await f.until(() => f.acted.length === 2);
    whileHeld = [...f.acted].sort();
  } finally { await f.finish(); }
  assert.deepEqual(f.logs.filter((row) => row.step === "sweep_light.error"), []);
  assert.deepEqual(whileHeld, ["merge 1773812", "review 1773811"]);
});

test("W1-T17738 criterion 2: a red head's batch still waits for the contract history", { timeout: 30_000 }, async () => {
  const red = pr(1773821, { checksState: "red", failedChecks: ["ci"] } as Partial<OpenPrView>);
  const f = heldPass([red, pr(1773822, { autoMergeArmed: true })]);
  let whileHeld: string[];
  try {
    await f.reading;
    await f.until(() => f.acted.includes("review 1773822"));
    // The review batch has acted; a red batch that did not wait would act in these turns too.
    for (let i = 0; i < 50; i++) await new Promise((resolve) => setTimeout(resolve, 10));
    whileHeld = [...f.acted];
    f.release();
    await f.pass;
  } finally { await f.finish(); }
  assert.deepEqual(whileHeld, ["review 1773822"]);
  assert.deepEqual(f.acted, ["review 1773822", "fix 1773821"]);
});

test("W1-T17738 criterion 3: the pass's timing row names how long the contract history took", { timeout: 30_000 }, async () => {
  const f = heldPass([pr(1773831, { checksState: "red", failedChecks: ["ci"] } as Partial<OpenPrView>)]);
  try {
    await f.reading;
    await new Promise((resolve) => setTimeout(resolve, 60));
  } finally { await f.finish(); }
  const [row] = f.logs.filter((entry) => entry.step === "sweep_light.pre_review_timing");
  assert.ok(row);
  assert.ok((row.phase_ms as Record<string, number>).head_contract_refresh! >= 50, JSON.stringify(row.phase_ms));
});

test("W1-T17738: a pass with no head that uses the contract history does not read it, and names zero", { timeout: 30_000 }, async () => {
  const f = heldPass([pr(1773861, { reviewState: "success" })]);
  let read = false;
  void f.reading.then(() => { read = true; });
  try {
    await f.until(() => f.logs.some((row) => row.step === "sweep_light.pre_review_timing"));
  } finally { await f.finish(); }
  assert.deepEqual(f.acted, ["merge 1773861"]);
  assert.equal(read, false, "a read nobody waits for would end after the timing row that names it");
  const row = f.logs.find((entry) => entry.step === "sweep_light.pre_review_timing");
  assert.equal((row?.phase_ms as Record<string, number>).head_contract_refresh, 0);
});

test("W1-T17738: a failed contract history read records the error reason", { timeout: 30_000 }, async () => {
  const f = heldPass([
    pr(1773841, { checksState: "red", failedChecks: ["ci"] } as Partial<OpenPrView>),
    pr(1773842, { autoMergeArmed: true }),
  ], new Error("history unavailable"));
  try {
    await f.reading;
  } finally { await f.finish(); }
  assert.ok(f.logs.some((row) => row.step === "sweep.head_contract_refresh.unreadable" &&
    String(row.reason).includes("history unavailable")), JSON.stringify(f.logs));
});

test("W1-T17738: a contract refresh that rejects is logged, and the review beside it still starts", { timeout: 30_000 }, async () => {
  // The refresh records its own failed read. It rejects only when that record cannot be written.
  const f = heldPass([
    pr(1773851, { checksState: "red", failedChecks: ["ci"] } as Partial<OpenPrView>),
    pr(1773852, { autoMergeArmed: true }),
  ], new Error("history unavailable"), new Error("the ledger is full"));
  try {
    await f.reading;
  } finally { await f.finish(); }
  const unreadable = f.logs.filter((row) => row.step === "sweep_light.head_contract_refresh.unreadable");
  assert.deepEqual(unreadable.map((row) => row.error), ["the ledger is full"], JSON.stringify(f.logs));
  assert.deepEqual(f.acted, ["review 1773852"], "the red head's batch does not run on an answer nobody has");
});
