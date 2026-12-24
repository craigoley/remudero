import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { SweepCommandHost } from "#src/cli/commands/sweep.js";
import type { Config } from "#src/lib/config.js";
import { runDaemon, type DaemonDeps, type DaemonFreshness, type ReviewAdmissionGate } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD } from "#src/lib/deploy-judge.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import type { GitHub } from "#src/lib/status.js";
import { trackInboxDraftBatch } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// Avoid the argv module's checkout discovery: these fixtures do not need a git executable.
const savedArgv = [...process.argv];
process.argv.push("--repo-root", REPO_ROOT);
const { buildSweepHook, INBOX_DRAFT_BATCH_MIN_GAP_MS: GAP } = await import("#src/cli/commands/sweep.js");
process.argv.splice(0, process.argv.length, ...savedArgv);

type Row = { step: string } & Record<string, unknown>;
const WAITING = "a due restart is waiting, and a draft batch would hold it longer";
const skips = (rows: Row[]): Row[] => rows.filter((row) => row.step === "inbox.draft_batch.skipped");

/** The daemon's real pass hook over a board it cannot read, so each pass goes straight on to its draft rung. */
function passes(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18194-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows: Row[] = [];
  const batches: Array<() => void> = [];
  const log = (step: string, extra: Record<string, unknown> = {}): void => { rows.push({ step, ...extra }); };
  const named: Record<string, unknown> = {
    buildInboxDraftHook: () => () => new Promise<void>((settle) => { batches.push(settle); }),
    inFlightTaskIdsFrom: () => [], sweepPostFixReverification: async () => ({ results: [], total: 0, redriven: 0 }),
  };
  const host = new Proxy(named, { get: (own, name: string) => own[name] ?? (() => () => undefined) }) as unknown as SweepCommandHost;
  const plan: Plan = { tasks: [], byId: new Map() };
  const hook = buildSweepHook(host, "acme", "fixture", { root, claudeBin: "/bin/true" } as Config, join(root, "state", "ledger.ndjson"),
    "T18194", plan, log, undefined, {} as GitHub, undefined, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    async () => ({ openPrError: "snapshot unavailable" }) as never);
  return { root, rows, log, batches, hook };
}

const gate = (waiting: boolean): ReviewAdmissionGate => Object.assign(() => true, { restartWaiting: () => waiting });
const settled = (): Promise<void> => new Promise((done) => setImmediate(done));

/** A daemon whose handover another draft batch makes unsafe, running the real hook, until it has made three decisions and
 *  a pass has started and ended after them. */
async function daemon(t: TestContext, options: { changes: number; minLifetimeMs?: number }) {
  const f = passes(t);
  const planPath = join(f.root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const newSha = "b".repeat(40);
  const stale: DaemonFreshness = { stale: true, oldSha: "a".repeat(40), newSha,
    changes: Array.from({ length: options.changes }, (_, index) => ({ sha: index === 0 ? newSha : String(index).padStart(40, "e"),
      subject: "fix: refresh", files: ["src/lib/daemon.ts"] })) };
  let end!: () => void;
  const other = trackInboxDraftBatch(() => new Promise<void>((resolve) => { end = resolve; }));
  const decisions = (): Row[] => f.rows.filter((row) => row.step === "daemon.freshness_decision");
  let judged = 0;
  let stop = false;
  const run = runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(), loadedCodeSha: "a".repeat(40), refreshMerged: () => () => false,
    checkStop: () => (stop ? "cleanup" : undefined), checkFreshness: () => stale, readLedgerLines: () => [],
    sleep: async () => { await delay(1); }, runOne: async () => assert.fail("the empty plan cannot dispatch"),
    handoff: { enabled: () => true, headroom: () => ({ ok: true, detail: "fixture: 8 GiB free" }), begin: async () => undefined },
    sweep: async (admission) => {
      if (decisions().length < 3) return;
      await f.hook(admission);
      judged++;
    },
    log: f.log,
  } as DaemonDeps, { pollIntervalMs: 5, freshnessMinLifetimeMs: options.minLifetimeMs ?? 0, sweepWallClockBoundMs: 5_000 });
  try {
    for (let i = 0; i < 2_000 && judged === 0; i++) await delay(2);
  } finally {
    stop = true;
    end();
    for (const settle of f.batches) settle();
    await other;
    await run;
  }
  assert.ok(judged > 0, "a pass ran after the decisions");
  assert.deepEqual([...new Set(decisions().map((row) => row.action))], ["defer"], "every decision deferred");
  return { ...f, decision: decisions()[2]! };
}

test("W1-T18194 criterion 1: a pass that ends while a due restart is deferred starts no draft batch, and its row says why", async (t) => {
  const { batches, rows, decision } = await daemon(t, { changes: DEPLOY_RESTART_SCORE_THRESHOLD.value });
  assert.match(String(decision.reason), /no safe handover: inbox_draft in flight/);
  assert.ok(Number(decision.pressure) >= Number(decision.score_limit), "the restart is due");
  assert.equal(batches.length, 0);
  assert.equal(skips(rows)[0]?.reason, WAITING);
});

test("W1-T18194 criterion 2: the hold ends after one draft gap, so a restart that cannot happen does not stop drafts", async (t) => {
  const f = passes(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T06:03:06.000Z") });
  await f.hook(gate(true));
  t.mock.timers.tick(GAP - 1);
  await f.hook(gate(true));
  assert.equal(f.batches.length, 0, "held for the whole gap");
  assert.deepEqual(skips(f.rows).map((row) => [row.reason, row.held_ms]), [[WAITING, 0], [WAITING, GAP - 1]]);
  t.mock.timers.tick(1);
  await f.hook(gate(true));
  assert.equal(f.batches.length, 1, "then one batch starts, with the restart still waiting");
  f.batches[0]!();
  await settled();
  t.mock.timers.tick(GAP);
  await f.hook(gate(true));
  assert.equal(f.batches.length, 1, "and the next due batch is held afresh");
  assert.equal(skips(f.rows).at(-1)?.held_ms, 0);
  await f.hook(gate(false));
  assert.equal(f.batches.length, 2, "a restart no longer wanted ends the hold at once");
  f.batches[1]!();
});

test("W1-T18194 criterion 3: invariant:running-batch-finishes — a batch already running is not stopped by a waiting restart", async (t) => {
  const f = passes(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2026-12-23T06:03:06.000Z") });
  await f.hook(gate(false));
  assert.equal(f.batches.length, 1, "positive control: a batch runs");
  t.mock.timers.tick(GAP);
  await f.hook(gate(true));
  assert.deepEqual(skips(f.rows).map((row) => row.reason), ["the previous draft batch is still running"], "it is left running");
  f.batches[0]!();
  await settled();
  assert.equal(f.rows.some((row) => row.step === "inbox.draft_rung.error"), false, "and ends by itself");
});

test("W1-T18194 criterion 4: a deferral below the restart threshold, or inside the minimum lifetime, starts batches as before", async (t) => {
  const below = await daemon(t, { changes: 1 });
  assert.ok(Number(below.decision.pressure) < Number(below.decision.score_limit));
  assert.deepEqual([below.batches.length, skips(below.rows).length], [1, 0]);
  const young = await daemon(t, { changes: DEPLOY_RESTART_SCORE_THRESHOLD.value, minLifetimeMs: 3_600_000 });
  assert.ok(Number(young.decision.pressure) >= Number(young.decision.score_limit));
  assert.deepEqual([young.batches.length, skips(young.rows).length], [1, 0]);
});
