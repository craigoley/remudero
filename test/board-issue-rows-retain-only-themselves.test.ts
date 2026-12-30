import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

test("W1-T9766: dropping the issue rows frees only their own bytes", { timeout: 180_000 }, (t) => {
  const scratch = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}board-issue-retention-`));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const script = join(REPO_ROOT, "scripts/daemon-heap-census.mts");
  function reading(channel: string) {
    const child = spawnSync(process.execPath, ["--expose-gc", "--import", "tsx", script,
      "--out", join(scratch, "out"), "--synthetic", join(scratch, "corpus"),
      "--rotations", "0", "--live-rows", "0", "--closed-prs", "12000", "--issues", "600",
      "--only", channel], { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(child.status, 0, child.stderr);
    const line = child.stdout.split("\n").find((row) => row.startsWith("CENSUS-READING "));
    assert.ok(line, child.stdout);
    const result = JSON.parse(line.slice("CENSUS-READING ".length));
    assert.equal(result.error, undefined);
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
