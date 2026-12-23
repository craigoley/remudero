/**
 * W1-T18001: a single approval ran planPrPreflight, the sync form, which never had W1-T14187's inherited-id rule. On
 * 2026-12-22 an approved follow-up was refused for a citation another change had already put on ops main, and was not filed.
 */
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { approvePlanPrPreflight, type PlanPrPreflightChecks } from "#src/lib/plan-pr-emitter.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const GREEN = () => ({ status: 0, output: "fixture check passed" });
const CHECKS: PlanPrPreflightChecks = { lintPlan: GREEN, shardCensus: GREEN, checkProof: () => 0, destinationStateDir: () => undefined };

/** An ops checkout whose main already cites W1-T999 with no reservation and no record, then one commit that files a task. */
function landing(t: TestContext, newRecord: string, opts: { publicPlan?: boolean; parentUnreadable?: boolean } = {}) {
  const ops = opts.publicPlan !== true;
  const code = gitRepo({ scope: t, kind: "approval-ids-code" });
  const put = (root: string, file: string, text: string) => { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), text); };
  const origin = gitRepo({ bare: true, scope: t, kind: "approval-ids-origin" });
  const plan = gitRepo({ scope: t, kind: "approval-ids-plan" });
  plan.addRemote("origin", origin.dir);
  const check = `import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
if (existsSync("plan/unreadable")) { console.error("task-id-existence: could not read the public reservation origin"); process.exit(2); }
const r = spawnSync(process.execPath, [${JSON.stringify(join(REPO_ROOT, "scripts/task-id-existence-check.mjs"))}, "--dir", "plan", "--baseline", ${JSON.stringify(join(code.dir, "baseline.json"))}], { encoding: "utf8" });
process.stdout.write(r.stdout); process.stderr.write(r.stderr); process.exitCode = r.status ?? 2;
`;
  put(code.dir, "baseline.json", "[]\n");
  put(ops ? code.dir : plan.dir, "scripts/task-id-existence-check.mjs", check);
  put(plan.dir, "plan/tasks.yaml", "[]\n");
  put(plan.dir, "plan/tasks.d/W1-T900-held.yaml", "- id: W1-T900\n  note: cites W1-T999 in prose\n");
  if (opts.parentUnreadable) put(plan.dir, "plan/unreadable", "the check cannot run on this tree\n");
  plan.git("add", "--all"); plan.git("commit", "-qm", "main carrying a bad citation");
  plan.git("update-ref", "refs/remotes/origin/main", "HEAD");
  if (opts.parentUnreadable) plan.git("rm", "-q", "plan/unreadable");
  put(plan.dir, "plan/tasks.d/W1-T901-new.yaml", newRecord);
  plan.git("add", "--all"); plan.git("commit", "-qm", "the approval's filing");
  const result = approvePlanPrPreflight({
    cwd: plan.dir, title: "chore(plan): fixture", body: "Acceptance:\n- fixture | grep: fixture in plan/tasks.yaml\n", headRef: "run-APPROVE-fixture", ...(ops ? { codeRoot: code.dir } : {}),
  }, CHECKS);
  const trees = plan.git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree "));
  assert.deepEqual(trees, [`worktree ${realpathSync(plan.dir)}`], "the first-parent tree is removed");
  return { result, idFailures: JSON.stringify(result.failures.filter((f) => f.check === "task-id-existence")) };
}

test("W1-T18001 criterion 1: a single approval into ops passes when the only unresolved id was already on main", (t) => {
  const { result, idFailures } = landing(t, "- id: W1-T901\n  depends_on: [W1-T900]\n");
  assert.equal(idFailures, "[]");
  assert.deepEqual(result.unreadable, []);
  assert.equal(result.ok, true, JSON.stringify(result));
});

test("W1-T18001 criterion 2: a single approval is refused for the unresolved id it adds, and only that id is named", (t) => {
  const { result, idFailures } = landing(t, "- id: W1-T901\n  depends_on: [W1-T998]\n");
  assert.equal(result.ok, false);
  assert.match(idFailures, /W1-T998/);
  assert.doesNotMatch(idFailures, /W1-T999/);
});

test("W1-T18001 criterion 3: invariant:parent-unread-refuses, a single approval stays refused when its parent commit cannot be read", (t) => {
  const { result, idFailures } = landing(t, "- id: W1-T901\n  depends_on: [W1-T900]\n", { parentUnreadable: true });
  assert.equal(result.ok, false);
  assert.match(idFailures, /W1-T999/);
});

test("W1-T18001 criterion 4: invariant:public-whole-tree, a public plan PR is still judged on its whole tree", (t) => {
  const { result, idFailures } = landing(t, "- id: W1-T901\n  depends_on: [W1-T900]\n", { publicPlan: true });
  assert.equal(result.ok, false);
  assert.match(idFailures, /W1-T999/);
});
