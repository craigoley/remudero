/**
 * scripts/proof-resolve-precheck.mjs loaded the whole plan on every push to ask whether it holds the pushed task: about
 * 4.7 s here for some 5,600 records, when most pushes build a task filed in ops or not filed at all. It now asks git for
 * the id line first, and loads the plan only when a record may be there.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
// @ts-ignore the executable .mjs module has no declaration file.
import { planMayHoldTask } from "#scripts/proof-resolve-precheck.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function plan(files: Record<string, string>) {
  const repo = gitRepo({ kind: "plan-by-id" });
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  }
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "plan");
  return repo;
}

test("a push of a task the plan does not hold never loads the plan", () => {
  // A record that does not parse makes any load of this plan fail, so the answer below was reached without one.
  const repo = plan({ "plan/tasks.yaml": "[]\n", "plan/tasks.d/W1-T1-broken.yaml": "- id: W1-T1\n  title: [\n" });
  try {
    const judge = (branch: string) => spawnSync(process.execPath, [
      "--import", import.meta.resolve("tsx"), join(REPO_ROOT, "scripts", "proof-resolve-precheck.mjs"),
      "--base", "HEAD", "--head-ref", branch,
    ], { cwd: repo.dir, encoding: "utf8", env: { ...process.env, HOME: repo.dir, NODE_V8_COVERAGE: "" } });
    const absent = judge("run-unfiled-1790000000000");
    assert.equal(absent.status, 0, absent.stderr);
    assert.match(absent.stdout, /SKIP -- unfiled resolves no acceptance criteria at HEAD/);
    const held = judge("run-W1-T1-1790000000000");
    assert.equal(held.status, 2, `a task the plan holds is still read from it: ${held.stdout}${held.stderr}`);
  } finally { repo.cleanup(); }
});

test("a plan may hold a task whenever a record spells its id, or git cannot say", () => {
  const repo = plan({
    "plan/tasks.yaml": '- id: W1-T10\n- {title: x, "id": "W1-T20"}\n',
    "plan/tasks.d/W1-T300-x.yaml": "-  id :  'W1-T300' # note\n",
    "docs/note.md": "id: W1-T7\n",
  });
  try {
    const held = (id: string, rev = "HEAD") => planMayHoldTask(id, repo.dir, rev);
    for (const id of ["W1-T10", "W1-T20", "W1-T300"]) assert.equal(held(id), true, id);
    for (const id of ["W1-T1", "W1-T3", "W1-T30", "W1-T7", "unfiled", "W1-T1."]) assert.equal(held(id), false, id);
    assert.equal(held("W1-T1", "f".repeat(40)), true, "a commit git cannot read is left to the loader, which names it");
    assert.equal(planMayHoldTask("W1-T1", repo.dir, "HEAD", (args: string[]) => ({ status: args[0] === "grep" ? 128 : 0 })), true,
      "a failed search is not a no");
  } finally { repo.cleanup(); }
});
