// W1-T20490: a build that added a `rmd` verb was refused for console parity because the harness left the
// verb's registration rows out of its commit, and its repair prompt told it those files were out of reach.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { renderPreopenGatePrompt } from "#src/lib/preopen-gate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { commitWorkerEdits } from "#test/helpers/run-task-test.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import {
  buildRun, cleanIsolationExec, FIXTURE_OWNER, holdingContainmentExec, OFFLINE_GITHUB,
  readLedger, runTask, TASK_ID, workerResult,
} from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const REGISTRY = "src/run-task.ts";
const TABLE = "scripts/console-parity-ratchet.mjs";
const BASELINE = "scripts/console-parity-baseline.json";
const commands = (verbs: string[]) =>
  `const COMMANDS: readonly CommandSpec[] = [\n${verbs.map((verb) => `  { name: "${verb}" },\n`).join("")}];\n`;
const table = (verbs: string[]) =>
  `export const CLI_ONLY = {\n${verbs.map((verb) => `  "${verb}": "host-local",\n`).join("")}};\n`;
const baseline = (verbs: string[]) =>
  `{\n  "uncoveredVerbs": [\n${verbs.map((verb) => `    "${verb}"`).join(",\n")}\n  ]\n}\n`;

/** A build's worktree: origin/main holds `old`, and the worker has added `added` with rows for `registered`. */
function build(t: TestContext, registered: string) {
  const repo = gitRepo({ kind: "verb-rows-build", scope: t });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  write(REGISTRY, commands(["old"]));
  write(TABLE, table(["old"]));
  write(BASELINE, baseline(["old"]));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "base");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  write(REGISTRY, commands(["added", "old"]));
  write(TABLE, table([registered, "old"]));
  write(BASELINE, baseline([registered, "old"]));
  return { repo, write };
}

test("W1-T20490: pr.open_refused no longer recurs", (t) => {
  const { repo } = build(t, "added");
  const committed = commitWorkerEdits(repo.dir, [REGISTRY], "feat: add a verb");
  assert.deepEqual(committed.undeclared, []);
  assert.deepEqual([...(committed.admittedRegistrations ?? [])].sort(), [BASELINE, TABLE]);
  assert.equal(repo.git("status", "--porcelain"), "", "the gate and the push see the registered verb");

  const detail = "UNMAPPED — neither a console route nor a CLI_ONLY reason (add one):\n  added";
  const step = "ci-checks:console-parity";
  const prompt = renderPreopenGatePrompt([step], true, { [step]: detail });
  assert.match(prompt, /commits\nits NEW row in scripts\/console-parity-ratchet\.mjs, scripts\/console-parity-baseline\.json/);
  assert.doesNotMatch(renderPreopenGatePrompt([step], true, { [step]: "FELL" }), /its NEW row in/);
});

test("W1-T20490: the symptom is still recorded when its failure occurs", async (t) => {
  // Rows for unrelated verbs, or for a COMMANDS edit outside the commit, remain undeclared.
  const other = build(t, "unrelated");
  assert.deepEqual([...commitWorkerEdits(other.repo.dir, [REGISTRY], "feat: add a verb").undeclared].sort(), [BASELINE, TABLE]);
  // A verb whose COMMANDS edit is itself left out of the commit admits no row either.
  const left = build(t, "added");
  left.write("src/other.ts", "export {};\n");
  assert.deepEqual([...commitWorkerEdits(left.repo.dir, ["src/other.ts"], "feat: other").undeclared].sort(),
    [BASELINE, TABLE, REGISTRY]);

  const fx = buildRun("grep: parity-mark in README.md", { installRoot: REPO_ROOT });
  t.after(fx.cleanup);
  const detail = "UNMAPPED — neither a console route nor a CLI_ONLY reason (add one, in scripts/console-parity-ratchet.mjs):\n  added";
  let spawns = 0;
  let gates = 0;
  let creates = 0;
  const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
    config: { ...fx.config, workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, owner: FIXTURE_OWNER, planPath: fx.planPath, handOffAtPrOpen: true,
    github: OFFLINE_GITHUB,
    claimReserver: { mintAnchor: () => "parity-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec,
    otherOpenPrReader: async () => [],
    spawn: async args => {
      if (++spawns === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
      writeFileSync(join(args.cwd, "README.md"), `parity-mark ${spawns}\n`);
      return workerResult({ text: "REPORT\nCOMMIT_MESSAGE: fix(test): retain parity refusal\n" });
    },
    preopenGate: async () => {
      gates++;
      return { kind: "fail", durationMs: 1, failedSteps: ["ci-checks:console-parity"],
        failedDetail: { "ci-checks:console-parity": detail } };
    },
    prCreateExec: () => { creates++; return ""; },
  }));
  assert.equal(gates, 2, "parity still fails after the repair continuation");
  assert.equal(spawns, 3, "recon, implementation, and repair all ran");
  assert.equal(creates, 0);
  assert.equal(result.verdict, "failed");
  const rows = readLedger(fx.root);
  const refusals = rows.filter(row => row.step === "pr.open_refused");
  assert.equal(refusals.length, 1);
  assert.equal(refusals[0]?.refusal_class, "console-parity-unmapped");
  assert.equal(refusals[0]?.reason, detail);
  assert.match(String(refusals[0]?.branch), new RegExp(`^run-${TASK_ID}-`));
  assert.equal(rows.some(row => row.step === "pr.opened" || row.step === "fix.dispatch"), false);
});
