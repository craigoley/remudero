import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { decidePlanArchitect, parsePlanVerdict } from "#src/lib/plan-architect.js";
import { readLedgerLines } from "#src/lib/status.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { planCommand } from "#test/helpers/run-task-test.js";

const sessionId = "planner-no-verdict-session";

async function runWithoutVerdict(t: TestContext, editedFile?: string) {
  const root = ownedFixtureDir(t, "planner-no-verdict").dir;
  const config = { root, installRoot: REPO_ROOT, claudeBin: "/bin/true" };
  t.mock.method(console, "log", () => {});

  let origin: GitRepo | undefined;
  let spawns = 0;
  const code = await withGhShim([{ when: "pulls?state=open", stdout: "[]" }], () =>
    planCommand(["--mode=create", "Plan the new initiative"], {
      config,
      plannerHostGitCredential: async (repository) => {
        const [, repo] = repository.split("/");
        assert.ok(repo);
        const fixture = originWithClone(join(root, "repos", repo), {
          scope: t,
          seed: { "plan/tasks.yaml": "[]\n", "MASTER-PLAN.md": "# Plan\n" },
        });
        origin = fixture.origin;
        fixture.clone.git("config", "user.name", "Planner fixture");
        fixture.clone.git("config", "user.email", "planner-fixture@example.invalid");
        return { kind: "ambient", registryPath: join(root, "no-registry.yaml") };
      },
      spawn: async ({ cwd }) => {
        spawns++;
        if (editedFile) writeFileSync(join(cwd, editedFile), "unfinished draft\n");
        return workerResult({ sessionId, text: "I researched the initiative and ran out of time." });
      },
      prCreateExec: () => assert.fail("a planner without a verdict must not open a PR"),
    }));
  assert.ok(origin);
  // ledger-read-intent: live
  const rows = readLedgerLines(ledgerPathFor(config));
  return { code, spawns, rows, remainingClaims: origin.git("for-each-ref", "refs/rmd-id") };
}

test("no-verdict planner outcome records evidence, owner and a route", async (t) => {
  const { code, rows, remainingClaims } = await runWithoutVerdict(t);
  assert.equal(code, 1);
  const error = rows.find((row) => row.step === "plan.error");
  assert.ok(error);
  assert.match(String(error.error), /Owner: requesting operator\./);
  assert.match(String(error.error), /Fallback: .*file a plan-only PR manually/);
  assert.match(String(error.error), /state\/ledger\.ndjson/);
  assert.match(String(error.error), /plan\.synthesized.*plan\.id_minted.*task_id\.reservation_releas/);

  const run = rows.filter((row) => row.run_id === error.run_id);
  assert.equal(run.find((row) => row.step === "plan.synthesized")?.session_id, sessionId);
  const reserved = run.find((row) => row.step === "plan.id_minted")?.reserved;
  assert.ok(Array.isArray(reserved) && reserved.length > 0);
  const released = run.filter((row) => row.step === "task_id.reservation_released");
  assert.deepEqual(released.map((row) => row.reserved_id).sort(), [...reserved].sort());
  assert.equal(remainingClaims, "");
});

test("no-verdict retry and follow-up routes are bounded", async (t) => {
  const { code, spawns, rows } = await runWithoutVerdict(t, "stray.txt");
  assert.equal(code, 1);
  assert.equal(spawns, 1);
  const errors = rows.filter((row) => row.step === "plan.error");
  assert.equal(errors.length, 1);
  assert.match(String(errors[0].error), /outside plan scope.*stray\.txt/);
  assert.match(String(errors[0].error), /Fallback: .*0 automatic retries/);
  assert.equal(rows.some((row) => row.step === "plan.relint" || row.step === "pr.opened"), false);

  const recognized = decidePlanArchitect({ verdict: parsePlanVerdict("CLEAR: covered"), changedFiles: ["stray.txt"] });
  assert.deepEqual(recognized, {
    action: "error",
    reason: "plan worker touched file(s) outside plan scope (plan/** or MASTER-PLAN.md): stray.txt",
  });
});
