import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { fixedClock } from "#src/lib/clock.js";
import type { BoardPrRest } from "#src/lib/open-prs-rest.js";
import { captureRepositoryFlow } from "#src/lib/repository-flow.js";
import { makeTempDir } from "#src/lib/tmp.js";

const clock = fixedClock(Date.parse("2026-10-12T12:00:00.000Z"));
const repository = "fixture/repo";
const mergedAt = "2026-10-11T23:30:00.000Z";
const mergedDate = "2026-10-11";

function pr(number: number, extra: Partial<BoardPrRest> = {}): BoardPrRest {
  return { number, url: `https://github.com/${repository}/pull/${number}`, state: "MERGED",
    headRefName: "codex/repair", headRefOid: "a".repeat(40), title: "implementation",
    body: "Remudero-Task: PORTAL-T27", autoMergeRequest: null,
    createdAt: "2026-10-10T12:00:00.000Z", updatedAt: clock.iso(), mergedAt, ...extra };
}

const correction = (task: string, number: number) => ({ ts: "2026-10-12T00:00:00.000Z", step: "correction.provenance",
  task_id: task, claimed_pr_url: `https://github.com/${repository}/pull/${number}` });

async function capture(t: TestContext, rows: BoardPrRest[], scope = repository, ledger: object[] = []) {
  const root = makeTempDir("consumer-trailer-credit");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = join(root, "state");
  mkdirSync(state);
  writeFileSync(join(state, "ledger.ndjson"), ledger.map(row => `${JSON.stringify(row)}\n`).join(""));
  const cache = createBoardSnapshotCache(root, "fixture", "repo", { clock });
  assert.equal(cache.commitClosed(rows.filter(row => row.state !== "OPEN")), true);
  assert.equal(cache.commitOpen!(rows.filter(row => row.state === "OPEN"), clock.now()), true);
  const result = await captureRepositoryFlow(root, state, scope, clock);
  assert.ok(result);
  return result;
}

describe("test/deploy/repository-flow-consumer-trailer-credit.test.ts", () => {
  for (const id of ["PORTAL-T27", "CATALOG-V2-T83"]) {
    test(`W1-T10165 criterion a: trailer-only ${id} reaches both windows and its UTC bucket`, async t => {
      const result = await capture(t, [pr(1, { body: `Remudero-Task: ${id}` })]);
      assert.equal(result.sources.prCorpus, "complete");
      assert.equal(result.sources.observedPrs, 1);
      assert.deepEqual(result.windows.map(window => window.days), [7, 30]);
      for (const window of result.windows) {
        assert.equal(window.summary.deliveredTasks, 1);
        assert.equal(window.buckets.find(bucket => bucket.date === mergedDate)!.deliveredTasks, 1);
        assert.equal(window.buckets.find(bucket => bucket.date === "2026-10-12")!.deliveredTasks, 0);
      }
    });
  }

  for (const id of ["W1-T12B", "W1-T12b", "CONSOLE-T58", "SITE-T9"]) {
    test(`trailer-only ${id} retains compatibility`, async t => {
      const result = await capture(t, [pr(1, { body: `Implementation\r\nRemudero-Task:\t${id} \t\r\n` })]);
      for (const window of result.windows) assert.equal(window.summary.deliveredTasks, 1);
    });
  }

  test("branch and trailer credit form a unique-task union across merged PRs", async t => {
    const result = await capture(t, [
      pr(1, { headRefName: "run-W1-T12B-123", body: "Remudero-Task: W1-T12B\nRemudero-Task: W1-T12B\nRemudero-Task: PORTAL-T27" }),
      pr(2),
      pr(3, { headRefName: "run-PORTAL-T28-123", body: "" }),
    ]);
    for (const window of result.windows) {
      assert.equal(window.summary.merged, 3);
      assert.equal(window.summary.deliveredTasks, 3);
      assert.equal(window.buckets.find(bucket => bucket.date === mergedDate)!.deliveredTasks, 3);
    }
  });

  for (const state of ["OPEN", "CLOSED"] as const) {
    test(`${state} PRs cannot supply merged trailer or branch credit`, async t => {
      const result = await capture(t, [pr(1, { state, mergedAt: undefined, headRefName: "run-PORTAL-T27-123" })]);
      for (const window of result.windows) {
        assert.equal(window.summary.merged, 0);
        assert.equal(window.summary.deliveredTasks, 0);
      }
    });
  }

  for (const body of [
    "This implements PORTAL-T27", "See Remudero-Task: PORTAL-T27", " Remudero-Task: PORTAL-T27",
    "Remudero-Task: PORTAL-T27B", "Remudero-Task: PORTAL-T27-extra", "Remudero-Task: PORTAL-T27.",
    "Remudero-Task: PORTAL-T27 trailing prose", "Remudero-Task: portal-T27", "Remudero-Task: PORTAL-T",
    "Remudero-Task: W1-T12AB", "Remudero-Task: W1-T12B-extra", "Remudero-Task:\nPORTAL-T27",
  ]) {
    test(`prose or malformed trailer is not delivery credit: ${JSON.stringify(body)}`, async t => {
      const result = await capture(t, [pr(1, { body })]);
      for (const window of result.windows) assert.equal(window.summary.deliveredTasks, 0);
    });
  }

  const delivered = (result: Awaited<ReturnType<typeof capture>>, expected: number) => {
    for (const window of result.windows) {
      assert.equal(window.summary.deliveredTasks, expected);
      assert.equal(window.buckets.find(bucket => bucket.date === mergedDate)!.deliveredTasks, expected);
    }
  };

  test("W1-T20833 criterion 1: a corrected trailer PR is not delivery credit in either window", async t => {
    const result = await capture(t, [pr(1)], repository, [correction("PORTAL-T27", 1)]);
    for (const window of result.windows) assert.equal(window.summary.merged, 1);
    delivered(result, 0);
  });

  test("W1-T20833 criterion 2: an uncorrected trailer PR still reaches both windows and its bucket", async t => {
    delivered(await capture(t, [pr(1)]), 1);
  });

  test("W1-T20833 criterion 3: a correction for another task leaves trailer credit standing", async t => {
    delivered(await capture(t, [pr(1)], repository, [correction("PORTAL-T28", 1)]), 1);
  });

  test("W1-T20833 criterion 4: a correction does not remove branch-headed credit", async t => {
    const result = await capture(t, [pr(1, { headRefName: "run-PORTAL-T27-123" })], repository,
      [correction("PORTAL-T27", 1)]);
    delivered(result, 1);
  });

  test("persisted consumer trailers remain scoped to their repository", async t => {
    const result = await capture(t, [pr(1)], "another/repo");
    assert.equal(result.sources.prCorpus, "unavailable");
    for (const window of result.windows) assert.equal(window.summary.deliveredTasks, null);
  });
});
