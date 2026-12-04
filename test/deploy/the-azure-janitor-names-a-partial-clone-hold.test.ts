/**
 * W1-T15931: on a Git without --no-lazy-fetch (Azure's 2.43), deploy/workspace-retirement-guard.sh's
 * rmd_retirement_git returns 128 for any promisor config, so no read can fetch objects. The preserve-retire
 * scan in deploy/rmd-host-cleanup.sh logged that hold as "Git metadata is unreadable or missing", and 11
 * healthy partial clones on the host read as broken worktrees. The REAL script runs here against a fixture
 * whose `git` refuses --no-lazy-fetch the way 2.43 does, so the test means the same on any runner's Git.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { age, git, run } from "#test/helpers/host-cleanup-fixture.js";
import { cloneAt, phaseFixture, type PhaseFixture } from "#test/helpers/host-cleanup-phases.js";

/** A `git` ahead of the real one that rejects --no-lazy-fetch, as Git 2.43 does. */
function olderGit(fx: PhaseFixture): string {
  const bin = join(fx.root, "older-git-bin");
  mkdirSync(bin, { recursive: true });
  const real = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/bash\nif [ "$1" = --no-lazy-fetch ]; then exit 129; fi\nexec '${real}' "$@"\n`, { mode: 0o755 });
  return bin;
}

function passOnOlderGit(fx: PhaseFixture, root: string) {
  return run(fx, {
    ...fx.env,
    PATH: `${olderGit(fx)}:${fx.env.PATH ?? process.env.PATH ?? "/usr/bin:/bin"}`,
    RMD_CLEANUP_PRESERVE_ROOTS: root,
    RMD_CLEANUP_DUMP_ROOTS: "",
  });
}

function copies(fx: PhaseFixture): string[] {
  return existsSync(fx.preserved) ? readdirSync(fx.preserved) : [];
}

/** Two idle units: a clone with a promisor remote, and a linked worktree whose registration is gone. */
function units(fx: PhaseFixture): { root: string; partial: string; orphan: string } {
  const root = join(fx.root, "units");
  mkdirSync(root, { recursive: true });
  const partial = cloneAt(fx, join(root, "rmd-loop-residual"));
  git(partial, "config", "remote.origin.promisor", "true");
  const lender = cloneAt(fx, join(fx.root, "lender"));
  const orphan = join(root, "orphan-wt");
  git(lender, "worktree", "add", "--quiet", "-b", "orphan", orphan, "main");
  execFileSync("rm", ["-rf", join(lender, ".git", "worktrees", "orphan-wt")]);
  for (const u of [partial, orphan]) age(u, 13);
  return { root, partial, orphan };
}

test("W1-T15931 criterion 1: a partial clone is held as a partial clone", () => {
  const fx = phaseFixture();
  const { root, partial, orphan } = units(fx);
  const r = passOnOlderGit(fx, root);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.match(r.stdout, new RegExp(`KEEP ${partial}: preserve-then-retire hold: partial clone: this Git cannot read it without fetching`));
  assert.doesNotMatch(r.stdout, new RegExp(`KEEP ${partial}: .*Git metadata is unreadable or missing`));
  // control: metadata that really is gone keeps its own reason
  assert.match(r.stdout, new RegExp(`KEEP ${orphan}: preserve-then-retire hold: history-unrecoverable: Git metadata is unreadable or missing`));
});

test("W1-T15931 a partial clone is still held, not retired", () => {
  const fx = phaseFixture();
  const { root, partial } = units(fx);
  const r = passOnOlderGit(fx, root);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(existsSync(join(partial, ".git")), true, `the partial clone stays whole:\n${r.stdout}`);
  assert.doesNotMatch(r.stdout, new RegExp(`REMOVE ${partial}`));
  assert.equal(copies(fx).filter((n) => n.includes("rmd-loop-residual")).length, 0, "nothing is copied for a held unit");
});
