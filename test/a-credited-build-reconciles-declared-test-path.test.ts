import assert from "node:assert/strict";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { join } from "node:path";
import { lintTask } from "#src/lib/task-linter.js";
import type { Task } from "#src/lib/plan.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const MISSING = "test/w1-t3747-does-not-exist.test.ts";
const PROOF = `unit test: ${MISSING}`;
// @ts-expect-error The gate script is outside the TypeScript project.
const gate = await import("#scripts/acceptance-author-gate.mjs") as {
  evaluateGate: (input: Record<string, unknown>) => { ok: boolean; defect?: string; message: string };
  main: (argv: string[], opts: { root: string }) => void | Promise<void>;
};

function task(over: Partial<Task> = {}): Task {
  return {
    id: "W1-T3747",
    title: "a credited build must reconcile its declared test path",
    repo: "remudero",
    depends_on: [],
    type: "implement",
    verify: "auto",
    risk: "medium",
    status: "queued",
    attempts: 0,
    files: ["src/lib/task-linter.ts", MISSING],
    acceptance: [{ claim: "the declared test is present", proof: PROOF }],
    origin: "architect",
    ...over,
  } as Task;
}

function creditedTestPathViolations(t: Task, opts: Parameters<typeof lintTask>[1] = {}) {
  return lintTask(t, opts).violations.filter((violation) => violation.check === "credited-test-path");
}

test("W1-T3747: a credited build with an absent declared test path is refused", () => {
  const violations = creditedTestPathViolations(task(), {
    creditedBuild: true,
    moduleExists: () => false,
  });
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.check, "credited-test-path");
  assert.equal(violations[0]?.severity, "block");
  assert.match(violations[0]?.message ?? "", new RegExp(MISSING.replaceAll(".", "\\.")));
  assert.equal(
    lintTask(task(), { creditedBuild: true, moduleExists: () => false }).ok,
    false,
    "the aggregate linter must expose the refusal, not leave the exported check dormant",
  );
});

test("W1-T3747: a credited build whose declared test path shipped passes", () => {
  const shipped = "test/task-linter.test.ts";
  const t = task({ files: ["src/lib/task-linter.ts", shipped], acceptance: [{ claim: "the suite shipped", proof: `unit test: ${shipped}` }] });
  assert.deepEqual(
    creditedTestPathViolations(t, { creditedBuild: true, moduleExists: (path) => path === shipped || path === "src/lib/task-linter.ts" }),
    [],
  );
  assert.equal(
    lintTask(t, { creditedBuild: true, moduleExists: (path) => path === shipped || path === "src/lib/task-linter.ts" }).violations.some((v) => v.check === "credited-test-path"),
    false,
  );
  assert.equal(
    creditedTestPathViolations(task(), { creditedBuild: true, moduleExists: () => false }).length,
    1,
    "the passing case must be paired with a live missing-path control so this proof cannot pass on the base linter",
  );
});

test("W1-T3747: a plan-only filing is exempt", () => {
  assert.equal(
    creditedTestPathViolations(task(), { creditedBuild: true, moduleExists: () => false }).length,
    1,
    "the exemption is meaningful only when the credited build path is otherwise refused",
  );
  assert.deepEqual(
    creditedTestPathViolations(task(), {
      creditedBuild: true,
      planOnlyFiling: true,
      moduleExists: () => false,
    }),
    [],
    "a filing may name the test its later implementation will add",
  );
});

test("W1-T3747 wiring: the author-time gate applies the same refusal to a credited trailer", () => {
  const result = gate.evaluateGate({
    body: "Remudero-Task: W1-T3747",
    authorLogin: "a-human",
    trailerResolves: (id: string) => id === "W1-T3747",
    changedPaths: ["src/lib/task-linter.ts", MISSING],
    taskFilesForId: (id: string) => (id === "W1-T3747" ? ["src/lib/task-linter.ts", MISSING] : undefined),
    taskAcceptanceForId: (id: string) => (id === "W1-T3747" ? [{ claim: "the declared test is present", proof: PROOF }] : undefined),
  });
  assert.equal(result.ok, false);
  assert.equal(result.defect, "credited-test-path");
});

const OLD_TEST = "test/old-a.test.ts";
const CONSOLIDATED_TEST = "test/new.test.ts";

async function runConsolidationGate(t: TestContext, proofPaths: readonly string[]) {
  const { dir: root, git } = gitRepo({ scope: t });
  mkdirSync(join(root, "test"));
  mkdirSync(join(root, "plan/tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  writeFileSync(join(root, "plan/tasks.d/W1-T9051.yaml"), [
    "- id: W1-T9051",
    "  title: Consolidate test suites",
    "  repo: remudero",
    "  type: implement",
    "  status: queued",
    "  verify: auto",
    "  risk: low",
    "  depends_on: []",
    `  files: [${OLD_TEST}, ${CONSOLIDATED_TEST}]`,
    "  acceptance:",
    ...proofPaths.flatMap((path) => [
      `    - claim: ${path} contains the test`,
      `      proof: "unit test: ${path}"`,
    ]),
  ].join("\n") + "\n");
  writeFileSync(join(root, OLD_TEST), "// Existing test cases\n");
  git("add", "plan", "test");
  git("commit", "-qm", "file consolidation task and seed its old suite");
  const base = git("rev-parse", "HEAD");

  renameSync(join(root, OLD_TEST), join(root, CONSOLIDATED_TEST));
  git("add", "-A", "test");
  git("commit", "-qm", "consolidate test cases");
  const eventPath = join(root, "event.json");
  writeFileSync(eventPath, JSON.stringify({ pull_request: {
    body: "Remudero-Task: W1-T9051",
    user: { login: "a-human" },
    base: { sha: base },
    head: { sha: git("rev-parse", "HEAD") },
  } }));

  const error = t.mock.method(console, "error", () => {});
  const priorExit = process.exitCode;
  try {
    await gate.main(["--event-path", eventPath], { root });
    return { exitCode: process.exitCode, stderr: error.mock.calls.map(({ arguments: args }) => args.join(" ")).join("\n") };
  } finally {
    process.exitCode = priorExit;
  }
}

test("W1-T9051: a consolidation that deletes a declared test path is not refused by credited-test-path", async (t) => {
  const result = await runConsolidationGate(t, [CONSOLIDATED_TEST]);
  assert.equal(result.exitCode, 0, result.stderr);
});

test("W1-T9051: a proof's test path is still required at head even when the diff deletes it", async (t) => {
  const result = await runConsolidationGate(t, [CONSOLIDATED_TEST, OLD_TEST]);
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /REFUSED \(credited-test-path\)/);
  assert.ok(result.stderr.includes(`${OLD_TEST} is absent`), result.stderr);
});

test("credited test path requires both a recorded deletion and a surviving test proof", () => {
  const t = task({
    files: [OLD_TEST, CONSOLIDATED_TEST],
    acceptance: [{ claim: "the consolidated suite runs", proof: `unit test: ${CONSOLIDATED_TEST}` }],
  });

  const withoutDeletion = creditedTestPathViolations(t, {
    creditedBuild: true,
    moduleExists: (path) => path === CONSOLIDATED_TEST,
  });
  assert.equal(withoutDeletion.length, 1);
  assert.ok(withoutDeletion[0].message.includes(`${OLD_TEST} is absent`));

  const withoutProof = creditedTestPathViolations(t, {
    creditedBuild: true,
    creditedDeletedFiles: [OLD_TEST],
    moduleExists: () => false,
  });
  assert.equal(withoutProof.length, 2);
  assert.ok(withoutProof[0].message.includes(`${OLD_TEST} is absent`));
});
