// The tsx CLI listens on a socket under /tmp, which the worker sandbox refuses (`listen EPERM`). `node --import tsx`
// loads the same transform in the one process and opens no socket.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

const { scripts } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };

/** Every script that ran the tsx CLI, with the file and arguments it must keep. */
const REWRITTEN: Readonly<Record<string, string>> = {
  "lint-plan": "src/run-task.ts lint-plan",
  "cli-reference": "scripts/generate-cli-reference.mjs",
  "agents-md": "scripts/generate-agents-md.mjs",
  "agents-md:check": "scripts/generate-agents-md.mjs --check",
  "rule15-precheck": "scripts/rule15-precheck.mjs",
  "rule25-precheck": "scripts/rule25-precheck.mjs",
  "cli-reference:check": "scripts/generate-cli-reference.mjs --check",
  "proof-dialect": "scripts/generate-proof-dialect.mjs",
  "capability-snapshot": "scripts/generate-capability-snapshot.mjs",
  "capability-snapshot:check": "scripts/generate-capability-snapshot.mjs --check",
  spike: "src/spike.ts",
};

test("W1-T18460 criterion 1: every package.json script that ran the tsx CLI now runs node --import tsx", () => {
  // Any command in a chain counts, so `a && tsx b` is caught too.
  const throughTheCli = Object.entries(scripts).filter(([, command]) => /(?:^|[;&|]\s*)(?:npx\s+)?tsx\s/.test(command));
  assert.deepEqual(throughTheCli, []);
  for (const name of Object.keys(REWRITTEN)) assert.match(scripts[name] ?? "", /^node --import tsx /, name);
});

test("W1-T18460 criterion 2: cli-reference:check is node --import tsx scripts/generate-cli-reference.mjs --check", () => {
  assert.equal(scripts["cli-reference:check"], "node --import tsx scripts/generate-cli-reference.mjs --check");
});

test("W1-T18460 criterion 3: each rewritten script keeps its file and arguments in order and the script-name set is unchanged", () => {
  const kept = Object.keys(REWRITTEN).map((name) => [name, scripts[name]?.replace(/^(?:node --import )?tsx /, "")]);
  assert.deepEqual(kept, Object.entries(REWRITTEN));
});
