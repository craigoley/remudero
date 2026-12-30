import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBatchedGithub, buildCommitTrailerIndex, COMMIT_TRAILER_LOG_MAX_BYTES, deriveStatus,
  ghGateway, projectPlan, type GitHub, type CommitTrailerIndexReader, type BatchedPr } from "#src/lib/status.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { Plan, Task } from "#src/lib/plan.js";

const task = { id: "W1-T14369", title: "trailer read", repo: "o/r", type: "implement", depends_on: [],
  status: "queued", verify: "auto", risk: "low", attempts: 0 } as Task;
const plan = { tasks: [task], byId: new Map([[task.id, task]]) } as Plan;
const deps = (github: GitHub) => ({ github, ledgerPath: "/unused/ledger.ndjson", readLedger: () => [],
  readCreditStore: () => ({}), writeCreditStore: () => {}, creditOverrideRows: () => [] });
const reader = (fail: () => boolean = () => true) => buildCommitTrailerIndex({ slug: "o/r", exec: (args) => {
  if (args[0] === "config") return "https://github.com/o/r.git";
  if (args[0] === "rev-parse") return "abc";
  if (fail()) throw new Error("git log ENOBUFS");
  return "";
} });
const perCall = (source: CommitTrailerIndexReader, log: (event: string, extra?: Record<string, unknown>) => void) =>
  ghGateway("o", "r", { exec: () => "[]", commitTrailerIndex: source, log });
const batched = (source: CommitTrailerIndexReader, log: (event: string, extra?: Record<string, unknown>) => void) =>
  buildBatchedGithub("o", "r", { fetchAll: () => [], commitTrailerIndex: source, log });

test("W1-T14369 criterion 1: failed history defers an otherwise unbuilt task through direct and captured lookups", () => {
  for (const factory of [perCall, batched]) {
    const github = factory(reader(), () => {});
    assert.equal(github.commitTrailerReadFailed?.(), false, "accessor stays lazy");
    for (const projection of [deriveStatus(task, deps(github)), projectPlan(plan, deps(github)).get(task.id)!]) {
      assert.equal(projection.merged, false);
      assert.equal(projection.indeterminate, true);
      assert.equal(projection.unavailableReason, "commit_trailer_read_failed");
    }
    assert.equal(github.commitTrailerReadFailed?.(), true);
  }
  const rejected = buildBatchedGithub("o", "r", { fetchAll: () => [{ number: 13,
    url: "https://github.com/o/r/pull/13", state: "MERGED", headRefName: "run-W1-T999-123",
    body: `Remudero-Task: ${task.id}` }], commitTrailerIndex: reader(), log: () => {},
    exec: () => "src/lib/status.ts\n" });
  const projection = projectPlan(plan, deps(rejected)).get(task.id)!;
  assert.equal(projection.indeterminate, true, "a rejected body candidate also cannot prove history absence");
  assert.equal(projection.unavailableReason, "commit_trailer_read_failed");
});

test("W1-T14369 criterion 2: each gateway warns once with the git error and byte bound", () => {
  for (const factory of [perCall, batched]) {
    const events: Array<[string, Record<string, unknown> | undefined]> = [];
    const github = factory(reader(), (event, extra) => events.push([event, extra]));
    for (let i = 0; i < 3; i++) {
      github.findMergedByTrailer(task.id);
      github.findMergedByTrailerAll?.(task.id);
      github.resetFailureFlags?.();
    }
    assert.deepEqual(events.filter(([event]) => event === "board_gateway.fetch_failed"), [["board_gateway.fetch_failed", { channel: "commit-trailer", reason: "commit_trailer_read_failed", message: "git log ENOBUFS", maxBytes: COMMIT_TRAILER_LOG_MAX_BYTES }]]);
  }
});

test("W1-T14369 criterion 3: resetting a long-lived gateway retries null and preserves successful memoization", () => {
  let failing = true;
  let calls = 0;
  const source = reader(() => { calls++; return failing; });
  const github = batched(source, () => {});
  assert.equal(projectPlan(plan, deps(github)).get(task.id)!.indeterminate, true);
  github.resetFailureFlags!();
  assert.equal(github.commitTrailerReadFailed?.(), false);
  failing = false;
  assert.equal(projectPlan(plan, deps(github)).get(task.id)!.indeterminate, undefined);
  assert.equal(calls, 2);
  github.resetFailureFlags!();
  projectPlan(plan, deps(github));
  assert.equal(calls, 2);
});

test("W1-T14369 criterion 4: foreign absence and other credit rungs retain their projections during history failure", () => {
  const foreign = buildCommitTrailerIndex({ slug: "o/r", exec: () => "https://github.com/foreign/repo.git" });
  const absent = projectPlan(plan, deps(batched(foreign, () => {}))).get(task.id)!;
  assert.equal(absent.source, "none");
  assert.equal(absent.indeterminate, undefined);
  const row: BatchedPr = { number: 12, url: "https://github.com/o/r/pull/12", state: "MERGED",
    headRefName: `run-${task.id}-123`, body: "" };
  const github = buildBatchedGithub("o", "r", { fetchAll: () => [row], commitTrailerIndex: reader(), log: () => {},
    exec: () => "src/lib/status.ts\n" });
  const credited = projectPlan(plan, deps(github)).get(task.id)!;
  assert.equal(github.commitTrailerReadFailed?.(), true, "the commit read really failed before branch credit");
  assert.equal(credited.merged, true);
  assert.equal(credited.source, "head-branch");
  assert.equal(credited.indeterminate, undefined);
});

test("the default commit reader retains a real git history failure for its gateway warning", () => {
  const source = buildCommitTrailerIndex({ slug: "craigoley/remudero", cwd: REPO_ROOT,
    ref: "refs/heads/w1-t14369-deliberately-missing" });
  const events: Array<Record<string, unknown> | undefined> = [];
  const github = batched(source, (event, extra) => { if (event === "board_gateway.fetch_failed") events.push(extra); });
  github.findMergedByTrailer(task.id);
  assert.equal(github.commitTrailerReadFailed?.(), true);
  assert.match(String(events[0]?.message), /git log.*w1-t14369-deliberately-missing/);
  assert.equal(events[0]?.maxBytes, COMMIT_TRAILER_LOG_MAX_BYTES);
});
