/**
 * W1-T17981: a planning run lints its filing before it commits. The lint read only the committed diff, saw nothing, and
 * left the plan-only findings as warnings. The same record then blocked the pull request's own review: wreckterra#127
 * opened with an unproved call site at 13:10Z on 2026-12-22 and held that product's planner for the rest of the day.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TSX_LOADER = pathToFileURL(createRequire(join(REPO_ROOT, "package.json")).resolve("tsx")).href;

/** A record that creates src/drive.ts and names no caller of it: the call-site finding of wreckterra#127. */
const UNPROVED_CALL_SITE = [
  "- id: TARGET-T2", '  title: "a new module the app loads"', "  repo: target", "  depends_on: []", "  type: implement",
  "  verify: auto", "  priority: 0.5", '  origin: "operator-session#w1-t17981-fixture"', "  status: queued", "  attempts: 0",
  "  files: [src/drive.ts, test/drive.test.ts]", "  design: |", "    NO-INVARIANTS: a fixture record with no standing guarantee.",
  "  acceptance:", '    - claim: "the car keeps its speed"', '      proof: "unit test: the car keeps its speed"', "",
].join("\n");

function product(t: TestContext): GitRepo {
  const repo = gitRepo({ scope: t, kind: "w1-t17981", seedCommit: false });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(repo.dir, "plan", "tasks.d", ".gitkeep"), "");
  writeFileSync(join(repo.dir, "src", "app.ts"), "export const app = 1;\n");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "seed");
  return repo;
}

function lint(repo: GitRepo, base: string): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ["--import", TSX_LOADER, join(REPO_ROOT, "src", "run-task.ts"), "lint-plan",
    "--plan", join(repo.dir, "plan", "tasks.yaml"), "--base", base, "--offline", "--repo-root", repo.dir],
  { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, RMD_SELF_SYNC_DONE: "1" }, maxBuffer: 1 << 26, timeout: 300_000 });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const fileRecord = (repo: GitRepo): void =>
  writeFileSync(join(repo.dir, "plan", "tasks.d", "TARGET-T2-a-new-module.yaml"), UNPROVED_CALL_SITE);

const BLOCKED = /^✗ TARGET-T2: 1 violation.*\n\s+\[call-site\]/m;
const WARNED = /⚠ TARGET-T2: \[call-site\]/;

test("W1-T17981: an uncommitted plan filing is refused for what its review would refuse", (t) => {
  const repo = product(t);
  const base = repo.git("rev-parse", "HEAD");
  fileRecord(repo);

  const before = lint(repo, base);
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "file TARGET-T2");
  const review = lint(repo, base);

  assert.match(review.out, BLOCKED, `positive control: the committed filing is refused\n${review.out}`);
  assert.equal(review.status, 1);
  assert.match(before.out, BLOCKED, `the lint before the commit gives the same answer\n${before.out}`);
  assert.equal(before.status, 1);
});

test("W1-T17981 invariant: an uncommitted change with code in it is still not a plan filing", (t) => {
  const repo = product(t);
  const base = repo.git("rev-parse", "HEAD");
  fileRecord(repo);
  writeFileSync(join(repo.dir, "src", "app.ts"), "export const app = 2;\n");

  const mixed = lint(repo, base);

  assert.match(mixed.out, WARNED, mixed.out);
  assert.doesNotMatch(mixed.out, BLOCKED);
});
