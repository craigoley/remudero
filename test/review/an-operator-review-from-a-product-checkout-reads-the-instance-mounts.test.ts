import assert from "node:assert/strict";
import { copyFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { loadMounts, MountsMissingError, resolveMount } from "#src/lib/mounts.js";
import { reviewMounts, reviewTriageCandidates } from "#src/lib/review-triage.js";
import { resolveRiskJudgeMount } from "#src/lib/risk-judge.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T16244. OBSERVED 2026-12-06: `rmd plan --mode=expand` from /home/node/Remudero/repos/remudero-site opened
// remudero-site #328, then its inline `rmd review` exited 1 with MountsMissingError: the product checkout has no
// .remudero/. W1-T15901 gave planCommand the install-root fallback; the review's triage candidates, reviewer mount and
// risk-judge mount now resolve through the same reviewMounts(<checkout>, resolveInstallRoot(config)).
const SOURCE_TABLE = join(REPO_ROOT, ".remudero", "mounts.yaml");

/** A product checkout with no .remudero/, beside an install root that holds the instance's table. */
function instance(t: TestContext, name: string) {
  const root = ownedFixtureDir(t, name).dir;
  const checkout = join(root, "repos", "remudero-site");
  const installRoot = join(root, "daemon-install");
  mkdirSync(checkout, { recursive: true });
  mkdirSync(join(installRoot, ".remudero"), { recursive: true });
  copyFileSync(SOURCE_TABLE, join(installRoot, ".remudero", "mounts.yaml"));
  return { checkout, installRoot };
}

test("an operator review from a product checkout reads the instance mounts", (t) => {
  const { checkout, installRoot } = instance(t, "review-instance-mounts");
  const expected = Object.values(loadMounts(SOURCE_TABLE).decision_models ?? {});
  assert.ok(expected.length > 0, "the source table carries decision_models rows to compare");
  assert.deepEqual(reviewTriageCandidates(checkout, installRoot), expected);
  // Without the fallback root the checkout alone is read, and it has no table: the #328 refusal.
  assert.throws(() => reviewTriageCandidates(checkout), MountsMissingError);
});

test("an operator review resolves its reviewer and risk-judge mounts from the install root", (t) => {
  const { checkout, installRoot } = instance(t, "review-instance-seats");
  const table = loadMounts(SOURCE_TABLE);
  const mounts = reviewMounts(checkout, installRoot);
  assert.deepEqual(resolveMount(mounts, "reviewer", "medium"), resolveMount(table, "reviewer", "medium"));
  assert.deepEqual(resolveRiskJudgeMount(mounts), resolveRiskJudgeMount(table));
});

test("an operator review with no mounts table anywhere still refuses", (t) => {
  const root = ownedFixtureDir(t, "review-no-mounts").dir;
  const checkout = join(root, "repos", "remudero-site");
  const installRoot = join(root, "daemon-install");
  mkdirSync(checkout, { recursive: true });
  assert.throws(() => reviewMounts(checkout, installRoot), (error: unknown) => {
    assert.ok(error instanceof MountsMissingError);
    assert.ok(error.message.includes(join(checkout, ".remudero", "mounts.yaml")));
    assert.ok(error.message.includes(join(installRoot, ".remudero", "mounts.yaml")));
    return true;
  });
});
