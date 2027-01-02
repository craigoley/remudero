import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import type { Config } from "#src/lib/config.js";
import { runDaemon, type DaemonDeps, type DaemonFreshness } from "#src/lib/daemon.js";
import { DEPLOY_RESTART_SCORE_THRESHOLD } from "#src/lib/deploy-judge.js";
import { resetMemoryAdmissionStateForTests, waitingStarts, type AdmissionPorts } from "#src/lib/host-memory-admission.js";
import { resetShadowMemoryStateForTests, type HostMemoryBudgetPolicy } from "#src/lib/host-memory-shadow.js";
import type { ReadingEntry } from "#src/lib/host-memory-ledger.js";
import { inboxDraftExampleFragmentYaml, type Proposal } from "#src/lib/inbox.js";
import { loadPlan } from "#src/lib/plan.js";
import { giveUpWaitingInboxDrafts, trackInboxDraftBatch, waitAsInboxDraft } from "#src/lib/sweep.js";
import { spawnWorker, type WorkerResult } from "#src/lib/worker.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { draftProposalBatch } from "#test/helpers/run-task-test.js";

// On 2027-01-02 one draft batch held a due daemon restart for over an hour. None of its drafts was running: each waited
// for memory, for about 40 minutes at a time.

type Row = { step: string } & Record<string, unknown>;
const aborted = (signal: AbortSignal): Promise<void> => new Promise((end) => { signal.addEventListener("abort", () => end(), { once: true }); });

/** A daemon with a newer commit on main and one draft batch, run until it exits or has made `decisions` decisions. */
async function daemon(t: TestContext, options: { changes?: number; minLifetimeMs?: number; decisions: number; onDecision?: (count: number) => void }) {
  const { dir: root } = ownedFixtureDir(t, "draft-gives-way");
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, "[]\n");
  const rows: Row[] = [];
  const newSha = "b".repeat(40);
  const stale: DaemonFreshness = { stale: true, oldSha: "a".repeat(40), newSha,
    changes: Array.from({ length: options.changes ?? DEPLOY_RESTART_SCORE_THRESHOLD.value }, (_, index) => ({
      sha: index === 0 ? newSha : String(index).padStart(40, "e"), subject: "fix: refresh", files: ["src/lib/daemon.ts"] })) };
  const decisions = (): Row[] => rows.filter((row) => row.step === "daemon.freshness_decision");
  await runDaemon(loadPlan(planPath), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(), loadedCodeSha: "a".repeat(40), refreshMerged: () => () => false,
    checkStop: () => (decisions().length >= options.decisions ? "enough decisions" : undefined),
    checkFreshness: () => stale, readLedgerLines: () => [], sleep: async () => { await delay(2); },
    runOne: async () => assert.fail("the empty plan cannot dispatch"),
    handoff: { enabled: () => true, headroom: () => ({ ok: true, detail: "fixture: 8 GiB free" }), begin: async () => undefined },
    sweep: async () => {},
    log: (step: string, extra: Record<string, unknown> = {}) => {
      rows.push({ step, ...extra });
      if (step === "daemon.freshness_decision") options.onDecision?.(decisions().length);
    },
  } as DaemonDeps, { pollIntervalMs: 5, freshnessMinLifetimeMs: options.minLifetimeMs ?? 0, freshnessQuietWindowMs: 0, sweepWallClockBoundMs: 5_000 });
  return { decisions: decisions(), actions: [...new Set(decisions().map((row) => row.action))] };
}

test("a due restart ends the memory wait of a draft that has not started, and then happens", async (t) => {
  let givenUp = false;
  const batch = trackInboxDraftBatch(() => waitAsInboxDraft(undefined, async (signal) => { await aborted(signal); givenUp = true; }));
  await delay(2);
  const seen = await daemon(t, { decisions: 200 });
  assert.equal(givenUp, true);
  await batch;
  assert.match(String(seen.decisions[0]?.reason), /no safe handover: inbox_draft in flight/, "positive control: the batch held the restart");
  assert.equal(seen.decisions[0]?.waiting_drafts_given_up, 1, "the decision row says how many gave up their place");
  assert.equal(seen.decisions.at(-1)?.action, "restart");
});

test("a due restart leaves a draft that already runs, or that began to wait later, alone", async (t) => {
  let end!: () => void;
  const stop = new AbortController();
  let later: Promise<void> | undefined;
  const batch = trackInboxDraftBatch(() => new Promise<void>((resolve) => { end = resolve; }));
  const seen = await daemon(t, { decisions: 8, onDecision: (count) => {
    if (count === 3) later = waitAsInboxDraft(stop.signal, aborted);
  } });
  assert.ok(later, "positive control: a draft began to wait after the restart was due");
  stop.abort();
  end();
  await Promise.all([batch, later]);
  assert.deepEqual(seen.actions, ["defer"], "the restart waits for it, as before");
  assert.ok(seen.decisions.every((row) => !Object.hasOwn(row, "waiting_drafts_given_up")));
});

test("a draft keeps its place while a restart is below its threshold or inside the minimum daemon lifetime", async (t) => {
  for (const options of [{ changes: 1 }, { minLifetimeMs: 3_600_000 }]) {
    const stop = new AbortController();
    let givenUp = false;
    const batch = trackInboxDraftBatch(() => waitAsInboxDraft(stop.signal, async (signal) => { givenUp = (await aborted(signal), !stop.signal.aborted); }));
    await delay(2);
    const seen = await daemon(t, { ...options, decisions: 4 });
    assert.deepEqual(seen.actions, ["defer"]);
    stop.abort();
    await batch;
    assert.equal(givenUp, false, "only its own caller ended the wait");
  }
});

test("a draft that began to wait after the restart became due keeps its place", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000 });
  const stop = new AbortController();
  const ended: string[] = [];
  const wait = (name: string) => waitAsInboxDraft(stop.signal, async (signal) => { await aborted(signal); ended.push(name); });
  const before = wait("before");
  t.mock.timers.setTime(2_000);
  const after = wait("after");
  assert.equal(giveUpWaitingInboxDrafts(2_000), 1);
  await before;
  assert.deepEqual(ended, ["before"]);
  assert.equal(giveUpWaitingInboxDrafts(2_000), 0, "a wait that has ended is not counted again");
  stop.abort();
  await after;
  assert.equal(giveUpWaitingInboxDrafts(Number.MAX_SAFE_INTEGER), 0, "and nothing is left behind");
});

const MIB = 1024 * 1024;
const POLICY: HostMemoryBudgetPolicy = {
  mode: "enforce", hostReserveMib: 2048, containerReserveMib: 1024, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10,
  psiFullAvg10Max: 2, serveColdStartReserveMib: 7680, uncertaintyMarginMib: 256, daemonGrowthUnmeasuredMib: 1024,
  daemonGrowthMinSamples: 6, staleReadingMs: 600_000,
};

/** The real admission on a host with too little free memory for one more start. */
function fullHost(): Partial<AdmissionPorts> {
  resetShadowMemoryStateForTests();
  resetMemoryAdmissionStateForTests();
  const files: Record<string, string> = {
    "/proc/meminfo": `MemAvailable: ${2500 * 1024} kB\n`, "/proc/vmstat": "pswpin 100\n",
    "/proc/pressure/memory": "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
    "/sys/fs/cgroup/memory.current": `${2000 * MIB}\n`, "/sys/fs/cgroup/memory.max": `${12_000 * MIB}\n`,
    "/sys/fs/cgroup/memory.swap.current": "0\n", "/sys/fs/cgroup/memory.stat": "anon 1\nfile 1\n",
    "/sys/fs/cgroup/memory.events": "low 0\nhigh 0\nmax 0\noom 0\noom_kill 0\n", "/proc/777/status": "VmHWM:\t 1048576 kB\nVmRSS:\t 1048576 kB\n",
  };
  const other: ReadingEntry = { id: "other", owner: "state2@c1", workerClass: "implement", estimateMib: 900, estimateSource: { kind: "measured", samples: 30 },
    status: "owned", ageMs: 1000, sinceVerifiedMs: 1000, walkComplete: true, path: "/ledger/other.json" };
  return {
    readFile: (path) => files[path] ?? (() => { throw Object.assign(new Error(`ENOENT: ${path}`), { code: "ENOENT" }); })(),
    readTail: () => `${JSON.stringify({ ts: new Date(Date.now() - 3_600_000).toISOString(), step: "x" })}\n`,
    readLedger: () => ({ state: "present", scope: "host", dir: "/ledger", entries: [other], reservedMib: 900,
      counts: { live: 1, uncertain: 0, incompleteWalk: 0, localScope: 0, unreadable: 0 } }),
    policy: () => POLICY, write: () => undefined, stderr: () => undefined, instance: () => "state2", daemonPid: () => 777,
    listStateDir: () => [], estimate: () => 900, enforceHere: () => true, random: () => 0.5, withLock: (action) => action(),
    readReviewDemand: () => ({ state: "present", rows: [], unreadableRows: 0 }),
    openReservation: () => assert.fail("a start that never fits reserves nothing"),
    sleep: (_ms, signal) => new Promise((end) => { signal?.addEventListener("abort", () => end(), { once: true }); }),
  };
}

const proposal: Proposal = { id: "P-waits", summary: "a draft that waits for memory", evidenceAnchors: [] };

/** The real batch function over a small checkout. */
function batchOver(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "draft-batch");
  const { clone } = originWithClone(join(root, "clone"), { scope: t,
    seed: { "plan/tasks.yaml": inboxDraftExampleFragmentYaml().replace("NEW-1", "W1-T1") } });
  mkdirSync(join(root, "repos"), { recursive: true });
  symlinkSync(clone.dir, join(root, "repos", "remudero"), "dir");
  const config = { root, claudeBin: "/bin/true", installRoot: REPO_ROOT, dailyCapUsd: 25 } as Config;
  return (spawn: typeof spawnWorker, log: (step: string, extra?: Record<string, unknown>) => void = () => {}) =>
    draftProposalBatch([proposal], config, "acme", "remudero", "DRAFT-WAITS", log, spawn);
}

test("a draft given up in the real memory queue starts no worker and stays due", async (t) => {
  const ports = fullHost();
  t.after(resetMemoryAdmissionStateForTests);
  const run = batchOver(t)((async (args) => spawnWorker({ ...args, memoryShadow: ports })) as typeof spawnWorker);
  for (let i = 0; i < 2_000 && waitingStarts().length === 0; i++) await delay(5);
  assert.equal(waitingStarts().length, 1, "positive control: the draft waits for memory");
  await delay(2);
  assert.equal(giveUpWaitingInboxDrafts(Date.now()), 1);
  const [outcome] = await run;
  assert.equal(outcome?.ok, false);
  assert.deepEqual(outcome?.ok === false && outcome.refused, { matched: "worker.not_started:admission-abandoned" }, "a refusal keys no attempt, so the proposal is due again");
  assert.equal(waitingStarts().length, 0);
});

test("a redraft keeps its place, because its earlier answer is already paid for", async (t) => {
  const waits: boolean[] = [];
  // A fragment that breaks a lint rule, so the rung asks for a redraft.
  const dirty = `=== FRAGMENT START ===\n${inboxDraftExampleFragmentYaml().replace(/proof: .*/g, 'proof: "prose that names no check"')}\n=== FRAGMENT END ===\nSTAMP: draft a task`;
  const answer: WorkerResult = { sessionId: "draft", costUsd: 0, numTurns: 1, text: dirty, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", routedModel: "test", effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
  await batchOver(t)((async (args) => { waits.push(args.admitWorkerMemory !== undefined); return answer; }) as typeof spawnWorker);
  assert.ok(waits.length >= 2, "positive control: the rung asked for a redraft");
  assert.deepEqual([waits[0], new Set(waits.slice(1))], [true, new Set([false])]);
});
