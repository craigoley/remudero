import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parseTasksFromYaml, readTaskPrecondition } from "#src/lib/plan.js";
import { preDispatchContractRevision, readPriorRefusal } from "#src/lib/dispatch-repair.js";
import { proofScopeViolations, publicationHoldMessage } from "#src/lib/task-linter.js";
import { branchOnOrigin, commitFile, runFixture } from "#test/scope-guard-overrun.test.js";

const plan = (extra = "") => `- id: T-SCOPE
  title: publication hold probe
  repo: remudero
  type: implement
  verify: auto
  risk: high
  band_meaning: span
  origin: architect
  status: queued
  files: [src/lib/daemon.ts, src/lib/plan.ts, src/lib/task-linter.ts, README.md]
${extra}`;

test("an-out-of-scope-or-unmet-precondition-run-is-held-unpublished.test.ts", async (t) => {
  const help = readTaskPrecondition(["--help"]).trim();
  const runAt = 1785000300000;
  const notBefore = new Date(runAt + 60_000).toISOString();
  for (const kind of ["scope", "precondition", "not_before", "recovery_failure", "issue_failure", "healthy"] as const) {
    await t.test(kind, async () => {
      const extra = kind === "precondition" ? "  precondition: {read: [--help], expect: deliberately-unmatched}\n"
        : kind === "not_before" ? `  not_before: ${notBefore}\n`
        : kind === "healthy" ? `  precondition: {read: [--help], expect: ${JSON.stringify(help)}}\n`
        : "";
      let lock: string | undefined;
      const taskPlan = plan(extra);
      const r = await runFixture({
        ts: runAt, prefix: "publication-held-", plan: taskPlan, recordPublication: true,
        issueFailure: kind === "issue_failure",
        implement: (cwd) => {
          if (kind === "scope" || kind === "issue_failure") {
            commitFile(cwd, "test/first-existing.test.ts", "changed first test\n");
            commitFile(cwd, "test/second-existing.test.ts", "changed second test\n");
          } else commitFile(cwd, "src/lib/daemon.ts", "publication probe\n");
          if (kind === "recovery_failure") {
            commitFile(cwd, "test/outside.test.ts", "outside\n");
            const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
            lock = join(git("rev-parse", "--git-common-dir"), "refs/rmd-recovery/held", git("branch", "--show-current"), `${git("rev-parse", "HEAD")}.lock`);
            mkdirSync(join(lock, ".."), { recursive: true });
            writeFileSync(lock, "fixture owns this lock\n");
          }
        },
      });
      try {
        const rows = r.ledger.filter(row => row.step === "run.publication_held");
        if (kind === "healthy") {
          assert.equal(rows.length, 0);
          assert.deepEqual(r.publications, ["push", "push", "pr"]);
          assert.equal(branchOnOrigin(r.root, r.branch), true);
          return;
        }
        assert.deepEqual(r.publications, []);
        assert.equal(r.prUrl, undefined);
        assert.equal(r.verdict, "failed");
        assert.equal(branchOnOrigin(r.root, r.branch), false);
        if (kind === "recovery_failure") {
          assert.equal(rows.length, 0);
          assert.ok(existsSync(r.worktree));
          assert.equal(r.issues.length, 0);
          assert.equal(readPriorRefusal(join(r.root, "state"), "T-SCOPE"), undefined);
          assert.match(String(r.ledger.find(row => row.step === "verdict")?.reason), /recovery ref failed/);
          return;
        }
        assert.equal(rows.length, 1);
        const held = rows[0];
        const prior = readPriorRefusal(join(r.root, "state"), "T-SCOPE");
        assert.equal(prior?.escalated, true);
        assert.equal(prior?.preDispatchContractRevision, preDispatchContractRevision(parseTasksFromYaml(taskPlan, "publication fixture")[0]));
        assert.equal(held.task, "T-SCOPE");
        assert.equal(held.branch, r.branch);
        assert.deepEqual(held.declared_files, ["src/lib/daemon.ts", "src/lib/plan.ts", "src/lib/task-linter.ts", "README.md"]);
        assert.equal(held.recovery_ref, `refs/rmd-recovery/held/${r.branch}/${held.head_sha}`);
        assert.equal(held.restore_command, `git push origin ${held.recovery_ref}:refs/heads/${r.branch}`);
        if (kind === "scope" || kind === "issue_failure") {
          assert.deepEqual(held.out_of_scope, ["test/first-existing.test.ts", "test/second-existing.test.ts"]);
          assert.equal(held.owner, "plan: a separately merged files: amendment");
          assert.equal(held.wake, "origin/main's task files: covers every out_of_scope path");
        } else {
          assert.deepEqual(held.out_of_scope, []);
          assert.equal((held.unmet_precondition as { reason: string }).reason,
            kind === "not_before" ? "not-before" : "unexpected-result");
          assert.equal(held.owner, kind === "not_before" ? "not_before" : "rmd --help");
          assert.equal(held.wake, kind === "not_before" ? `the clock reaches ${notBefore}` : "the precondition read returns expect");
        }
        assert.equal(r.issues.length, kind === "issue_failure" ? 0 : 1);
        if (kind !== "issue_failure") assert.ok(r.issues[0].includes(publicationHoldMessage(held)));
        const repo = join(r.root, "repos", "remudero");
        execFileSync("git", ["-C", repo, "worktree", "remove", "--force", r.worktree]);
        assert.equal(execFileSync("git", ["-C", repo, "rev-parse", String(held.recovery_ref)], { encoding: "utf8" }).trim(), held.head_sha);
      } finally {
        if (lock) rmSync(lock, { force: true });
        rmSync(r.root, { recursive: true, force: true });
      }
    });
  }
});

test("publication hold guidance names the hold and its recovery ref", () => {
  const task = parseTasksFromYaml(plan(), "publication guidance fixture")[0];
  task.acceptance = [{ claim: "a scoped proof", proof: "unit test: test/outside.test.ts" }];
  const [violation] = proofScopeViolations(task);
  assert.match(violation.message, /holds publication and keeps a local recovery ref/);
  assert.match(violation.message, /run\.publication_held/);
  assert.match(violation.message, /For an in-scope diff with met publication preconditions, it does NOT refuse publication: it pushes the branch/);
  assert.throws(() => publicationHoldMessage({ step: "verdict" }), /expected a publication hold receipt/);
});
