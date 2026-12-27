// @source-text-subject: compiler diagnostics of the files W1-T19437 and W1-T19448 cleaned, named here once.
// @census-reads: scripts/clock-signature-ratchet.mjs scripts/generate-agents-md.mjs scripts/state-citation-check.mjs
// @census-reads: scripts/test-repo-root-codemod.mjs src/cli/commands/daemon.ts src/cli/commands/fix.ts
// @census-reads: src/cli/commands/review.ts src/cli/commands/sweep.ts src/lib/affected-suites.ts
// @census-reads: src/lib/agent-view.ts src/lib/autonomy.ts src/lib/cash-allowance-lock.ts
// @census-reads: src/lib/cash-invoice-reconcile.ts src/lib/ci-parity.ts src/lib/commit-message.ts
// @census-reads: src/lib/composition-root.ts src/lib/coverage-improvement.ts src/lib/daemon.ts src/lib/fleet-lane.ts
// @census-reads: src/lib/gh-read-broker.ts src/lib/git-lock-reclaim.ts src/lib/host-memory-shadow.ts src/lib/inbox.ts
// @census-reads: src/lib/local-qualification-receipt.ts src/lib/machine-filing-judge.ts
// @census-reads: src/lib/measurement-cadence.ts src/lib/model-canary-pilot-budget.ts src/lib/onboard/recon.ts
// @census-reads: src/lib/own-files-hold.ts src/lib/panel-actions.ts src/lib/panel-graph.ts src/lib/plan-architect.ts
// @census-reads: src/lib/plan-gardener.ts src/lib/plan-pr-emitter.ts src/lib/product-plan-operation.ts
// @census-reads: src/lib/product-repository.ts src/lib/queue-judge-gardener.ts src/lib/read-model-consistency.ts
// @census-reads: src/lib/read-model-worker.ts src/lib/reader-agreement.ts src/lib/report-commands.ts src/lib/retro.ts
// @census-reads: src/lib/review-capacity.ts src/lib/review.ts src/lib/risk-judge-eval.ts src/lib/scout-gardener.ts
// @census-reads: src/lib/selector-shadow-gardener.ts src/lib/source-size-followup.ts src/lib/status-board.ts
// @census-reads: src/lib/sweep.ts src/lib/tick-read-worker.ts src/run-task.ts src/spike.ts
// @census-reads: src/cli/commands/run-task-verb.ts src/lib/config.ts src/lib/serve.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { serverFS } from "typescript/fs";
import { API } from "typescript/sync";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** The files the `@census-reads:` lines above name, so the check and the declaration cannot differ. */
const CLEANED = readFileSync(import.meta.filename, "utf8").split("\n")
  .filter((line) => line.startsWith("// @census-reads:")).flatMap((line) => line.split(" ").slice(2));

/** A value never read, a whole import unused, a type never used, a whole pattern unused. */
const UNUSED_CODES = new Set([6133, 6192, 6196, 6198]);
const CONTROL = 'import { dirname as unusedControl } from "node:path";\n/** {@link unusedControl} */\n';

/** Unused names per file, counted as CodeQL counts them: a name that only a doc comment mentions is unused. */
function unusedNames(prefix = ""): string[] {
  const configPath = join(REPO_ROOT, ".swept-sources.tsconfig.json");
  const files = CLEANED.map((file) => join(REPO_ROOT, file));
  const config = JSON.stringify({ extends: "./tsconfig.json", files, include: [],
    compilerOptions: { noUnusedLocals: true, noEmit: true, allowJs: true, checkJs: true } });
  const read = (file: string) => (prefix + readFileSync(file, "utf8")).replace(/@(?=(?:link|linkcode|linkplain|see)\b)/g, "#");
  const api = new API({
    cwd: REPO_ROOT,
    fs: {
      directoryExists: serverFS.useOS, getAccessibleEntries: serverFS.useOS, realpath: serverFS.useOS, stat: serverFS.useOS,
      writeFile: serverFS.noop, removeFile: serverFS.noop,
      fileExists: (file) => file === configPath ? true : serverFS.useOS,
      readFile: (file) => file === configPath ? config : files.includes(file) ? read(file) : serverFS.useOS,
    },
  });
  try {
    using snapshot = api.createSnapshot({ openProjects: [configPath] });
    const project = snapshot.getConfiguredProject(configPath);
    assert.ok(project, "the compiler must load the swept files");
    return files.flatMap((file, i) => {
      assert.ok(project.program.getSourceFile(file), `the compiler must load ${CLEANED[i]}`);
      return project.program.getSemanticDiagnostics(file).filter(({ code }) => UNUSED_CODES.has(code))
        .map(({ text }) => `${CLEANED[i]}: ${text}`);
    });
  } finally {
    api.close();
  }
}

test("W1-T19437 criterion 1: the swept sources declare no unused import or local", () => {
  assert.ok(CLEANED.includes("src/run-task.ts"), "the check must read its own list");
  assert.deepEqual(unusedNames(), []);
});

test("W1-T19448 criterion 1: the three files left for later declare no unused import or local", () => {
  const last = ["src/cli/commands/run-task-verb.ts", "src/lib/config.ts", "src/lib/serve.ts"];
  assert.deepEqual(last.filter((file) => !CLEANED.includes(file)), [], "the check must read all three");
  assert.deepEqual(unusedNames().filter((line) => last.includes(line.split(":")[0]!)), []);
});

test("W1-T19437: the count sees an unused import in every swept file, also one a doc comment mentions", () => {
  const found = unusedNames(CONTROL).filter((line) => line.includes("unusedControl"));
  assert.deepEqual(found.map((line) => line.split(":")[0]), CLEANED);
});
