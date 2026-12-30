import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { boardClosedCollectionPath, createBoardSnapshotCache, writeSnapshotFileAsync } from "#src/lib/board-snapshot-cache.js";

test("W1-T9766: dropping the issue rows frees only their own bytes", { timeout: 600_000 }, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-issue-retention-`));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = join(REPO_ROOT, "scripts/daemon-heap-census.mts");
  function reading(channel: string) {
    // The flags the census gives its own measuring children. Coverage is blanked: it changes what V8 keeps on its heap.
    const child = spawnSync(process.execPath, ["--expose-gc", "--import", "tsx",
      "--no-concurrent-sparkplug", "--no-concurrent-recompilation", script,
      "--out", join(scratch, "out"), "--synthetic", join(scratch, "corpus"),
      "--rotations", "0", "--live-rows", "0", "--closed-prs", "12000", "--issues", "600",
      "--only", channel], { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000, maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, NODE_V8_COVERAGE: "" } });
    assert.equal(child.status, 0, `signal=${child.signal} error=${child.error?.message}\n${child.stderr}`);
    const line = child.stdout.split("\n").find((row) => row.startsWith("CENSUS-READING "));
    assert.ok(line, child.stdout);
    const result = JSON.parse(line.slice("CENSUS-READING ".length));
    assert.equal(result.error, undefined);
    t.diagnostic(child.stderr.split("\n").filter((row) => row.startsWith("[census] ")).join("; "));
    return result as { entries: number; retained_bytes: number };
  }
  const closed = reading("board snapshot cache, closed PR rows with bodies (rows().closed)");
  assert.equal(closed.entries, 12_000);
  assert.ok(closed.retained_bytes > 20 * 1024 * 1024, JSON.stringify(closed));
  for (let run = 0; run < 5; run++) {
    const issues = reading("board snapshot cache, issue rows (rows().issues)");
    assert.equal(issues.entries, 600);
    assert.ok(issues.retained_bytes < 2 * 1024 * 1024, JSON.stringify(issues));
    t.diagnostic(`run ${run + 1}: issues=${issues.retained_bytes}, closed control=${closed.retained_bytes}`);
  }
});


test("W1-T9766: cache release preserves extracted rows and refuses further writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-release-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cache = createBoardSnapshotCache(root, "o", "r");
  const stamp = new Date().toISOString();
  const closed = [{ number: 1, url: "https://github.com/o/r/pull/1", state: "MERGED",
    headRefName: "run-W1-T9766-1", headRefOid: "sha", body: "closed body", title: "closed",
    autoMergeRequest: null, updatedAt: stamp }];
  const issues = [{ number: 2, url: "https://github.com/o/r/issues/2", state: "OPEN", title: "issue", updatedAt: stamp }];
  assert.equal(cache.commitClosed(closed), true);
  assert.equal(cache.commitIssues(issues), true);
  cache.recordClosedAttempt!({ ok: true, persisted: true });
  const receipt = boardClosedCollectionPath(root, "o", "r");
  const before = readFileSync(receipt, "utf8");
  const rows = cache.rows!();
  assert.equal(cache.release!(), true);
  assert.equal(cache.release!(), true, "release is idempotent");
  assert.deepEqual([...rows.closed!.values()], closed);
  assert.deepEqual([...rows.issues!.values()], issues);
  assert.deepEqual(cache.rows!(), {});
  assert.equal(cache.closedSeed(), undefined);
  assert.equal(cache.issueSeed(), undefined);
  assert.equal(cache.commitClosed(closed), false);
  assert.equal(cache.commitIssues(issues), false);
  assert.equal(cache.commitOpen!(closed, Date.now()), false);
  cache.recordClosedAttempt!({ ok: false });
  assert.equal(readFileSync(receipt, "utf8"), before, "a released cache cannot replace a collection receipt");
});

test("W1-T9766: cache release waits for pending writes and failed-write retries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-release-write-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let finish!: () => void;
  let settled = new Promise<void>((resolve) => { finish = resolve; });
  let fail = true;
  const cache = createBoardSnapshotCache(root, "o", "r", {
    writeBehind: { write: async (stage, path, buffers) => {
      if (fail) throw new Error("injected write failure");
      await writeSnapshotFileAsync(stage, path, buffers);
    } },
    log: (event) => { if (event === "board_snapshot.commit_refused" || event === "board_snapshot.committed") finish(); },
  });
  const issues = [{ number: 2, url: "https://github.com/o/r/issues/2", state: "OPEN", updatedAt: new Date().toISOString() }];
  assert.equal(cache.commitIssues(issues), true);
  assert.equal(cache.release!(), false, "the queued write still owns its rows");
  await settled;
  assert.equal(cache.release!(), false, "a failed write must retain its retry");
  assert.equal(cache.issueSeed()!.size, 1);
  fail = false;
  settled = new Promise<void>((resolve) => { finish = resolve; });
  assert.equal(cache.commitIssues(issues), true);
  await settled;
  assert.equal(cache.release!(), true);
  assert.deepEqual([...createBoardSnapshotCache(root, "o", "r").issueSeed()!.values()], issues);
});
