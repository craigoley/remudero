// W1-T20490: a build that added a `rmd` verb was refused for console parity because the harness left the
// verb's registration rows out of its commit, and its repair prompt told it those files were out of reach.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { renderPreopenGatePrompt } from "#src/lib/preopen-gate.js";
import { commitWorkerEdits } from "#test/helpers/run-task-test.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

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

test("W1-T20490: the symptom is still recorded when its failure occurs", (t) => {
  // A row for a verb the build does not add stays out, so parity stays red and the open is still refused and
  // ledgered (test/worker/run-task/ci-friction-remedy-077a3aef1f0368e1.test.ts drives that row).
  const other = build(t, "unrelated");
  assert.deepEqual([...commitWorkerEdits(other.repo.dir, [REGISTRY], "feat: add a verb").undeclared].sort(), [BASELINE, TABLE]);
  // A verb whose COMMANDS edit is itself left out of the commit admits no row either.
  const left = build(t, "added");
  left.write("src/other.ts", "export {};\n");
  assert.deepEqual([...commitWorkerEdits(left.repo.dir, ["src/other.ts"], "feat: other").undeclared].sort(),
    [BASELINE, TABLE, REGISTRY]);
});
