import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { READINESS_FOLLOW_UPS_FILE, recordReadinessGap, type ReadinessGap } from "#src/lib/benchmark-aa-readiness.js";
import { githubRepoSlugOfCheckout } from "#src/lib/opportunity-intake.js";
import { withTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const REPO = "acme/app";

test("calibration gap recording persists the observation once", async () => {
  await withTempDir("readiness-gap", (stateDir) => {
    const gap: ReadinessGap = { kind: "untriggered-eligible-tasks", machineRepairable: true, detail: "untriggered-eligible-tasks:2" };
    const key = "trial-1:untriggered-eligible-tasks";
    const ts = "2026-10-12T12:00:00.000Z";
    assert.deepEqual(recordReadinessGap(stateDir, "trial-1", gap, ts, REPO), { key, state: "recorded" });
    assert.deepEqual(recordReadinessGap(stateDir, "trial-1", gap, ts, REPO), { key, state: "already-recorded" });
    assert.equal(readFileSync(join(stateDir, READINESS_FOLLOW_UPS_FILE), "utf8"), JSON.stringify({ ts, key, trialId: "trial-1", gap, repo: REPO }) + "\n");
  });
});

test("a checkout's GitHub slug is read from origin and unknown otherwise", () => {
  const withOrigin = gitRepo({ kind: "t5432-slug-origin" });
  const noOrigin = gitRepo({ kind: "t5432-slug-bare" });
  try {
    withOrigin.addRemote("origin", `https://github.com/${REPO}.git`);
    assert.equal(githubRepoSlugOfCheckout(withOrigin.dir), REPO);
    // No origin remote: git fails, and the identity is unknown rather than guessed.
    assert.equal(githubRepoSlugOfCheckout(noOrigin.dir), undefined);
    // A non-GitHub origin is also unknown.
    noOrigin.addRemote("origin", "https://example.com/acme/app.git");
    assert.equal(githubRepoSlugOfCheckout(noOrigin.dir), undefined);
  } finally {
    rmSync(withOrigin.dir, { recursive: true, force: true });
    rmSync(noOrigin.dir, { recursive: true, force: true });
  }
});
