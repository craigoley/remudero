import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import { realWriteAtomicIo } from "#src/lib/fs-race-safe.js";
import { captureRepositoryFlow } from "#src/lib/repository-flow.js";
import { readRepositoryFlowHistory, recordRepositoryFlowHistory, repositoryFlowHistoryPath } from "#src/lib/repository-flow-history.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

test("W1-T8707: retained backlog preserves source samples overlapping reasons and gaps", async t => {
  const { dir: root } = ownedFixtureDir(t, "repository-flow-history");
  const state = join(root, "state");
  const now = Date.parse("2026-12-21T20:00:00.000Z");
  const iso = (ms: number) => fixedClock(ms).iso();
  const day = 86_400_000;
  const repository = "fixture/repo";
  const url = `https://github.com/${repository}/pull/1`;
  const head = "a".repeat(40);
  const cache = createBoardSnapshotCache(root, "fixture", "repo", { clock: fixedClock(now) });
  const row = { number: 1, url, state: "OPEN", createdAt: iso(now - 5 * day), updatedAt: iso(now - 4 * day),
    headRefName: "main", headRefOid: head, body: "", title: "", autoMergeRequest: null };
  const second = { ...row, number: 2, url: `https://github.com/${repository}/pull/2`, headRefOid: "b".repeat(40) };
  const views = [{ prNumber: 1, prUrl: url, headSha: head, reviewState: "pending", checksState: "red",
    mergeState: "clean", mergeableState: "blocked", requiredContextsUnreadable: false },
  { prNumber: 2, prUrl: second.url, headSha: second.headRefOid, reviewState: "success", checksState: "green",
    mergeState: "dirty", mergeableState: "dirty", requiredContextsUnreadable: false }];
  const old = now - 2 * day;
  assert.equal(cache.commitOpen!([row, second], old), true);
  assert.equal(recordRepositoryFlowHistory(root, state, repository, now, views, old - 500), undefined);
  assert.equal(cache.commitOpen!([], now), true);
  const interrupted = { ...realWriteAtomicIo, renameSync: () => { throw new Error("interrupted"); } };
  assert.equal(recordRepositoryFlowHistory(root, state, repository, now, [], now, interrupted), "write_failed");
  const loaded = readRepositoryFlowHistory(state, repository).backlog;
  assert.ok(loaded.ok);
  assert.equal(loaded.value.rows.length, 1);
  assert.ok(readdirSync(dirname(repositoryFlowHistoryPath(state, repository, "backlog"))).every(name => !name.includes(".tmp-")));
  assert.equal(recordRepositoryFlowHistory(root, state, repository, now, [], now), undefined);
  assert.ok(!readRepositoryFlowHistory(state, "other/repo").backlog.ok);
  const projected = await captureRepositoryFlow(root, state, repository, fixedClock(now));
  const days = projected!.windows[0]!.backlog!.days.slice(-3);
  assert.deepEqual(days.map(entry => entry.sample?.open), [2, undefined, 0]);
  assert.deepEqual(days[0]!.sample, { observedAt: iso(old), coveredFrom: iso(old - 500), open: 2, oldestMs: 3 * day,
    missingCreatedAt: 0, awaitingReview: 1, requiredRed: 1, conflict: 1, blocked: 1 });
  assert.equal(days[1]!.sample, null);
  const checks = repositoryFlowHistoryPath(state, repository, "checks");
  mkdirSync(dirname(checks), { recursive: true });
  writeFileSync(checks, JSON.stringify({ version: 99, repository, rows: [] }));
  const irregular = await captureRepositoryFlow(root, state, repository, fixedClock(now));
  assert.equal(irregular!.windows[0]!.repairLatency!.reason, "invalid_source");
  assert.deepEqual(irregular!.windows[0]!.backlog!.days.slice(-3), days);
});
