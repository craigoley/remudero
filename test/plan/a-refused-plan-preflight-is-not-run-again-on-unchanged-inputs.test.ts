import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { systemClock } from "#src/lib/clock.js";
import type { PlanPrPreflightResult } from "#src/lib/plan-pr-emitter.js";
import { withPlanPrRefusalMemo, type RememberedPreflightResult } from "#src/lib/plan-pr-refusal-memo.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const LINT_RED: PlanPrPreflightResult = { ok: false, unreadable: [],
  failures: [{ check: "lint-plan", firstLine: "✗ W1-T4050: the plan repository and the code root hold different bytes for this id" }] };
const pr = { title: "plan: land task files", body: "## Acceptance\n- c | grep: x in y", headRef: "task-files-landing-x" };

function fixture(t: TestContext, verdicts: PlanPrPreflightResult[]) {
  const { dir: root } = ownedFixtureDir(t, "refusal-memo");
  const plan = originWithClone(join(root, "plan"), { scope: t, seed: { "plan/tasks.yaml": "[]\n" } });
  const code = originWithClone(join(root, "code"), { scope: t, seed: { "README.md": "code\n" } });
  plan.clone.git("fetch", "--quiet", "origin");
  let runs = 0;
  const rows: string[] = [];
  const preflight = withPlanPrRefusalMemo(async () => verdicts[Math.min(runs++, verdicts.length - 1)]!, {
    stateDir: join(root, "state"), runtimeRoot: code.clone.dir, clock: { ...systemClock, iso: () => "2026-12-14T00:00:00.000Z" },
    log: (step) => rows.push(step),
  });
  const candidate = () => plan.clone.git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", `candidate ${Date.now()}`).trim();
  return {
    rows, runs: () => runs, candidate, code,
    check: (sha: string, codeRoot = code.clone.dir) => preflight(plan.clone.dir, sha, { ...pr, codeRoot }) as Promise<RememberedPreflightResult>,
    advanceCode: () => {
      code.clone.git("commit", "--quiet", "--allow-empty", "-m", "code moves");
    },
  };
}

test("W1-T16884 criterion 1: a lint-plan refusal of the same tree, main and code root is answered without running again", async t => {
  const f = fixture(t, [LINT_RED]);
  const first = await f.check(f.candidate());
  const second = await f.check(f.candidate()); // a fresh commit sha of the same tree, as the landing's commit-tree makes
  assert.equal(f.runs(), 1);
  assert.deepEqual({ ...second, remembered_at: undefined }, { ...first, remembered_at: undefined });
  assert.equal(second.ok, false);
  assert.equal(second.remembered_at, "2026-12-14T00:00:00.000Z");
  assert.deepEqual(f.rows, ["plan_pr.preflight_refusal_reused"]);
});

test("W1-T16884 criterion 2: a moved code root runs the preflight again", async t => {
  const f = fixture(t, [LINT_RED, LINT_RED]);
  await f.check(f.candidate());
  f.advanceCode();
  await f.check(f.candidate());
  assert.equal(f.runs(), 2);
});

test("W1-T16884 criterion 3: a green verdict, a task-id refusal and an unreadable check are never remembered", async t => {
  const taskId: PlanPrPreflightResult = { ok: false, unreadable: [], failures: [{ check: "task-id-existence", firstLine: "held" }] };
  const unreadable: PlanPrPreflightResult = { ...LINT_RED, unreadable: [{ check: "shard-census", firstLine: "absent" }] };
  for (const verdict of [{ ok: true, failures: [], unreadable: [] }, taskId, unreadable] satisfies PlanPrPreflightResult[]) {
    const f = fixture(t, [verdict]);
    await f.check(f.candidate());
    await f.check(f.candidate());
    assert.equal(f.runs(), 2);
  }
});

test("W1-T16884 criterion 4: a key input that cannot be read runs the preflight every time", async t => {
  const f = fixture(t, [LINT_RED]);
  const missing = join(f.code.clone.dir, "no-such-checkout");
  await f.check(f.candidate(), missing);
  await f.check(f.candidate(), missing);
  assert.equal(f.runs(), 2);
});
