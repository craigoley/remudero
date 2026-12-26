import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  checkCliFreshness,
  checkServiceFreshness,
  isCiEnv,
  SELF_SYNC_GUARD_ENV,
  type GitRunner,
} from "../src/lib/self-sync.js";

// ── W1-T79: CLI self-freshness at entry (the #138 incident shape — the runner correct on
// main, but the OPERATOR'S invocation was a stale checkout that predated the merge). Real,
// throwaway git repos (no mocking of git itself), same style as test/run-task.test.ts's
// gitFixture() for the sibling W1-T60 plan-freshness tests — only say/warn/reexec are
// injected spies, so every assertion below exercises ACTUAL git plumbing (fetch, rev-parse,
// status --porcelain, merge-base --is-ancestor, merge --ff-only).

function planYaml(title: string): string {
  return `- id: T1\n  title: "${title}"\n  repo: remudero\n  type: implement\n`;
}

/** A tiny real "origin" repo + a real clone of it. Mirrors test/run-task.test.ts's gitFixture(). */
function gitFixture(): { originDir: string; localDir: string } {
  const root = mkdtempSync(join(tmpdir(), "rmd-self-sync-"));
  const originDir = join(root, "origin");
  const localDir = join(root, "local");
  mkdirSync(join(originDir, "plan"), { recursive: true });
  const git = (dir: string, args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" });
  git(originDir, ["init", "--quiet", "-b", "main"]);
  git(originDir, ["config", "user.email", "test@example.com"]);
  git(originDir, ["config", "user.name", "Test"]);
  writeFileSync(join(originDir, "plan", "tasks.yaml"), planYaml("origin-title"), "utf8");
  // DECISIONS.md is COMMITTED here because it is TRACKED in the real repo, and a test that writes
  // to it is modelling the daemon appending to its own tree (the W1-T255 crash-loop shape). Without
  // this, that write created an UNTRACKED file and the test asserted over a tree production never
  // has — it passed for the wrong reason, and only stopped passing once the dirty predicate started
  // distinguishing tracked from untracked. Committing it makes the fixture mean what it says.
  writeFileSync(join(originDir, "DECISIONS.md"), "# decisions\n", "utf8");
  git(originDir, ["add", "."]);
  git(originDir, ["commit", "--quiet", "-m", "init"]);
  execFileSync("git", ["clone", "--quiet", originDir, localDir], { encoding: "utf8" });
  git(localDir, ["config", "user.email", "test@example.com"]);
  git(localDir, ["config", "user.name", "Test"]);
  return { originDir, localDir };
}

function publishNewCommit(originDir: string, title: string): void {
  writeFileSync(join(originDir, "plan", "tasks.yaml"), planYaml(title), "utf8");
  execFileSync("git", ["add", "."], { cwd: originDir });
  execFileSync("git", ["commit", "--quiet", "-m", title], { cwd: originDir });
}

function headSha(dir: string): string {
  return execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
}

/** Recording spies for say/warn/reexec, plus a real repoDir-scoped git runner (default deps'
 *  own shape) so a test can still assert "git was never called" by wrapping it. */
function spies(localDir: string) {
  const sayCalls: string[] = [];
  const warnCalls: string[] = [];
  const logCalls: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let reexecCalls = 0;
  const realGit: GitRunner = (args) => execFileSync("git", ["-C", localDir, ...args], { encoding: "utf8" });
  return {
    sayCalls,
    warnCalls,
    logCalls,
    get reexecCalls() {
      return reexecCalls;
    },
    deps: {
      git: realGit,
      say: (msg: string) => sayCalls.push(msg),
      warn: (msg: string) => warnCalls.push(msg),
      log: (step: string, extra?: Record<string, unknown>) => logCalls.push({ step, extra }),
      reexec: () => {
        reexecCalls += 1;
      },
    },
  };
}

// ── AC1: clean + behind + ff-possible -> ff-pull invoked, re-exec invoked exactly once ──────

test("checkCliFreshness: clean checkout behind origin/main (ff-possible) merges --ff-only, prints the sync line naming both shas, and re-execs exactly once (the #138 incident shape)", () => {
  const { originDir, localDir } = gitFixture();
  const oldSha = headSha(localDir);
  publishNewCommit(originDir, "PUBLISHED");

  const { sayCalls, warnCalls, logCalls, deps } = spies(localDir);
  const result = checkCliFreshness(localDir, {}, deps);

  assert.equal(result.status, "synced");
  const newSha = headSha(localDir);
  assert.notEqual(newSha, oldSha, "local HEAD must have actually advanced (a real ff-merge happened)");
  assert.equal(
    readFileSync(join(localDir, "plan", "tasks.yaml"), "utf8"),
    planYaml("PUBLISHED"),
    "the ff-merge must have actually landed the new content in the working tree",
  );
  assert.equal(sayCalls.length, 1, "exactly one sync line printed");
  assert.match(sayCalls[0], /^### rmd self-sync: /);
  assert.ok(sayCalls[0].includes(oldSha.slice(0, 7)), "sync line names the OLD sha");
  assert.ok(sayCalls[0].includes(newSha.slice(0, 7)), "sync line names the NEW sha");
  assert.equal(warnCalls.length, 0, "no refusal on the happy path");
  assert.equal(logCalls.length, 0, "W1-T486's log sink is refusal-only -- a successful sync ledgers nothing");
  if (result.status === "synced") {
    assert.equal(result.oldSha, oldSha);
    assert.equal(result.newSha, newSha);
  }
});

// The re-exec callback itself must be called exactly once — a real caller wires it to spawn
// a fresh process with the loop-guard env set; this proves the CALLING contract, the guard
// env's actual effect is proven separately below (AC4).
test("checkCliFreshness: reexec() is invoked exactly once on a successful sync, never more", () => {
  const { originDir, localDir } = gitFixture();
  publishNewCommit(originDir, "PUBLISHED");
  const { deps } = spies(localDir);
  let calls = 0;
  checkCliFreshness(localDir, {}, { ...deps, reexec: () => (calls += 1) });
  assert.equal(calls, 1);
});

// ── AC2: dirty or diverged -> never mutated, refusal carries the exact remedy ───────────────

test("checkCliFreshness: a DIRTY checkout behind origin/main is never mutated -- refuses with `git pull --ff-only` guidance, non-zero-signaling status, no reexec", () => {
  const { originDir, localDir } = gitFixture();
  const oldSha = headSha(localDir);
  publishNewCommit(originDir, "PUBLISHED");
  // Uncommitted local edit -- dirty working tree.
  writeFileSync(join(localDir, "plan", "tasks.yaml"), planYaml("DIRTY-LOCAL"), "utf8");

  const { sayCalls, warnCalls, logCalls, deps } = spies(localDir);
  const result = checkCliFreshness(localDir, {}, deps);

  assert.equal(result.status, "refused");
  if (result.status === "refused") {
    assert.equal(result.reason, "dirty");
    assert.match(result.message, /git pull --ff-only/);
  }
  assert.equal(headSha(localDir), oldSha, "HEAD must not move -- no merge attempted on a dirty tree");
  assert.equal(
    readFileSync(join(localDir, "plan", "tasks.yaml"), "utf8"),
    planYaml("DIRTY-LOCAL"),
    "the dirty local edit survives untouched",
  );
  assert.equal(sayCalls.length, 0, "no sync line -- nothing was synced");
  assert.equal(warnCalls.length, 1);
  assert.match(warnCalls[0], /git pull --ff-only/, "stderr guidance carries the exact remedy command");

  // W1-T486: the dirty refusal now leaves exactly one ledger-shaped row, carrying a COUNT of
  // dirty paths -- never the paths themselves (a dirty tree can hold customer/credential material).
  assert.equal(logCalls.length, 1, "exactly one row per distinct refusal reason per process");
  assert.equal(logCalls[0].step, "self_sync.refused");
  assert.equal(logCalls[0].extra?.reason, "dirty");
  assert.equal(logCalls[0].extra?.old_sha, oldSha);
  assert.equal(logCalls[0].extra?.new_sha, headSha(originDir), "the row names origin's sha too, same as the warn() message");
  assert.equal(logCalls[0].extra?.count, 1, "one dirty path in the fixture -- the count must reflect it, not a guess");
  for (const key of Object.keys(logCalls[0].extra ?? {})) {
    assert.doesNotMatch(key, /path/i, "the row must never carry path content, only a count");
  }
  assert.ok(
    !JSON.stringify(logCalls[0].extra).includes("tasks.yaml"),
    "the dirty file's NAME must never appear in the ledgered row",
  );
});

test("checkCliFreshness: a DIVERGED (non-ff) checkout is never mutated -- refuses, no merge attempted, reexec never called", () => {
  const { originDir, localDir } = gitFixture();
  publishNewCommit(originDir, "PUBLISHED-ON-ORIGIN");
  // Local makes its OWN unpublished commit -- clean working tree, but now HEAD is no longer
  // an ancestor of origin/main (both sides have unique commits): a real, non-ff divergence.
  writeFileSync(join(localDir, "plan", "tasks.yaml"), planYaml("LOCAL-ONLY-COMMIT"), "utf8");
  execFileSync("git", ["-C", localDir, "add", "."]);
  execFileSync("git", ["-C", localDir, "commit", "--quiet", "-m", "local work"]);
  const oldSha = headSha(localDir);

  const { sayCalls, warnCalls, logCalls, deps } = spies(localDir);
  let reexecCalls = 0;
  const result = checkCliFreshness(localDir, {}, { ...deps, reexec: () => (reexecCalls += 1) });

  assert.equal(result.status, "refused");
  if (result.status === "refused") {
    assert.equal(result.reason, "diverged");
    assert.match(result.message, /git pull --ff-only/);
  }
  assert.equal(headSha(localDir), oldSha, "HEAD must not move -- no merge/rebase attempted on divergence");
  assert.equal(sayCalls.length, 0);
  assert.equal(warnCalls.length, 1);
  assert.equal(reexecCalls, 0, "reexec must never be called on a refusal");

  // W1-T486: the diverged reason is now distinguishable from dirty in the ledger, and carries
  // no `count` field -- that field is dirty-only (a diverged-but-clean tree has no path listing).
  assert.equal(logCalls.length, 1);
  assert.equal(logCalls[0].step, "self_sync.refused");
  assert.equal(logCalls[0].extra?.reason, "diverged");
  assert.equal(logCalls[0].extra?.old_sha, oldSha);
  assert.equal(logCalls[0].extra?.new_sha, headSha(originDir));
  assert.equal(logCalls[0].extra?.count, undefined, "diverged never carries a dirty-style count");
});

// ── AC3: up-to-date adds nothing ────────────────────────────────────────────────────────────

test("checkCliFreshness: an up-to-date checkout (fresh clone, HEAD == origin/main) is a total no-op -- no merge, no say, no warn, no reexec", () => {
  const { localDir } = gitFixture(); // a fresh clone's HEAD already equals origin/main
  const before = headSha(localDir);

  const { sayCalls, warnCalls, logCalls, deps } = spies(localDir);
  let reexecCalls = 0;
  const result = checkCliFreshness(localDir, {}, { ...deps, reexec: () => (reexecCalls += 1) });

  assert.equal(result.status, "up-to-date");
  assert.equal(headSha(localDir), before);
  assert.equal(sayCalls.length, 0);
  assert.equal(warnCalls.length, 0);
  assert.equal(reexecCalls, 0);
  assert.equal(logCalls.length, 0, "the non-refusal path never writes a W1-T486 ledger row");
});

// ── AC4: the re-exec cannot loop -- the guard env short-circuits the ENTIRE check ───────────

test("checkCliFreshness: the loop-guard env short-circuits the entire check -- zero git calls, not even a fetch", () => {
  const { originDir, localDir } = gitFixture();
  publishNewCommit(originDir, "PUBLISHED"); // would be ff-possible if the check ran at all

  let gitCalls = 0;
  const throwingGit: GitRunner = () => {
    gitCalls += 1;
    throw new Error("git must never be invoked when the loop-guard env is set");
  };
  let sayCalls = 0;
  let warnCalls = 0;
  let reexecCalls = 0;
  const result = checkCliFreshness(
    localDir,
    { [SELF_SYNC_GUARD_ENV]: "1" },
    {
      git: throwingGit,
      say: () => (sayCalls += 1),
      warn: () => (warnCalls += 1),
      reexec: () => (reexecCalls += 1),
    },
  );

  assert.equal(result.status, "guarded");
  assert.equal(gitCalls, 0, "not even a fetch happens when the guard is set");
  assert.equal(sayCalls, 0);
  assert.equal(warnCalls, 0);
  assert.equal(reexecCalls, 0);
});

// ── Degraded path: a fetch failure is a best-effort UX check, not the fail-closed PLAN gate
// (syncPlanOrRefuse) -- it must never block a command over a network hiccup.

test("checkCliFreshness: a fetch failure degrades to 'do not block the command' rather than refusing every invocation", () => {
  const { localDir } = gitFixture();
  execFileSync("git", ["-C", localDir, "remote", "set-url", "origin", "/no/such/path"]);

  const { sayCalls, warnCalls, deps } = spies(localDir);
  let reexecCalls = 0;
  const result = checkCliFreshness(localDir, {}, { ...deps, reexec: () => (reexecCalls += 1) });

  assert.equal(result.status, "degraded");
  assert.equal(sayCalls.length, 0);
  assert.equal(warnCalls.length, 0);
  assert.equal(reexecCalls, 0);
});

test("checkCliFreshness: a rev-parse failure AFTER a clean fetch also degrades (the HEAD/origin resolution branch), never blocks", () => {
  // fetch succeeds, but resolving HEAD/origin/main throws — a corrupt/absent ref must degrade,
  // not refuse the command (same best-effort contract as the fetch-failure path above).
  const git: GitRunner = (args) => {
    if (args.includes("fetch")) return "";
    throw new Error(`rev-parse unavailable: ${args.join(" ")}`);
  };
  let reexecCalls = 0;
  const result = checkCliFreshness("/some/repo", {}, { git, reexec: () => (reexecCalls += 1) });

  assert.equal(result.status, "degraded");
  if (result.status === "degraded") {
    assert.match(result.reason, /could not resolve HEAD\/origin\/main/);
  }
  assert.equal(reexecCalls, 0, "a degraded resolution never re-execs");
});

// ── W1-T79 CI guard: the CLI-entry auto-sync must NEVER run in CI (the checkout is a PR ref,
// always "diverged"; without this guard every rmd invocation a CI job makes exits 1) ─────────
test("isCiEnv: true for GitHub Actions / the CI convention, false when unset or explicitly falsey", () => {
  assert.equal(isCiEnv({ CI: "true" }), true);
  assert.equal(isCiEnv({ GITHUB_ACTIONS: "true" }), true);
  assert.equal(isCiEnv({ CI: "1" }), true);
  assert.equal(isCiEnv({}), false);
  assert.equal(isCiEnv({ CI: "" }), false);
  assert.equal(isCiEnv({ CI: "false" }), false);
  assert.equal(isCiEnv({ CI: "0" }), false);
});

test("checkCliFreshness: in CI it SKIPS entirely — returns guarded, never fetches, never re-execs (W1-T79 must not break its own gate)", () => {
  let gitCalls = 0;
  const throwingGit: GitRunner = (args) => {
    gitCalls += 1;
    throw new Error(`git must not be called in CI, got: ${args.join(" ")}`);
  };
  let reexecCalls = 0;
  const result = checkCliFreshness("/nonexistent", { CI: "true" }, { git: throwingGit, reexec: () => (reexecCalls += 1) });
  assert.equal(result.status, "guarded");
  assert.equal(gitCalls, 0, "no git call — not even a fetch — so a normal PR checkout never reads as a refusal");
  assert.equal(reexecCalls, 0);
});

// ── W1-T255: a long-running service NEVER exit-1s on tree state ───────────────
// checkServiceFreshness ASSESSES only — dirty and behind are independent facts the caller ledgers;
// it never refuses (that crash-looped the daemon), never re-execs (the deploy supervisor's remit).

test("checkServiceFreshness: a DIRTY working tree assesses dirty=true (never a refusal — dirt never blocks a service)", () => {
  const { localDir } = gitFixture();
  writeFileSync(join(localDir, "plan", "tasks.yaml"), planYaml("origin-title") + "\n# a daemon-written uncommitted change\n", "utf8");
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, true, "a dirty tree is reported, never refused");
    assert.equal(result.behind, null, "same sha as origin — not behind");
  }
});

test("checkServiceFreshness: a CLEAN checkout behind origin/main assesses behind (leave catch-up to the deploy supervisor), never re-execs", () => {
  const { originDir, localDir } = gitFixture();
  const oldSha = headSha(localDir);
  publishNewCommit(originDir, "PUBLISHED");
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, false);
    assert.ok(result.behind, "behind origin/main is reported");
    assert.equal(result.behind?.oldSha, oldSha, "local HEAD is UNCHANGED — a service never ff-pulls/re-execs itself");
    assert.equal(headSha(localDir), oldSha, "no mutation — the working tree HEAD did not move");
  }
});

test("checkServiceFreshness: DIRTY AND BEHIND reports both facts (independent) — the exact daemon crash-loop shape, now a no-op", () => {
  const { originDir, localDir } = gitFixture();
  publishNewCommit(originDir, "PUBLISHED");
  writeFileSync(join(localDir, "DECISIONS.md"), "a daemon decision append\n", "utf8"); // its own dirt
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, true, "dirty reported");
    assert.ok(result.behind, "behind reported — both at once, neither blocks");
  }
});

test("checkServiceFreshness: an up-to-date clean checkout assesses dirty=false, behind=null (a total no-op)", () => {
  const { localDir } = gitFixture();
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, false);
    assert.equal(result.behind, null);
  }
});

test("checkServiceFreshness: the loop-guard env / CI short-circuits to guarded (no git, no assessment)", () => {
  let gitCalls = 0;
  const throwingGit: GitRunner = () => {
    gitCalls += 1;
    throw new Error("git must never be invoked when guarded");
  };
  assert.equal(checkServiceFreshness("/x", { [SELF_SYNC_GUARD_ENV]: "1" }, { git: throwingGit }).status, "guarded");
  assert.equal(checkServiceFreshness("/x", { CI: "true" }, { git: throwingGit }).status, "guarded");
  assert.equal(gitCalls, 0);
});

test("checkServiceFreshness: a fetch failure DEGRADES (can't tell) — a service is never blocked by a network hiccup", () => {
  const { localDir } = gitFixture();
  execFileSync("git", ["-C", localDir, "remote", "set-url", "origin", "/no/such/path"]);
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "degraded");
});

test("checkServiceFreshness: a rev-parse failure (after a clean fetch) DEGRADES too — never blocks a service", () => {
  const git: GitRunner = (args) => {
    if (args[0] === "fetch") return "";
    throw new Error(`rev-parse unavailable: ${args.join(" ")}`);
  };
  const result = checkServiceFreshness("/some/repo", {}, { git });
  assert.equal(result.status, "degraded");
  if (result.status === "degraded") assert.match(result.reason, /could not resolve HEAD\/origin\/main/);
});

// ── the freshness guard's dirty predicate must AGREE with deploy/entrypoint.sh ────────────────
//
// #1706 wires `checkServiceFreshness` through `daemonFreshnessFromService` to the daemon's
// freshness guard, so this value now drives a RESTART DECISION rather than only a ledger row. The
// step that must succeed after that guard fires is `deploy/entrypoint.sh`'s sync, which tests
// `git status --porcelain -uno` — TRACKED ONLY. A guard that counted UNTRACKED files was strictly
// stricter than the step it gates: one stray untracked path suppressed a restart the entrypoint
// would have serviced happily. An untracked `.claude/` did exactly that to the operator's self-sync
// twice in one day before it was gitignored.

test("freshness guard: a tree dirty in a TRACKED file STILL reports dirty — the restart stays suppressed", () => {
  // THE TRAP. Permitting a restart the entrypoint cannot service recreates the relaunch storm
  // `DaemonStopReason`'s doc says must never reach an exit: the entrypoint refuses on any tracked
  // modification, so the daemon would exit, fail to sync, boot on the same sha and exit again.
  const { localDir } = gitFixture();
  writeFileSync(join(localDir, "plan", "tasks.yaml"), planYaml("origin-title") + "\n# tracked edit\n", "utf8");
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, true, "a TRACKED modification must still suppress the restart");
  }
});

test("freshness guard: a tree dirty ONLY in UNTRACKED files now reports NOT dirty — the restart is permitted", () => {
  // THE SECOND TRAP. A test asserting only the tracked case above would pass on a change that does
  // nothing at all. This is the direction the fix actually moves.
  const { localDir } = gitFixture();
  writeFileSync(join(localDir, "an-untracked-scratch-file.txt"), "four", "utf8");
  // The falsifier for the fixture itself: unscoped `--porcelain` MUST see this file, or the test
  // is asserting over a tree that was never dirty in the first place.
  assert.ok(
    execFileSync("git", ["-C", localDir, "status", "--porcelain"], { encoding: "utf8" }).includes("an-untracked-scratch-file.txt"),
    "positive control: the untracked file must be visible to the UNSCOPED predicate",
  );
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, false, "untracked-only dirt must NOT suppress a restart the entrypoint would service");
  }
});

test("freshness guard: a CLEAN tree is unchanged — dirty=false, behind=null, byte-identical behaviour", () => {
  const { localDir } = gitFixture();
  const result = checkServiceFreshness(localDir, {});
  assert.equal(result.status, "assessed");
  if (result.status === "assessed") {
    assert.equal(result.dirty, false);
    assert.equal(result.behind, null, "the clean case must not move at all");
  }
});

test("freshness guard: its git flags MATCH deploy/entrypoint.sh's, read from both sources", () => {
  // The pairing asserted against the REAL script rather than assumed. If either side changes its
  // flags, this fails and names the divergence instead of leaving a silent relaunch storm.
  const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
  const entrypoint = readFileSync(join(repoRoot, "deploy", "entrypoint.sh"), "utf8");
  assert.ok(
    entrypoint.includes('status --porcelain -uno'),
    "entrypoint.sh must still test TRACKED-ONLY dirt — if this changed, the guard must follow",
  );
  const selfSync = readFileSync(join(repoRoot, "src", "lib", "self-sync.ts"), "utf8");
  assert.ok(
    selfSync.includes('git(["status", "--porcelain", "-uno"])'),
    "checkServiceFreshness must use the same TRACKED-ONLY predicate",
  );
});

// W1-T446: `checkCliFreshness`'s dirty check is now SCOPED to the incoming diff (see
// test/self-sync-dirty-scope.test.ts for the dedicated acceptance suite) — it no longer shares
// `checkServiceFreshness`'s unscoped predicate byte-for-byte. This is the negative control for
// that scoping: a dirty path that is NOT in the incoming diff must not be conflated with one that
// is, and `checkServiceFreshness` right above must be entirely unaffected (it stays on its own
// `-uno`, unintersected predicate — see the comment on its `dirty` line).
test("freshness guard: checkCliFreshness and checkServiceFreshness diverge on an untracked path the incoming diff does not touch", () => {
  const { originDir, localDir } = gitFixture();
  publishNewCommit(originDir, "PUBLISHED"); // touches plan/tasks.yaml only
  writeFileSync(join(localDir, "an-untracked-scratch-file.txt"), "four", "utf8");

  const { deps } = spies(localDir);
  const cli = checkCliFreshness(localDir, {}, deps);
  assert.equal(cli.status, "synced", "the untracked scratch file is outside the incoming diff — no longer a refusal");

  // checkServiceFreshness is a SEPARATE fixture (the CLI check above already ff-merged this one).
  const svc = gitFixture();
  writeFileSync(join(svc.localDir, "an-untracked-scratch-file.txt"), "four", "utf8");
  const assessed = checkServiceFreshness(svc.localDir, {});
  assert.equal(assessed.status, "assessed");
  if (assessed.status === "assessed") {
    assert.equal(assessed.dirty, false, "checkServiceFreshness's own -uno predicate is unchanged by this task");
  }
});
