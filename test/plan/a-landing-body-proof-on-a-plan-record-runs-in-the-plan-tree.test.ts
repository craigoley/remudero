import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { bodyProofCwdFor, planPrPreflightAsync } from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const GREEN = async () => ({ status: 0, output: "fixture check passed" });
const CHECKS = { lintPlan: GREEN, taskIdExistence: GREEN, shardCensus: GREEN };
const RECORD = "plan/feedback/w1-t17661-fixture.yaml";
const MARKER = "w1-t17661-landing-sentinel";

function put(path: string, text: string): void { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); }

/** A plan checkout whose head commit CREATES a feedback record, as the feedback landing does; origin/main lacks it. */
function landing(t: TestContext): string {
  const plan = gitRepo({ scope: t, kind: "w1-t17661-plan" });
  put(join(plan.dir, "plan/tasks.yaml"), "[]\n");
  plan.git("add", "--all"); plan.git("commit", "-qm", "plan base");
  plan.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(join(plan.dir, RECORD), `id: ${MARKER}\nstatus: proposed\n`);
  plan.git("add", "--all"); plan.git("commit", "-qm", "land feedback");
  return plan.dir;
}

test("W1-T17661 a landing's grep proof on a record it creates is judged in the plan tree, not logged unreadable", async t => {
  const cwd = landing(t);
  // No bodyProofRoot: the feedback landing passes none, and the code root (the public checkout) lacks the record.
  const result = await planPrPreflightAsync({ cwd, title: "chore(plan): land feedback", codeRoot: REPO_ROOT,
    body: `Acceptance:\n- the record is landed | grep: ^id: ${MARKER}$ in ${RECORD}\n` }, CHECKS);
  assert.deepEqual(result.unreadable, [], JSON.stringify(result.unreadable));
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test("W1-T17661 a body proof that names no plan record still runs in the code root", () => {
  const input = { cwd: "/plan-tree" };
  assert.equal(bodyProofCwdFor(input, "/code-root", "grep: fixture in src/lib/held.ts"), "/code-root");
  assert.equal(bodyProofCwdFor(input, "/code-root", "unit test: test/plan/a.test.ts"), "/code-root");
  assert.equal(bodyProofCwdFor(input, "/code-root", `grep: ^id: ${MARKER}$ in ${RECORD}`), "/plan-tree");
});

test("W1-T17661 a caller's bodyProofRoot still decides, and with no code root every body proof runs in the plan tree", () => {
  const proof = `grep: ^id: ${MARKER}$ in ${RECORD}`;
  assert.equal(bodyProofCwdFor({ cwd: "/plan-tree", bodyProofRoot: "code" }, "/code-root", proof), "/code-root");
  assert.equal(bodyProofCwdFor({ cwd: "/plan-tree", bodyProofRoot: "plan" }, "/code-root", "grep: fixture in src/lib/held.ts"), "/plan-tree");
  assert.equal(bodyProofCwdFor({ cwd: "/plan-tree" }, undefined, "grep: fixture in src/lib/held.ts"), "/plan-tree");
});
