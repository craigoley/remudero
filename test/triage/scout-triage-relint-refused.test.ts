import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";

import { withGhShim } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { readLedger, workerResult } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { triageCommand } from "#test/helpers/run-task-test.js";

const FEEDBACK_ID = "fb-triage-relint-refused";

async function runExhaustedTriage(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "scout-triage-relint-refused");
  const { clone } = originWithClone(join(root, "repos", "remudero"), {
    scope: t,
    seed: {
      "MASTER-PLAN.md": "# Fixture plan\n",
      "plan/tasks.yaml": "[]\n",
      "plan/tasks.d/.gitkeep": "",
      [`plan/feedback/${FEEDBACK_ID}.yaml`]: stringify({
        id: FEEDBACK_ID,
        ts: new Date().toISOString(),
        raw: "Keep the scout result visible after a retry.",
        origin: "human",
        attachments: [],
        status: "new",
      }),
    },
  });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);

  return withGhShim([{ when: "pr list", stdout: "[]" }], async (gh) => {
    const exitCode = await triageCommand([FEEDBACK_ID], {
      config: { root, installRoot: REPO_ROOT, claudeBin: "/usr/bin/true" },
      overlapNote: false,
      lintPlanForReviewFn: async () => ({ ran: true, label: "fixture changed-task lint", checked: 1, violations: [] }),
      spawn: async ({ cwd, prompt }) => {
        const id = /USE EXACTLY `(W\d+-T\d+)`/.exec(prompt)?.[1];
        assert.ok(id, "the draft uses the task id reserved by triage");
        writeFileSync(join(cwd, "plan", "tasks.d", `${id}-scout-retry.yaml`), stringify([{
          id,
          title: "Keep the scout result visible after a retry",
          repo: "remudero",
          origin: `feedback#${FEEDBACK_ID}`,
          depends_on: [],
          type: "implement",
          verify: "auto",
          status: "queued",
          attempts: 0,
          files: ["src/lib/triage.ts", "test/triage.test.ts"],
          design: "Keep the previous result visible while a retry runs.",
          acceptance: [{ claim: "the scout result stays visible during retries", proof: "unit test: test/triage.test.ts" }],
        }]));
        const text = `PROPOSED: file ${id}`;
        return workerResult({ text, blocks: [text] });
      },
    });
    return { exitCode, rows: readLedger(root), githubCalls: gh.calls() };
  });
}

test("W1-T20524 criterion 1: an exhausted triage relint writes the refusal row", async (t) => {
  const { exitCode, rows } = await runExhaustedTriage(t);
  assert.equal(exitCode, 1);
  const refusalRows = rows.filter((row) => row.step === "triage.relint_refused");
  assert.equal(refusalRows.length, 1);
  const [refusal] = refusalRows;
  assert.equal(refusal.stop, "exhausted");
  assert.equal(refusal.attempts, 3);
  assert.deepEqual(refusal.checks, ["design-invariant-proof"]);
  assert.match(String(refusal.violations), /design declares neither .*INVARIANT.* nor .*NO-INVARIANTS/);
});

test("W1-T20524 criterion 2: an exhausted triage relint opens no PR", async (t) => {
  const { rows, githubCalls } = await runExhaustedTriage(t);
  assert.ok(rows.some((row) => row.step === "triage.relint_refused" && row.stop === "exhausted"));
  assert.ok(!rows.some((row) => row.step === "pr.opened"));
  assert.deepEqual(githubCalls.filter((call) => /\bpr create\b/.test(call)), []);
});
