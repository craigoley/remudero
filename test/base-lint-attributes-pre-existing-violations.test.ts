/**
 * test/base-lint-attributes-pre-existing-violations.test.ts — W1-T2339.
 *
 * `lint-plan --base` restricts itself to the tasks a diff touched, then reports each touched
 * task's WHOLE violation set and fails the run if any is blocking — with no indication of
 * which violations the diff caused. A one-word prose edit to any of the 156 tasks already
 * failing on `main` fails the PR that made it, and the author has nothing in the report to
 * tell a pre-existing landmine from a defect they introduced (W1-T65 vs W1-T279, this task's
 * own shard).
 *
 * THE GATE DOES NOT MOVE: every violation still blocks exactly as before, and the exit code is
 * unchanged for every input (design (ii)). What changes is that a failing task's printed line,
 * in `--base` mode ONLY, is annotated with how many of ITS OWN violations already existed at
 * the base ref — A COUNT, never a violation-text comparison (design (iii): `LintViolation`
 * carries no stable identity across a reword, so a set diff would be untrustworthy; a count is
 * stable under rewording by construction).
 *
 * These build REAL, UNREACHABLE git commits (a temp index off HEAD's tree plus one planted
 * blob, committed with `commit-tree` — mirrors test/lint-plan-broken-base.test.ts's own
 * fixture) so `git show <base>:<path>` resolves for real, and drive the REAL `lintPlanCommand`
 * against a `--plan` pointed at a fixture file OUTSIDE `plan/` (a fresh tmpdir under the repo
 * root, so the repo-root-identity guard still passes) — never the shipped 856-task plan, so
 * this suite's assertions can't be moved by unrelated plan edits.
 *
 * Its own file per CLAUDE.md's coverage rule, and per this task's own `files:` (a forward
 * reference resolved by this very build).
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, test, type TestContext } from "node:test";

import { planReconcileCadence } from "#src/lib/measurement-cadence.js";
import type { PlanReconcileLint } from "#src/lib/measurement-cadence.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { lintPlanCommand } from "#src/run-task.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { gitRepo, originWithClone, type GitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildPlanReconcileProductionInput } from "#test/helpers/run-task-test.js";

const FIXTURE_REPO = gitRepo({ kind: "base-lint-attribution" });
const REPO_ROOT = FIXTURE_REPO.dir;
after(() => FIXTURE_REPO.cleanup());

/**
 * W1-T2995 — every call below is `--base` mode, so `lintPlanCommand` enters its status and
 * duplicate-shard branches (`scope.size > 0`) and, with no deps injected, reaches for the REAL
 * `loadConfig`/`projectPlan`/`ghGateway`/`openPlanShardSlugs` — a synchronous `gh` subprocess
 * with a 60-second default timeout (`DEFAULT_GH_CALL_TIMEOUT_MS`, github-transport.ts), six
 * times over across this file's tests. MEASURED 2026-09-07: that command line, run with a
 * 25-second `--test-timeout`, is CANCELLED at file scope on macOS and completes clean in this
 * container — the two hosts differ in exactly what a bare, un-injected `gh` call does (auth
 * state, network reachability, proxy/VPN behavior), and a single call parked anywhere near 60s
 * blows the file's 25s cap long before the other five tests get a turn.
 *
 * None of these tests are ABOUT status projection or the duplicate-shard corpus — the ids under
 * test (`ZZ-Landmine`, `ZZ-Clean`) exist at both base and head in every case, so they are never
 * "new" and the duplicate corpus never has an opinion on them either way. So the fix is the same
 * shape `test/lint-plan-scopes-open-by-credit-not-status.test.ts` already established for this
 * exact seam: inject synthetic deps so the fixture's result depends only on the plan text it
 * wrote, never on the host's `gh`/network/auth state. `ghGateway: () => ({})` satisfies
 * `OpenShardGateway` (both its methods are optional) with no process spawned, so the duplicate
 * check degrades to "no corpus, no opinion" — already this suite's expected shape since none of
 * its tasks are new. `projectPlan` returns every task unmerged, matching what the real gateway
 * already resolved for these fixture-only ids (neither ever had a real PR).
 */
const LINT_DEPS: Parameters<typeof lintPlanCommand>[1] = {
  repoRoot: REPO_ROOT,
  loadConfig: (() => ({ root: "/synthetic" })) as never,
  resolveOwnerRepo: (() => ({ owner: "o", repo: "r" })) as never,
  ghGateway: (() => ({})) as never,
  projectPlan: ((plan: { tasks: { id: string }[] }) =>
    new Map(plan.tasks.map((t) => [t.id, { merged: false }]))) as never,
};

/** The fixture's OWN committer — see test/lint-plan-broken-base.test.ts for why this is
 *  required rather than borrowed from the checkout (`commit-tree` refuses with "Author
 *  identity unknown" on a CI runner with neither repo nor global config set). */
const FIXTURE_IDENTITY = { name: "remudero test fixture", email: "fixture@remudero.invalid" };

function git(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 26,
    env: { ...process.env, ...env },
  }).trim();
}

/**
 * An UNREACHABLE commit whose tree is HEAD's plus every planted blob in `blobs` (added, not
 * merged — `--cacheinfo` on a temp index built from `read-tree HEAD`). Nothing touches the
 * repo's own index, working tree or refs; the commit is reachable only by the sha this
 * returns, and is reaped by gc like any other unreferenced commit-tree object.
 */
function baseCommitWithBlobs(blobs: ReadonlyArray<{ relPath: string; content: string }>): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t2339-base-"));
  try {
    const indexFile = join(dir, "index");
    const env = { GIT_INDEX_FILE: indexFile };
    git(["read-tree", "HEAD"], env);
    for (const { relPath, content } of blobs) {
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: REPO_ROOT,
        encoding: "utf8",
        input: content,
      }).trim();
      git(["update-index", "--add", "--cacheinfo", `100644,${blob},${relPath}`], env);
    }
    const tree = git(["write-tree"], env);
    const identityEnv = {
      GIT_AUTHOR_NAME: FIXTURE_IDENTITY.name,
      GIT_AUTHOR_EMAIL: FIXTURE_IDENTITY.email,
      GIT_COMMITTER_NAME: FIXTURE_IDENTITY.name,
      GIT_COMMITTER_EMAIL: FIXTURE_IDENTITY.email,
    };
    const sha = git(
      ["commit-tree", tree, "-p", "HEAD", "-m", "planted: W1-T2339 base fixture"],
      identityEnv,
    );
    assert.match(sha, /^[0-9a-f]{40}$/, "commit-tree must return a real commit sha");
    return sha;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Single-blob convenience wrapper over {@link baseCommitWithBlobs}. */
function baseCommitWithBlob(relPath: string, content: string): string {
  return baseCommitWithBlobs([{ relPath, content }]);
}

/** A fresh, git-invisible fixture plan file INSIDE the repo root (so the `--plan` outside-root
 *  guard passes) — never `plan/tasks.yaml` itself, so this suite never depends on, or perturbs,
 *  the shipped plan. Returns the plan path and its path RELATIVE to the repo root, the same
 *  relative path `baseCommitWithBlob` must plant its blob at for `--base` to find it. */
function fixturePlanPaths(): { dir: string; planPath: string; relPath: string } {
  const dir = mkdtempSync(join(REPO_ROOT, ".rmd-w1-t2339-fixture-"));
  const planPath = join(dir, "tasks.yaml");
  const relPath = relative(REPO_ROOT, planPath);
  return { dir, planPath, relPath };
}

function captureConsole(): { errLines: string[]; logLines: string[]; restore: () => void } {
  const errLines: string[] = [];
  const logLines: string[] = [];
  const origError = console.error;
  const origWarn = console.warn;
  const origLog = console.log;
  console.error = (...a: unknown[]) => void errLines.push(a.map(String).join(" "));
  console.warn = (...a: unknown[]) => void errLines.push(a.map(String).join(" "));
  console.log = (...a: unknown[]) => void logLines.push(a.map(String).join(" "));
  return {
    errLines,
    logLines,
    restore: () => {
      console.error = origError;
      console.warn = origWarn;
      console.log = origLog;
    },
  };
}

// A vibe proof — VIBE_PROOFS (task-linter.ts) — trips BOTH `proof-shape` (a non-observable
// proof) AND `proof-dialect` (free prose that cannot execute), each BLOCK by default and
// unconditionally (no LintOpts can demote either). Two checks, same free-prose cause, so this
// deterministically manufactures exactly TWO blocking violations with no dependence on any
// injected opt — measured directly via `lintTask`, not assumed.
const LANDMINE_TASK = (title: string, proof: string) =>
  [
    `- id: ZZ-Landmine`,
    `  title: "${title}"`,
    `  repo: remudero`,
    `  depends_on: []`,
    `  type: implement`,
    `  design: |`,
    `    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve`,
    `  verify: human`,
    `  risk: high`,
    `  status: queued`,
    `  origin: "W1-T2339 test fixture"`,
    `  acceptance:`,
    `    - claim: "something is proven"`,
    `      proof: "${proof}"`,
    ``,
  ].join("\n");

// A clean task — its proof carries the "unit test:" dialect prefix with a resolvable
// test/*.test.ts shape (PROOF_PAYLOAD_SHAPES), so proof-dialect and proof-resolvability are
// both silent; proof-shape is silent because the proof is not a vibe phrase.
const CLEAN_TASK = (title: string, proof: string) =>
  [
    `- id: ZZ-Clean`,
    `  title: "${title}"`,
    `  repo: remudero`,
    `  depends_on: []`,
    `  type: implement`,
    `  design: |`,
    `    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve`,
    `  verify: human`,
    `  risk: high`,
    `  status: queued`,
    `  origin: "W1-T2339 test fixture"`,
    `  acceptance:`,
    `    - claim: "something is proven"`,
    `      proof: "${proof}"`,
    ``,
  ].join("\n");

test("a base-failing task a diff merely touches still fails, and the line names how many of its violations pre-date the diff", async () => {
  const { dir, planPath, relPath } = fixturePlanPaths();
  try {
    const baseYaml = LANDMINE_TASK("landmine task, before the touch", "works");
    const base = baseCommitWithBlob(relPath, baseYaml);
    // The diff: a one-word prose edit, unrelated to the violation (the same shape this task's
    // own shard measured against W1-T65 — "have" to "carry").
    writeFileSync(planPath, LANDMINE_TASK("landmine task, after the touch", "works"), "utf8");

    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
    } finally {
      cap.restore();
    }

    assert.equal(code, 1, "a task still carrying a blocking violation must still fail the run");
    const line = cap.errLines.find((l) => l.startsWith("✗ ZZ-Landmine:"));
    assert.ok(line, `must still report the failing task; stderr was ${JSON.stringify(cap.errLines)}`);
    assert.match(
      line!,
      new RegExp(`2 violation\\(s\\) \\(2 pre-existing on base ${base}\\)`),
      "must name how many of this task's OWN violations the base ref already carried",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a task with none of its own violations on the base is reported with a base count of zero once the diff introduces one", async () => {
  const { dir, planPath, relPath } = fixturePlanPaths();
  try {
    const baseYaml = CLEAN_TASK("clean task, before the touch", "unit test: test/w1-t2339-fixture.test.ts");
    const base = baseCommitWithBlob(relPath, baseYaml);
    // The diff introduces a REAL, new violation (a vibe proof) — the task still exists at the
    // base, but the base version of it had zero blocking violations.
    writeFileSync(planPath, CLEAN_TASK("clean task, after the touch", "works"), "utf8");

    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
    } finally {
      cap.restore();
    }

    assert.equal(code, 1, "the newly-introduced violation must still fail the run");
    const line = cap.errLines.find((l) => l.startsWith("✗ ZZ-Clean:"));
    assert.ok(line, `must report the now-failing task; stderr was ${JSON.stringify(cap.errLines)}`);
    assert.match(
      line!,
      new RegExp(`2 violation\\(s\\) \\(0 pre-existing on base ${base}\\)`),
      "the base carried none of this task's violations, so the count must read zero",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("FALSIFIER: the attribution is a COUNT, not a violation-text comparison — a reworded pre-existing violation still counts as pre-existing", async () => {
  const { dir, planPath, relPath } = fixturePlanPaths();
  try {
    // Both "works" and "looks good" are VIBE_PROOFS — both trip the SAME two checks
    // (proof-shape, proof-dialect), both BLOCK, but every one of those violation MESSAGEs
    // embeds the literal proof text verbatim, so no message at head is byte-identical to any
    // message at base. A set-diff over violation text would see this as "0 pre-existing, 2
    // new" (none of the base's exact messages ever appear at head). A count over
    // severity="block" must instead see it as "2 pre-existing" — the same two checks fired at
    // both ends, reworded but never removed.
    const base = baseCommitWithBlob(relPath, LANDMINE_TASK("reworded landmine, before", "works"));
    writeFileSync(planPath, LANDMINE_TASK("reworded landmine, after", "looks good"), "utf8");

    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
    } finally {
      cap.restore();
    }

    assert.equal(code, 1);
    const line = cap.errLines.find((l) => l.startsWith("✗ ZZ-Landmine:"));
    assert.ok(line, `stderr was ${JSON.stringify(cap.errLines)}`);
    assert.match(
      line!,
      new RegExp(`2 violation\\(s\\) \\(2 pre-existing on base ${base}\\)`),
      "a reworded violation of the SAME check must still count as pre-existing, by count, never by text",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("exit code is unchanged: 0 on a clean diff, 1 on a diff that introduces a violation, 1 on a diff that merely touches a base-failing task", async () => {
  // Clean diff: task unchanged in substance, one-word title edit, no violations at either end.
  {
    const { dir, planPath, relPath } = fixturePlanPaths();
    try {
      const base = baseCommitWithBlob(
        relPath,
        CLEAN_TASK("untouched clean task, before", "unit test: test/w1-t2339-fixture.test.ts"),
      );
      writeFileSync(
        planPath,
        CLEAN_TASK("untouched clean task, after", "unit test: test/w1-t2339-fixture.test.ts"),
        "utf8",
      );
      const cap = captureConsole();
      let code: number;
      try {
        code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
      } finally {
        cap.restore();
      }
      assert.equal(code, 0, "a clean diff over a clean task must still exit 0");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Diff introduces a violation.
  {
    const { dir, planPath, relPath } = fixturePlanPaths();
    try {
      const base = baseCommitWithBlob(
        relPath,
        CLEAN_TASK("introduces one, before", "unit test: test/w1-t2339-fixture.test.ts"),
      );
      writeFileSync(planPath, CLEAN_TASK("introduces one, after", "works"), "utf8");
      const cap = captureConsole();
      let code: number;
      try {
        code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
      } finally {
        cap.restore();
      }
      assert.equal(code, 1, "a diff that introduces a real violation must still exit 1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // Diff merely touches a base-failing task.
  {
    const { dir, planPath, relPath } = fixturePlanPaths();
    try {
      const base = baseCommitWithBlob(relPath, LANDMINE_TASK("touches a landmine, before", "works"));
      writeFileSync(planPath, LANDMINE_TASK("touches a landmine, after", "works"), "utf8");
      const cap = captureConsole();
      let code: number;
      try {
        code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
      } finally {
        cap.restore();
      }
      assert.equal(code, 1, "a diff merely touching a base-failing task must still exit 1 — the gate does not move");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a base ref that cannot itself be linted degrades the annotation, not the run", async () => {
  const { dir, planPath, relPath } = fixturePlanPaths();
  try {
    // A base whose MONOLITH-position blob (at `relPath`) parses fine on its own, but whose
    // reconstructed FULL plan does not — a shard beside it (`<relDir>/tasks.d/*.yaml`)
    // re-declares the SAME id, exactly test/lint-plan-broken-base.test.ts's own shape. That
    // distinction matters here: `lintPlanCommand` parses the monolith blob TWICE — once via
    // `loadPlan(tmpFile)` over monolith+shards (guarded, degrades on failure) and once via a
    // bare `parseTasksFromYaml(oldRaw, ...)` over the monolith blob ALONE, for the
    // monolith-filing check (unguarded — a duplicate WITHIN that blob alone would throw
    // past the degrade path entirely). Keeping the monolith blob itself duplicate-free is
    // what isolates this test to the annotation this task adds, rather than tripping that
    // separate, pre-existing, unguarded call.
    const relDir = dirname(relPath);
    const shardRelPath = relDir === "." ? "tasks.d/zzz-w1-t2339-dup.yaml" : `${relDir}/tasks.d/zzz-w1-t2339-dup.yaml`;
    const base = baseCommitWithBlobs([
      { relPath, content: LANDMINE_TASK("duplicate one, monolith position", "works") },
      // A second record under the SAME id ("ZZ-Landmine"), planted in the SHARD position —
      // `loadPlan` refuses two records sharing one id once shards are materialized alongside it.
      { relPath: shardRelPath, content: LANDMINE_TASK("duplicate two, shard position", "works") },
    ]);
    writeFileSync(planPath, LANDMINE_TASK("head version", "works"), "utf8");

    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
    } finally {
      cap.restore();
    }

    assert.notEqual(code, 2, "an unparseable BASE must not be reported as this branch's failure");
    assert.equal(code, 1, "the head task still genuinely fails, on its own, so the run still exits 1");
    const degraded = cap.errLines.find((l) => l.includes("does not itself load"));
    assert.ok(degraded, `must announce the degradation; stderr was ${JSON.stringify(cap.errLines)}`);
    const line = cap.errLines.find((l) => l.startsWith("✗ ZZ-Landmine:"));
    assert.ok(line, `must still report the failing task; stderr was ${JSON.stringify(cap.errLines)}`);
    assert.equal(
      line,
      "✗ ZZ-Landmine: 2 violation(s)",
      "with no pre-existing annotation — today's exact output, since the base could not be attributed",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no run without --base performs a second lint pass: the annotation never appears in whole-plan mode", async () => {
  const { dir, planPath } = fixturePlanPaths();
  try {
    // Whole-plan mode reads `--plan` directly with no base resolution at all.
    writeFileSync(planPath, LANDMINE_TASK("whole-plan mode", "works"), "utf8");

    // W1-T4226: whole-plan mode's credit scoping reads GitHub; the offline seam plus a recording
    // fake keeps it from shelling out to the refused `gh` (and proves no gateway was built).
    const gatewaysBuilt: string[] = [];
    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath], {
        repoRoot: REPO_ROOT,
        offline: true,
        ghGateway: (owner, repo) => {
          gatewaysBuilt.push(`${owner}/${repo}`);
          return fakeGitHub();
        },
      });
    } finally {
      cap.restore();
    }
    assert.deepEqual(gatewaysBuilt, [], "the offline whole-plan run builds no GitHub gateway");

    assert.equal(code, 1, "the task still genuinely fails");
    const line = cap.errLines.find((l) => l.startsWith("✗ ZZ-Landmine:"));
    assert.ok(line, `stderr was ${JSON.stringify(cap.errLines)}`);
    assert.equal(
      line,
      "✗ ZZ-Landmine: 2 violation(s)",
      "no --base ⇒ no base ref to lint against ⇒ no annotation, ever",
    );
    assert.ok(
      cap.errLines.every((l) => !l.includes("pre-existing")),
      "the word 'pre-existing' must never appear anywhere in whole-plan output",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T2995 — THE TWO CRITERIA THIS TASK DECLARED, AS TESTS THAT CARRY THEIR TITLES ──────────
//
// The fix above (LINT_DEPS) is what this task is FOR; these two prove it, and they exist because
// the task's acceptance names them by title. Review resolves a title-form proof by matching the
// test name, so a criterion whose title matches nothing grades `not executed` and falls back to
// the keyword floor — which is what happened here: 0 tests matched, twice.

test("W1-T2995: the base-lint fixture completes without a file-scope hang", async () => {
  // NOT A TIMING ASSERTION. "Completes without hanging" measured by a stopwatch is a flake
  // generator, and a fast run proves nothing about WHY. The hang had one cause: with no deps
  // injected, `--base` mode reached the REAL `ghGateway` — a synchronous `gh` subprocess with a
  // 60s default timeout, six times over, against a 25s file cap. So this asserts the CAUSE is
  // gone: the seams the fixture supplies are the ones the command actually reaches for, which
  // means no host process is spawned to hang on.
  const seen: string[] = [];
  const spied: Parameters<typeof lintPlanCommand>[1] = {
    repoRoot: REPO_ROOT,
    loadConfig: (() => {
      seen.push("loadConfig");
      return { root: "/synthetic" };
    }) as never,
    resolveOwnerRepo: (() => {
      seen.push("resolveOwnerRepo");
      return { owner: "o", repo: "r" };
    }) as never,
    ghGateway: (() => {
      seen.push("ghGateway");
      return {};
    }) as never,
    projectPlan: ((plan: { tasks: { id: string }[] }) => {
      seen.push("projectPlan");
      return new Map(plan.tasks.map((t) => [t.id, { merged: false }]));
    }) as never,
  };

  const { dir, planPath, relPath } = fixturePlanPaths();
  try {
    const base = baseCommitWithBlob(relPath, LANDMINE_TASK("landmine task, before the touch", "works"));
    writeFileSync(planPath, LANDMINE_TASK("landmine task, after the touch", "works"), "utf8");

    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath, "--base", base], spied);
    } finally {
      cap.restore();
    }

    assert.equal(code, 1, "the run still reaches its verdict — the point is that it reaches one at all");
    assert.ok(
      seen.includes("ghGateway"),
      `--base mode must reach the INJECTED gateway, never the host's gh; seams touched: ${JSON.stringify(seen)}`,
    );
    assert.ok(seen.includes("loadConfig"), "and the injected config, not the host's");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T2995: the base-lint fixture asserts its pre-existing-violation attribution unchanged", async () => {
  // The injection must change what the fixture TOUCHES, never what it MEASURES. This drives
  // W1-T2339's own subject — the pre-existing-violation COUNT — through the injected seams and
  // asserts the identical annotation, so a seam change that quietly altered the verdict cannot
  // pass as a hang fix.
  const { dir, planPath, relPath } = fixturePlanPaths();
  try {
    const base = baseCommitWithBlob(relPath, LANDMINE_TASK("landmine task, before the touch", "works"));
    writeFileSync(planPath, LANDMINE_TASK("landmine task, after the touch", "works"), "utf8");

    const cap = captureConsole();
    let code: number;
    try {
      code = await lintPlanCommand(["--plan", planPath, "--base", base], LINT_DEPS);
    } finally {
      cap.restore();
    }

    assert.equal(code, 1, "a task still carrying a blocking violation still fails the run");
    const line = cap.errLines.find((l) => l.startsWith("✗ ZZ-Landmine:"));
    assert.ok(line, `the failing task must still be reported; stderr was ${JSON.stringify(cap.errLines)}`);
    assert.match(
      line!,
      new RegExp(`2 violation\\(s\\) \\(2 pre-existing on base ${base}\\)`),
      "the attribution count and its wording must be exactly what it was before the seams were injected",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── W1-T15962 — the ops plan producer holds a record whose lint violation the pinned base already carried ──

const OPS_REPOSITORY = "fixture-private/ops";
const opsShardPath = (id: string) => `plan/tasks.d/${id}.yaml`;

function opsApiOf(repo: GitRepo): OpsCatalogApi {
  return async path => {
    const prefix = `repos/${OPS_REPOSITORY}`;
    if (path === prefix) return { id: 15962, full_name: OPS_REPOSITORY, default_branch: "main" };
    assert.ok(path.startsWith(`${prefix}/git/`), path);
    const route = path.slice(`${prefix}/git/`.length);
    if (route === "ref/heads/main") return { object: { type: "commit", sha: repo.git("rev-parse", "main") } };
    const [kind, sha] = route.split("/");
    assert.ok(sha, path);
    if (kind === "commits") return { sha, tree: { sha: repo.git("rev-parse", `${sha}^{tree}`) } };
    if (kind === "trees") {
      const tree = repo.git("ls-tree", sha).split("\n").map(line => {
        const entry = /^(\d+) (tree|blob) ([a-f0-9]+)\t(.+)$/.exec(line);
        assert.ok(entry, line);
        return { mode: entry[1], type: entry[2], sha: entry[3], path: entry[4] };
      });
      return { sha, truncated: false, tree };
    }
    assert.equal(kind, "blobs", path);
    const content = `${repo.git("cat-file", "blob", sha)}\n`;
    return { sha, encoding: "base64", size: Buffer.byteLength(content), content: Buffer.from(content).toString("base64") };
  };
}

function opsQueuedShard(id: string): string {
  return `- id: ${id}
  title: Reconcile the fixture status
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: medium
  status: 'queued'
  attempts: 0
  origin: test#reconcile
  files: [src/fixture.ts]
  acceptance:
    - claim: the fixture has its exported value
      proof: "grep: publicValue in src/fixture.ts"
`;
}

/** Reconcile three queued ops records through the production input. `shardOf` may spoil the held record's text;
 *  `lint` (optional) replaces the plan-wide lint. Returns the cadence row and the paths that reached a landing. */
async function reconcileOpsRecords(t: TestContext, shardOf: (id: string, held: boolean) => string, lint?: PlanReconcileLint) {
  const ids = ["W1-T900300", "W1-T900301", "W1-T900302"];
  const heldId = ids[1]!;
  const root = ownedFixtureDir(t, "ops-reconcile-base-lint").dir;
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "repos"));
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: OPS_REPOSITORY, kinds: [] }));
  const publicRepo = gitRepo({ scope: t });
  mkdirSync(join(publicRepo.dir, "plan"));
  writeFileSync(join(publicRepo.dir, "plan/tasks.yaml"), "[]\n");
  const { clone: ops, origin } = originWithClone(join(root, "repos/ops"), {
    scope: t,
    seed: { "plan/tasks.yaml": "[]\n", ...Object.fromEntries(ids.map(id => [opsShardPath(id), shardOf(id, id === heldId)])) },
  });
  const landedPaths: string[] = [];
  const input = await buildPlanReconcileProductionInput({
    checkoutRoot: publicRepo.dir,
    stateDir,
    opsApi: opsApiOf(origin),
    readShards: () => [],
    creditedMergedIds: () => new Set(ids),
    ...(lint ? { lint } : {}),
    land: (holdingRoot, writes) => {
      assert.equal(holdingRoot, ops.dir);
      landedPaths.push(...writes.map(write => write.relPath));
      return { landed: true, files: writes.map(write => write.relPath) };
    },
  });
  assert.equal(input?.catalogOutcome, "ok");
  const row = planReconcileCadence(input);
  await input.settled();
  return { row, landedPaths: landedPaths.sort(), landable: ids.filter(id => id !== heldId).map(opsShardPath), heldId };
}

test("W1-T15962 criterion 1: the plan producer holds ops records with core-lint violations already present at the pinned base", async t => {
  // A `remudero-ops` record with no origin: the ops gate's core lint blocks it (provenance) at the pinned base and
  // still after the flip, and the plan-wide before/after comparison sees no GAIN, so only the base lint can hold it.
  const { row, landedPaths, landable, heldId } = await reconcileOpsRecords(t, (id, held) =>
    held ? opsQueuedShard(id).replace("repo: remudero\n", "repo: remudero-ops\n").replace("  origin: test#reconcile\n", "") : opsQueuedShard(id));
  assert.deepEqual(row.held, [{ taskId: heldId, rule: "provenance" }], "the record the base already failed is held");
  assert.deepEqual(landedPaths, landable, "the other flips still land");
});

test("W1-T15962 criterion 2: the plan producer still holds ops records with newly introduced core-lint violations", async t => {
  // Clean at the base, so no base rule exists; the flip alone introduces `fixture-rule`.
  const { row, landedPaths, landable, heldId } = await reconcileOpsRecords(t, id => opsQueuedShard(id), (plan, only) =>
    new Map([...only].flatMap(id => id === "W1-T900301" && plan.byId.get(id)?.status === "merged"
      ? [[id, { ok: false, violations: [{ check: "fixture-rule", severity: "block", message: "fixture" }] }] as never] : [])));
  assert.deepEqual(row.held, [{ taskId: heldId, rule: "fixture-rule" }], "a rule only the flip introduces still holds");
  assert.deepEqual(landedPaths, landable);
});
