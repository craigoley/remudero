// @source-text-subject: the P25 proposal's research conclusion and its cited repository evidence.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("verify the W1-T11097 merge-status research conclusion against cited repository evidence", () => {
  const plan = readFileSync(join(REPO_ROOT, "MASTER-PLAN.md"), "utf8");
  const proposal = plan.split("- P25-RATIFICATION-SCAFFOLD")[1]?.split("- record-location")[0];
  assert.ok(proposal, "P25 proposal exists");
  assert.match(proposal, /W1-T11097 is merged/);
  assert.match(proposal, /https:\/\/github.com\/craigoley\/remudero\/pull\/16284/);
  assert.match(proposal, /merged: true/);
  assert.match(proposal, /merged_at: 2026-11-03T03:30:40Z/);
  assert.match(proposal, /run-W1-T11097-1793650800343/);
  assert.match(proposal, /awaiting operator review/);
  const sha = proposal.match(/`([a-f0-9]{40})`/)?.[1];
  assert.ok(sha, "proposal cites a full repository commit");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: REPO_ROOT, encoding: "utf8" });
  assert.match(git("show", "-s", "--format=%B", sha), /^Remudero-Task: W1-T11097$/m);
  const files = git("diff-tree", "--no-commit-id", "--name-only", "-r", sha).trim().split("\n");
  for (const path of ["src/lib/flow-remedy-gardener.ts", "test/gardeners/a-ladder-remedy-it-cannot-scope-escalates-instead-of-filing.test.ts"]) {
    assert.ok(files.includes(path), `cited commit changes ${path}`);
    assert.ok(proposal.includes(path), `proposal identifies ${path}`);
  }
  assert.match(git("show", `${sha}:src/lib/flow-remedy-gardener.ts`), /export function remedyScopeRefusal/);
});
