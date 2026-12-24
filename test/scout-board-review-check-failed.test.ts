// W1-T9941: every recorded `board_review.check_failed` row was contention on the proposal registry lock, raised by the
// referent reconciler. These tests hold the real lock and drive the real daemon hooks and writer.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { reconcileBoardReviewReferents, type BoardItem } from "#src/lib/board-review.js";
import type { Config } from "#src/lib/config.js";
import { loadProposalRegistry, ProposalRegistryBusyError } from "#src/lib/inbox.js";
import { loadPlan } from "#src/lib/plan.js";
import type { Policy } from "#src/lib/policy.js";
import { buildBoardReviewDaemonHooks } from "#src/run-task.js";

const POLICY = { values: { boardReview: { enabled: true, minIntervalMinutes: 120, maxPerDay: 6 } } } as unknown as Policy;
const OPEN: BoardItem = { id: "#2", isDraft: false, status: "open", ageHours: 1, redCheckCount: 0, unhandledEscalations: 0 };
const DEPARTED = "board-review:stale:#1";

function fixture(t: TestContext, proposalId: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-br-lock-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const registryPath = join(root, "state", "inbox-proposals.json");
  writeFileSync(registryPath, JSON.stringify({ proposals: [{ id: proposalId, summary: "s", evidenceAnchors: [] }] }));
  const lockPath = `${registryPath}.lock`;
  return {
    root,
    registryPath,
    // A live holder that is not this process: the parent test runner.
    hold: () => writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, host: hostname(), startedAt: new Date().toISOString() })),
    release: () => rmSync(lockPath),
    ids: () => loadProposalRegistry(registryPath).map((p) => p.id),
  };
}

function hooks(root: string) {
  return buildBoardReviewDaemonHooks({ config: { root } as unknown as Config, policy: POLICY, items: () => [OPEN] });
}

void test("W1-T9941: board_review.check_failed no longer recurs while another writer holds the registry lock", async (t) => {
  const { runDaemon } = await import("#src/lib/daemon.js");
  const f = fixture(t, "unrelated:1");
  f.hold();
  const planFile = join(f.root, "tasks.yaml");
  writeFileSync(planFile, "- id: T1\n  title: t1\n  repo: remudero\n  depends_on: []\n  type: implement\n  verify: auto\n  status: queued\n  files: [src/a.ts]\n");
  const steps: string[] = [];
  let stopChecks = 0;
  await runDaemon(
    loadPlan(planFile),
    {
      refreshMerged: () => () => true,
      runOne: async (id: string) => ({ taskId: id, ok: true, merged: true }) as never,
      checkStop: () => { stopChecks += 1; return stopChecks > 2 ? "test bound reached" : undefined; },
      sleep: async () => {},
      checkBoardReview: hooks(f.root).checkBoardReview,
      log: (step: string) => steps.push(step),
    } as never,
    { laneCount: 1 },
  );
  assert.ok(!steps.includes("board_review.check_failed"), "a held lock with nothing to retire is not a failure");
  assert.ok(steps.includes("board_review.skipped"), "and the tick still reaches its cadence decision");
});

void test("a due retirement behind a held lock is deferred, reported, and done once the lock is free", (t) => {
  const f = fixture(t, DEPARTED);
  const said = t.mock.method(console, "error", () => {});
  const before = readFileSync(f.registryPath, "utf8");
  f.hold();
  const { checkBoardReview } = hooks(f.root);

  const held = checkBoardReview();
  assert.deepEqual(held.retiredProposalIds, []);
  assert.equal(held.fire, false);
  assert.equal(readFileSync(f.registryPath, "utf8"), before, "nothing is written without the lock");
  assert.match(String(said.mock.calls[0]?.arguments[0]), /retirement deferred.*timed out after/);

  f.release();
  assert.deepEqual(checkBoardReview().retiredProposalIds, [DEPARTED]);
  assert.deepEqual(f.ids(), []);
});

void test("the busy refusal defers too, and any other registry error still throws", (t) => {
  t.mock.method(console, "error", () => {});
  const reconcile = (error: Error) =>
    reconcileBoardReviewReferents({ items: [OPEN], registryPath: "/unused", updateRegistry: () => { throw error; } });

  const busy = new ProposalRegistryBusyError("same-process-busy", "/unused.lock", { pid: process.pid });
  assert.deepEqual(reconcile(busy), { retiredProposalIds: [], retired: [], deferred: busy.message });
  assert.throws(() => reconcile(new Error("disk full")), /disk full/);
});
