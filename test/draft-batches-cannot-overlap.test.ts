// W1-T2569: two draft batches ran concurrently and the later one's write reverted the earlier
// one's, so the same proposals were redrafted forever at ~$8/spawn.
//
// THE MECHANISM IS ONE LAYER BELOW THE OVERLAP. `DEFAULT_SWEEP_WALL_CLOCK_BOUND_MS` (559_000,
// lib/daemon.ts) stops AWAITING `deps.sweep()` at 9.3 minutes and does NOT CANCEL it. A draft
// batch is 3 sequential drafts at a measured 316s median — ~948s end to end — so it is un-awaited
// EVERY time, keeps running detached, and the next loop iteration starts a fresh sweep carrying a
// fresh batch that reads a pre-write cache.
//
// MEASURED 2026-09-01, six consecutive cycles in perfect alternation (batch -> abandoned -> batch),
// `daemon.sweep.abandoned` carrying `elapsed_ms: 559000` against `bound_ms: 559000`: 16 Architect
// spawns across 5 DISTINCT proposals, $123.30, and a drafts cache frozen at 62 entries throughout.
//
// TWO INDEPENDENT DEFECTS, TWO INDEPENDENT REMEDIES, BOTH PINNED HERE:
//   (1) re-entrancy — a second batch must not start while one is running;
//   (2) the lost update — read-at-start/write-at-end reverts a concurrent writer even when only
//       ONE batch is "running", so the write must merge onto disk rather than onto its snapshot.
// (2) is what still holds when (1) is wrong, which is why it is not folded into it.

import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { acquireDrainLock } from "../src/lib/drain-lock.js";
import { mergeDraftCaches, type DraftAttemptCache, type DraftCache, type DraftedCandidate } from "../src/lib/inbox.js";
import { buildInboxDraftHook } from "../src/run-task.js";
import type { Config } from "../src/lib/config.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";

const cand = (id: string): DraftedCandidate => ({
  proposalId: id,
  fragmentYaml: `- id: ${id}\n`,
  stampLine: "stamp",
  anchorFingerprint: "",
});

/** A counting draft batch shared by every test here. SHARED DELIBERATELY: the lock-held test
 *  asserts this body never runs, so if it were inlined there it would be uncovered source in the
 *  diff — the same body is exercised by the tests that DO acquire the lock, which is what makes
 *  "spawned === 0" evidence of the guard rather than evidence of an unreachable fixture. */
function countingBatch(counter: { spawned: number }) {
  return async (due: Array<{ id: string }>) => {
    counter.spawned += due.length;
    return due.map((p) => ({ proposalId: p.id, ok: true as const, candidate: cand(p.id) }));
  };
}

function seedRoot(ids: string[]): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-draft-lock-"));
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(
    join(root, "state", "inbox-proposals.json"),
    JSON.stringify({ proposals: ids.map((id) => ({ id, summary: "s", evidenceAnchors: [] })) }),
  );
  return root;
}

// ── (1) re-entrancy ──────────────────────────────────────────────────────────────────────────

test("a second batch does NOT spawn while a first still holds the lock — the abandoned-but-running case", async () => {
  const root = seedRoot(["P1", "P2"]);
  const config = { root } as Config;
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const log = (s: string, e: Record<string, unknown> = {}) => logs.push({ step: s, extra: e });

  // Stand in for the abandoned-but-still-running batch: a LIVE holder (this process).
  const held = acquireDrainLock(join(root, "state", "inbox-draft.lock"));
  try {
    const counter = { spawned: 0 };
    const hook = buildInboxDraftHook("o", "r", config, "RUN-1", log, countingBatch(counter));
    await hook();
    assert.equal(counter.spawned, 0, "a second batch must spawn ZERO Architects while another batch is running");
    const skipped = logs.filter((l) => l.step === "inbox.draft_batch.skipped");
    assert.equal(skipped.length, 1, "and the skip must be visible, not silent — a stuck lock cannot look like a quiet rung");
  } finally {
    held.release();
  }
});

test("once the holder releases, the rung runs again — the guard is a lock, not an off switch", async () => {
  const root = seedRoot(["P1"]);
  const config = { root } as Config;
  const held = acquireDrainLock(join(root, "state", "inbox-draft.lock"));
  held.release();

  const counter = { spawned: 0 };
  const hook = buildInboxDraftHook("o", "r", config, "RUN-1", () => {}, countingBatch(counter));
  await hook();
  assert.equal(counter.spawned, 1, "a released lock must not keep the rung suppressed");
  assert.equal(existsSync(join(root, "state", "inbox-draft.lock")), false, "and the lock is released on the way out");
});

test("a lock stranded by a KILLED daemon is reclaimed, not honoured forever — the W1-T1067 failure, one file over", async () => {
  const root = seedRoot(["P1"]);
  const config = { root } as Config;
  // A holder whose pid cannot be alive, on THIS host: the shape a `docker kill` leaves behind.
  //
  // ⚠ THE HOST MUST BE THE LOCAL ONE, AND THAT IS THE POINT, NOT AN INCIDENTAL FIXTURE DETAIL.
  // `isHolderStale` REFUSES to declare a foreign host's lock stale — it cannot probe a pid on
  // another machine, and guessing would let one host sweep another's live lock. A first draft of
  // this test used a made-up hostname and read as a missing staleness bound when the rule was in
  // fact correct. A daemon killed HERE records THIS host, which is the case that must reclaim.
  writeFileSync(
    join(root, "state", "inbox-draft.lock"),
    JSON.stringify({ pid: 2147483646, host: hostname(), startedAt: new Date(0).toISOString() }),
  );
  const counter = { spawned: 0 };
  const hook = buildInboxDraftHook("o", "r", config, "RUN-1", () => {}, countingBatch(counter));
  await hook();
  assert.equal(counter.spawned, 1, "without a staleness bound a stranded lock suppresses this rung forever — the W1-T1067 lesson");
});

// ── (2) the lost update, independent of the guard ────────────────────────────────────────────

test("no draft written by a concurrent writer is missing after this batch commits — merge, not spread", async () => {
  // EXACTLY the measured failure: a batch snapshots an empty cache, another writer commits A while
  // it runs, and the batch then writes its own B. A plain `{...snapshot, ...mine}` reverts A.
  const snapshot = { drafts: {} as DraftCache, attempts: {} as DraftAttemptCache };
  const onDiskNow = { drafts: { A: cand("A") } as DraftCache, attempts: { A: "::0" } as DraftAttemptCache };
  const mine = { drafts: { B: cand("B") } as DraftCache, attempts: { B: "::0" } as DraftAttemptCache };

  const naive = { ...snapshot.drafts, ...mine.drafts };
  assert.equal(naive.A, undefined, "the spread this replaces really does lose A — the defect, reproduced");

  const merged = mergeDraftCaches(onDiskNow, mine);
  assert.ok(merged.drafts.A, "A must survive: it was committed by another writer while this batch ran");
  assert.ok(merged.drafts.B, "and B must land: it is this batch's own result");
  assert.deepEqual(Object.keys(merged.attempts).sort(), ["A", "B"]);
});

test("on the same id THIS batch's result wins — the fresher observation, never a silent drop", () => {
  const onDisk = { drafts: { A: cand("A-old") } as DraftCache, attempts: { A: "old" } as DraftAttemptCache };
  const mine = { drafts: { A: cand("A-new") } as DraftCache, attempts: { A: "new" } as DraftAttemptCache };
  const merged = mergeDraftCaches(onDisk, mine);
  assert.equal(merged.drafts.A.proposalId, "A-new");
  assert.equal(merged.attempts.A, "new");
});

test("the batch's write MERGES onto disk end to end, so a concurrent commit survives a real hook run", async () => {
  const root = seedRoot(["P1"]);
  const config = { root } as Config;
  const draftsPath = join(root, "state", "inbox-drafts.json");
  const attemptsPath = join(root, "state", "inbox-draft-attempts.json");

  const hook = buildInboxDraftHook("o", "r", config, "RUN-1", () => {}, async (due) => {
    // Another writer commits WHILE this batch runs — the ~950s window the measured defect had.
    writeFileSync(draftsPath, JSON.stringify({ OTHER: cand("OTHER") }));
    writeFileSync(attemptsPath, JSON.stringify({ OTHER: "::0" }));
    return due.map((p) => ({ proposalId: p.id, ok: true as const, candidate: cand(p.id) }));
  });
  await hook();

  const drafts = JSON.parse(readFileSync(draftsPath, "utf8"));
  assert.ok(drafts.OTHER, "the concurrent writer's entry must survive — losing it is the $123.30 defect");
  assert.ok(drafts.P1, "and this batch's own result must land");
});

// 2026-11-28: the draft rung's orphan prune met a busy proposal registry lock at 16:17:35Z and threw
// "proposal registry deadline: timed out after 2000ms" to the rung's outer catch, so the whole pass drafted
// nothing. The prune is housekeeping: a busy lock now leaves it to the next pass, and the batch still runs.
// It lives here, not in a file of its own, so the suite adds no new importer of src/run-task.ts.
test("a busy registry lock defers the orphan prune and the draft batch still runs", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}prune-busy-`));
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  const registryPath = join(state, "inbox-proposals.json");
  const draftsPath = join(state, "inbox-drafts.json");
  writeFileSync(registryPath, JSON.stringify({ proposals: [{ id: "LIVE", summary: "needs a draft", evidenceAnchors: [] }] }));
  writeFileSync(draftsPath, JSON.stringify({ GONE: cand("GONE") }, null, 2));
  // A live holder: this very process, started before the lock was taken, so the lock is never reclaimed as stale.
  const lockPath = `${registryPath}.lock`;
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }));
  try {
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const batches: string[][] = [];
    const hook = buildInboxDraftHook("o", "r", { root } as Config, "RUN-1", (step, extra = {}) => void logs.push({ step, extra }),
      async (due) => { batches.push(due.map((p) => p.id)); return []; });
    await hook();
    assert.equal(logs.find((l) => l.step === "inbox.draft_rung.error"), undefined, "a busy prune lock does not end the rung");
    const deferred = logs.find((l) => l.step === "inbox.drafts_prune_deferred");
    assert.equal(deferred?.extra.outcome, "deadline", "the deferral is ledgered with the lock's outcome");
    assert.deepEqual(batches, [["LIVE"]], "the due proposal is still drafted on the same pass");
    assert.deepEqual(Object.keys(JSON.parse(readFileSync(draftsPath, "utf8"))), ["GONE"], "the orphan waits for the next pass");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── (3) a busy registry lock around the batch ────────────────────────────────────────────────
// 2026-11-29: both outcome commits waited 2 s synchronously for the proposal registry lock, so a busy lock either
// ended the rung before it drafted (the outbox flush) or dropped a paid batch's outcomes after it ran (the commit).

/** A registry lock held by this live process, so it is never reclaimed as stale. */
function holdRegistryLock(root: string): string {
  const lockPath = join(root, "state", "inbox-proposals.json.lock");
  writeFileSync(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), startedAt: new Date().toISOString() }));
  return lockPath;
}

test("a busy registry lock defers the outbox flush and the batch still drafts", async () => {
  const root = seedRoot(["P1"]);
  const outboxPath = join(root, "state", "inbox-draft-completions.json");
  writeFileSync(outboxPath, JSON.stringify({ PENDING: { adopted: false } }));
  const lockPath = holdRegistryLock(root);
  try {
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const batches: string[][] = [];
    const hook = buildInboxDraftHook("o", "r", { root } as Config, "RUN-1", (step, extra = {}) => void logs.push({ step, extra }),
      async (due) => {
        batches.push(due.map((p) => p.id));
        rmSync(lockPath, { force: true });
        writeFileSync(outboxPath, "{}"); // the next pass's flush, already done, so the commit has nothing pending
        return [];
      });
    await hook();
    assert.equal(logs.find((l) => l.step === "inbox.draft_rung.error"), undefined, `a busy flush lock does not end the rung: ${JSON.stringify(logs.find((l) => l.step === "inbox.draft_rung.error"))}`);
    assert.equal(logs.find((l) => l.step === "inbox.draft_outbox_flush_deferred")?.extra.outcome, "deadline",
      "the deferral is ledgered with the lock's outcome");
    assert.deepEqual(batches, [["P1"]], "the due proposal is still drafted on the same pass");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the post-batch commit outwaits a registry lock held past 2 s, so the batch's drafts land", async () => {
  const root = seedRoot(["P1"]);
  const draftsPath = join(root, "state", "inbox-drafts.json");
  try {
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const hook = buildInboxDraftHook("o", "r", { root } as Config, "RUN-1", (step, extra = {}) => void logs.push({ step, extra }),
      async (due) => {
        const lockPath = holdRegistryLock(root);
        setTimeout(() => rmSync(lockPath, { force: true }), 2_500); // released only while the commit waits
        return due.map((p) => ({ proposalId: p.id, ok: true as const, candidate: cand(p.id) }));
      });
    await hook();
    assert.equal(logs.find((l) => l.step === "inbox.draft_rung.error"), undefined, "the commit does not give up at 2 s");
    assert.ok(existsSync(draftsPath) && JSON.parse(readFileSync(draftsPath, "utf8")).P1, "the paid draft is committed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 2026-12-03: a start that drafts nothing says why ─────────────────────────────────────────
// Each start holds the next one off for the sweep's least gap, so a silent return here left the 12-01 gap unexplained.

test("a draft start with no open proposals writes why it drafted nothing", async () => {
  const root = seedRoot([]);
  try {
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const counter = { spawned: 0 };
    await buildInboxDraftHook("o", "r", { root } as Config, "RUN-1", (s, e = {}) => logs.push({ step: s, extra: e }), countingBatch(counter))();
    assert.equal(counter.spawned, 0);
    assert.deepEqual(logs.filter((l) => l.step === "inbox.draft_batch.skipped").map((l) => l.extra), [{ reason: "no open proposals" }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a draft start that finds nothing due writes why it drafted nothing, and a start that drafts writes no skip", async () => {
  const root = seedRoot(["P1"]);
  try {
    const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
    const log = (s: string, e: Record<string, unknown> = {}) => logs.push({ step: s, extra: e });
    const counter = { spawned: 0 };
    const hook = buildInboxDraftHook("o", "r", { root } as Config, "RUN-1", log, countingBatch(counter));
    await hook();
    assert.equal(counter.spawned, 1, "positive control: the open proposal is drafted");
    assert.deepEqual(logs.filter((l) => l.step === "inbox.draft_batch.skipped"), [], "a start that drafts writes no skip");
    logs.length = 0;
    // The ordinary full-sweep path: the only open proposal now has a clean draft, so the next start has nothing due.
    await hook();
    assert.equal(counter.spawned, 1, "the clean draft is not drafted again");
    assert.deepEqual(logs.filter((l) => l.step === "inbox.draft_batch.skipped").map((l) => l.extra), [{ reason: "nothing due", proposals: 1 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
