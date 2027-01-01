/**
 * test/relint-loop.test.ts — impl-FU.
 *
 * THE CLASS (recon-FT). A worker prompt is written against the rules of its day; a blocking gate is
 * added later; nothing connects them. TRIAGE cost $1.48 filing W1-T286, which `lint-plan` then
 * rejected with six violations a human hand-edited away. PLAN drifted from `monolith-filing` for a
 * fortnight, undetected, because the lane has never run.
 *
 * THE FIX IS NOT A PROMPT RULE. A prompt rule restates a gate and goes stale when the gate moves —
 * measurably: BOTH known instances had their prompt edited AFTER the gate landed and still missed
 * it. This suite pins the reactive alternative: ask the REAL linter, hand back its REAL message.
 *
 * WHAT IS PROVEN BY EXECUTION vs BY INJECTION — stated up front because it is not symmetric:
 *   - the SHARED LOOP (`runRelintLoop`) is proven directly, by execution.
 *   - the PLAN LANE is driven end-to-end through the real `planCommand` with an injected worker.
 *     That lane has NEVER run in production, so injection is the only honest evidence available.
 *   - the TRIAGE LANE is likewise driven through the real `triageCommand` with an injected worker.
 *     Its production history is real, but its relint path is new here and has never fired live.
 *   None of this proves an LLM will FIX what it is handed — only that the loop hands it the real
 *   violations, bounds the attempts, and refuses legibly instead of opening a doomed PR.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { parseTasksFromYaml } from "../src/lib/plan.js";
import {
  MAX_RELINT_ATTEMPTS,
  allWorkerUnfixable,
  filedTaskRelintPrompt,
  lintFiledTasks,
  newMonolithIdsAgainstBase,
  relintGuidanceLines,
  relintRefusalMessage,
  runRelintLoop,
  type RelintViolation,
} from "../src/lib/relint.js";
import { lintTask } from "../src/lib/task-linter.js";
import type { PlanLintOutcome } from "#src/lib/review.js";
import type { WorkerResult } from "../src/lib/worker.js";
import { ghShim } from "./helpers/gh-shim.js";
import { gitRepo, originWithClone } from "./helpers/git-repo.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, "..");
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: GIT_ENV });
}

/** A task that lints CLEAN — every proof in the executable dialect, provenance present. */
const CLEAN_TASK = (id: string): string =>
  [
    `- id: ${id}`,
    `  title: "a clean task the linter accepts"`,
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: |",
    "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
    "  verify: auto",
    "  status: queued",
    "  attempts: 0",
    "  files: [test/filed-fixture.test.ts]",
    "  acceptance:",
    '    - claim: "the thing holds"',
    '      proof: "grep: the filed line in test/filed-fixture.test.ts"',
    "",
  ].join("\n");

/** The SAME task with a PROSE proof — `proof-dialect`, the exact class that failed W1-T286. */
const DIRTY_TASK = (id: string): string =>
  [
    `- id: ${id}`,
    `  title: "a task whose proof is prose"`,
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: |",
    "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
    "  verify: auto",
    "  status: queued",
    "  attempts: 0",
    "  files: [test/relint-loop.test.ts]",
    "  acceptance:",
    '    - claim: "the thing holds"',
    '      proof: "the existing suite passes unchanged and the behaviour is correct"',
    "",
  ].join("\n");

// ── THE SHARED LOOP, driven directly ─────────────────────────────────────────

const V = (check: string, message = "m"): RelintViolation => ({ check, severity: "block", message });

test("the loop relints a dirty filing and stops as soon as the next attempt is clean", async () => {
  const steps: string[] = [];
  let attempts = 0;
  const r = await runRelintLoop({
    lane: "triage",
    filedIds: ["W1-T900"],
    initialPrompt: "INITIAL",
    log: (s) => steps.push(s),
    run: async (prompt) => {
      attempts++;
      return { prompt };
    },
    filed: () => true,
    // dirty on attempt 1, clean on attempt 2
    lint: () => (attempts === 1 ? [V("proof-dialect")] : []),
  });

  assert.equal(r.stop, "clean");
  assert.equal(r.attempts, 2, "exactly one redraft — never a third paid turn once clean");
  assert.deepEqual(r.violations, []);
  assert.deepEqual(steps, ["triage.relint"], "the redraft is ledgered once");
  assert.match(r.decision.prompt, /FAILED the plan's own linter/, "attempt 2 received the RELINT prompt, not the original");
});

test("a CLEAR/GRILL files nothing, so the loop never lints and never buys a second turn", async () => {
  let lintCalls = 0;
  let runs = 0;
  const r = await runRelintLoop({
    lane: "plan",
    filedIds: ["W1-T900"],
    initialPrompt: "INITIAL",
    log: () => {},
    run: async () => {
      runs++;
      return {};
    },
    filed: () => false,
    lint: () => {
      lintCalls++;
      return [V("proof-dialect")];
    },
  });

  assert.equal(r.stop, "not-filed");
  assert.equal(runs, 1, "one turn only");
  assert.equal(lintCalls, 0, "nothing was filed — nothing to lint");
  assert.deepEqual(r.violations, []);
});

// ── (6) WORKER-UNFIXABLE VIOLATIONS STOP EARLY ───────────────────────────────

test("a violation a redraft cannot fix stops the loop IMMEDIATELY rather than buying its budget", async () => {
  let runs = 0;
  const steps: string[] = [];
  const r = await runRelintLoop({
    lane: "triage",
    filedIds: ["W1-T900"],
    initialPrompt: "INITIAL",
    log: (s) => steps.push(s),
    run: async () => {
      runs++;
      return {};
    },
    filed: () => true,
    lint: () => [V("post-merge-amendment", "already MERGED, criteria added")],
  });

  assert.equal(r.stop, "unfixable");
  assert.equal(runs, 1, `ONE paid turn, not ${MAX_RELINT_ATTEMPTS} — at ~$1/turn on the triage lane that is the whole point`);
  assert.deepEqual(steps, ["triage.relint_unfixable"]);
  assert.equal(r.violations.length, 1, "and the violation is carried out for the refusal message");
});

test("a MIX of fixable and unfixable still relints — the worker can fix its half", async () => {
  let runs = 0;
  const r = await runRelintLoop({
    lane: "triage",
    filedIds: ["W1-T900"],
    initialPrompt: "I",
    log: () => {},
    run: async () => {
      runs++;
      return {};
    },
    filed: () => true,
    lint: () => [V("post-merge-amendment"), V("proof-dialect")],
  });
  assert.equal(r.stop, "exhausted");
  assert.equal(runs, MAX_RELINT_ATTEMPTS, "a mixed set is not 'all unfixable' — it is worth retrying");
});

test("allWorkerUnfixable is false for an EMPTY set — nothing to fix is not nothing fixable", () => {
  assert.equal(allWorkerUnfixable([]), false);
  assert.equal(allWorkerUnfixable([V("post-merge-amendment")]), true);
  assert.equal(allWorkerUnfixable([V("proof-dialect")]), false);
});

// ── (7) THE BOUND, AND A LEGIBLE EXHAUSTION ──────────────────────────────────

test("the bound is enforced: an unfixable-by-the-worker filing costs exactly MAX_RELINT_ATTEMPTS turns", async () => {
  let runs = 0;
  const steps: string[] = [];
  const r = await runRelintLoop({
    lane: "plan",
    filedIds: ["W1-T900"],
    initialPrompt: "I",
    log: (s) => steps.push(s),
    run: async () => {
      runs++;
      return {};
    },
    filed: () => true,
    lint: () => [V("proof-dialect", "criterion 1 proof is prose")],
  });

  assert.equal(runs, MAX_RELINT_ATTEMPTS, "never unbounded — this rung spends real money unattended");
  assert.equal(r.stop, "exhausted");
  assert.equal(r.attempts, MAX_RELINT_ATTEMPTS);
  // The LAST attempt must not emit a relint line — there is no next attempt to prompt.
  assert.equal(steps.filter((s) => s === "plan.relint").length, MAX_RELINT_ATTEMPTS - 1);
});

test("the refusal message names the checks, the ids, and why — not just 'ci failure'", () => {
  const msg = relintRefusalMessage("triage", ["W1-T286"], [V("proof-dialect", "criterion 1 proof is prose"), V("proof-resolvability", "criterion 2 resolves to no test")], 3, "exhausted");

  assert.match(msg, /W1-T286/, "names the task");
  assert.match(msg, /proof-dialect, proof-resolvability/, "names the checks, deduped and sorted");
  assert.match(msg, /3 attempt\(s\) did not clear them/, "says how much was spent trying");
  assert.match(msg, /no PR opened \(CI would have rejected it\)/, "says what did NOT happen, and why");
  assert.match(msg, /criterion 1 proof is prose/, "carries the linter's OWN message, never a paraphrase");
});

test("an unfixable refusal says so instead of blaming the attempt count", () => {
  const msg = relintRefusalMessage("plan", ["W1-T900"], [V("post-merge-amendment")], 1, "unfixable");
  assert.match(msg, /cannot be fixed by rewriting the task/);
  assert.doesNotMatch(msg, /attempt\(s\) did not clear/);
});

// ── ONE IMPLEMENTATION, NOT TWO ──────────────────────────────────────────────

test("the relint doctrine has ONE definition — the inbox prompt is composed from the same lines", async () => {
  const { inboxDraftRelintPrompt } = await import("../src/lib/inbox.js");
  const violations = [V("sizing", "two subsystems")];
  const shared = relintGuidanceLines(violations).join("\n");

  const inboxText = inboxDraftRelintPrompt({ id: "P1" } as never, "- id: W1-T1\n", violations);
  const laneText = filedTaskRelintPrompt("triage", ["W1-T900"], violations);

  assert.ok(inboxText.includes(shared), "the inbox rung composes the shared doctrine verbatim");
  assert.ok(laneText.includes(shared), "and so does the worktree-lane prompt");
  assert.match(shared, /THE OPEN PAREN IS THE WHOLE POINT/, "the call-site doctrine lives in the shared copy");
  assert.match(shared, /#588 MERITS TEST/, "so does the sizing doctrine");
});

// ── lintFiledTasks: SCOPED to this run's ids ─────────────────────────────────

function planDir(): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-fu-plan-"));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  return root;
}

test("lintFiledTasks lints ONLY the ids this run filed — never the plan's pre-existing violations", () => {
  const root = planDir();
  try {
    // W1-T1 is someone else's dirty task; W1-T900 is ours and clean.
    writeFileSync(join(root, "plan", "tasks.yaml"), DIRTY_TASK("W1-T1") + CLEAN_TASK("W1-T900"));
    assert.deepEqual(lintFiledTasks(root, ["W1-T900"]), [], "our clean task passes despite a dirty neighbour");
    assert.ok(lintFiledTasks(root, ["W1-T1"]).length > 0, "and the neighbour really is dirty — the fixture is not vacuous");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lintFiledTasks reads SHARDS too, and a plan that will not load is itself one blocking violation", () => {
  const root = planDir();
  try {
    writeFileSync(join(root, "plan", "tasks.yaml"), CLEAN_TASK("W1-T1"));
    writeFileSync(join(root, "plan", "tasks.d", "W1-T900-x.yaml"), DIRTY_TASK("W1-T900"));
    const v = lintFiledTasks(root, ["W1-T900"]);
    assert.ok(v.length > 0, "a shard-filed task is linted");
    assert.ok(v.every((x) => x.severity === "block"));

    writeFileSync(join(root, "plan", "tasks.yaml"), "this: is: not: valid: [");
    const bad = lintFiledTasks(root, ["W1-T900"]);
    assert.equal(bad.length, 1);
    assert.equal(bad[0].check, "plan-load");
    assert.equal(bad[0].severity, "block");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** CLEAN_TASK with one depends_on edge to a task this plan does not hold (another catalog's id). */
const CROSS_CATALOG_TASK = (id: string, dep: string): string =>
  CLEAN_TASK(id).replace("  depends_on: []", `  depends_on: [${dep}]`);

test("W1-T14556: an existing cross-catalog edge does not fail the triage relint", () => {
  const root = planDir();
  try {
    // W1-T1 is an EXISTING record whose edge names a task only the other catalog holds.
    writeFileSync(join(root, "plan", "tasks.yaml"), CROSS_CATALOG_TASK("W1-T1", "W1-T99999"));
    writeFileSync(join(root, "plan", "tasks.d", "W1-T900-x.yaml"), CLEAN_TASK("W1-T900"));
    assert.deepEqual(lintFiledTasks(root, ["W1-T900"]), [], "an edge this run did not file is not its plan-load block");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T14556: a filed record that breaks the plan load still blocks the relint", () => {
  const root = planDir();
  try {
    writeFileSync(join(root, "plan", "tasks.yaml"), CLEAN_TASK("W1-T1"));
    writeFileSync(join(root, "plan", "tasks.d", "W1-T900-x.yaml"), CROSS_CATALOG_TASK("W1-T900", "W1-T99999"));
    const v = lintFiledTasks(root, ["W1-T900"]);
    assert.equal(v.length, 1);
    assert.equal(v[0].check, "plan-load");
    assert.equal(v[0].severity, "block");
    assert.match(v[0].message, /task W1-T900: depends_on unknown task 'W1-T99999'/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── newMonolithIdsAgainstBase: the REAL shell-out, and its catch arm ─────────

test("newMonolithIdsAgainstBase really shells out to git and names only ids NEW to the monolith", () => {
  const root = mkdtempSync(join(tmpdir(), "fu-mono-"));
  try {
    execFileSync("git", ["init", "--quiet", "-b", "main", root], { encoding: "utf8", env: GIT_ENV });
    mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
    writeFileSync(join(root, "plan", "tasks.yaml"), CLEAN_TASK("W1-T1"));
    git(root, "add", "-A");
    git(root, "commit", "--quiet", "-m", "base");
    git(root, "branch", "-f", "origin/main", "HEAD"); // stand in for the remote-tracking ref

    // A task appended to the MONOLITH is new to it; a task filed as a SHARD is not.
    writeFileSync(join(root, "plan", "tasks.yaml"), CLEAN_TASK("W1-T1") + CLEAN_TASK("W1-T900"));
    writeFileSync(join(root, "plan", "tasks.d", "W1-T901-x.yaml"), CLEAN_TASK("W1-T901"));
    git(root, "add", "-A");

    const ids = newMonolithIdsAgainstBase(root, "origin/main");
    assert.deepEqual([...ids], ["W1-T900"], "the monolith append is named; the shard filing is not");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("newMonolithIdsAgainstBase fails OPEN on an unreadable base rather than throwing inside a paid run", () => {
  // THE CATCH ARM. A lane must never die because a base ref could not be resolved — the check
  // simply does not fire. Exercised for real: this directory is not a git repo at all.
  const root = mkdtempSync(join(tmpdir(), "fu-nogit-"));
  try {
    assert.deepEqual([...newMonolithIdsAgainstBase(root, "origin/main")], [], "no throw, empty set");
    assert.deepEqual([...newMonolithIdsAgainstBase(root, "no-such-ref")], []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── (10) THE REPLAY: W1-T286, THE REAL INCIDENT ──────────────────────────────

test("THE REPLAY: W1-T286 as the triage worker actually wrote it is caught BEFORE a PR could open", () => {
  // Recovered verbatim from the filing commit (8e0d394, PR #1102) — not a reconstruction.
  const shard = readFileSync(join(__dirname, "fixtures", "w1-t286-as-filed.yaml"), "utf8");
  const root = planDir();
  try {
    writeFileSync(join(root, "plan", "tasks.yaml"), CLEAN_TASK("W1-T1"));
    writeFileSync(join(root, "plan", "tasks.d", "W1-T286-file-system-race-alerts-60-61.yaml"), shard);

    const violations = lintFiledTasks(root, ["W1-T286"]);

    // THE INCIDENT, EXACTLY: six blocking violations, four proof-dialect and two proof-resolvability —
    // PLUS a seventh, declared-scope (W1-T504), added by this suite: the shard's own `note:` says
    // its missing `files:` is deliberate (the alert API never named the flagged paths), but the new
    // check has no such carve-out, so the real W1-T286 record now also legitimately trips it.
    // W1-T14737: and an eighth, design-invariant-proof: the record declares neither INVARIANT nor NO-INVARIANTS, which
    // review's changed-task lint refuses on any new task, so the filing lane's own relint now refuses it too.
    assert.equal(violations.length, 8, `expected the eight that now fail lint-plan; got ${JSON.stringify(violations.map((v) => v.check))}`);
    assert.equal(violations.filter((v) => v.check === "proof-dialect").length, 4);
    assert.equal(violations.filter((v) => v.check === "proof-resolvability").length, 2);
    assert.equal(violations.filter((v) => v.check === "declared-scope").length, 1);
    assert.equal(violations.filter((v) => v.check === "design-invariant-proof").length, 1);
    assert.ok(violations.every((v) => v.severity === "block"));

    // And it is worker-fixable, so the loop would have relinted rather than refused outright.
    assert.equal(allWorkerUnfixable(violations), false);

    // The operator would have seen this INSTEAD of "ci failure — PR left OPEN".
    const msg = relintRefusalMessage("triage", ["W1-T286"], violations, MAX_RELINT_ATTEMPTS, "exhausted");
    assert.match(msg, /W1-T286/);
    assert.match(msg, /proof-dialect, proof-resolvability/);
    assert.match(msg, /no PR opened/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("THE REPLAY, corrected: the same task with executable proofs lints clean — the loop CAN converge", () => {
  const shard = readFileSync(join(__dirname, "fixtures", "w1-t286-as-filed.yaml"), "utf8");
  // Replace every prose proof with the dialect the prompt now teaches; change nothing else, EXCEPT
  // also declaring files: (W1-T504) — the real record's `note:` documents that omission as
  // deliberate at FILING time (the alert API had not been read yet), but a "corrected" redraft is
  // exactly the moment the flagged site IS known, so a converged redraft also names it.
  const fixed = shard
    .replace(/^(\s+)proof: ".*"$/gm, '$1proof: "unit test: test/relint-loop.test.ts"')
    .replace(/^(- id: W1-T286)$/m, '$1\n  files: [src/lib/config.ts]');
  const tasks = parseTasksFromYaml(fixed, "w1-t286-fixed");
  const blocking = lintTask(tasks[0]).violations.filter((v) => v.severity === "block");

  assert.deepEqual(blocking.map((v) => v.check), [], `a redraft in the right dialect clears it; got ${JSON.stringify(blocking)}`);
});

// ── THE LANES, END TO END, with an injected worker ───────────────────────────

function writeGhShim(dir: string): void {
  writeFileSync(
    join(dir, "gh"),
    ["#!/bin/sh", 'case "$*" in', '  *"pr list"*) echo "[]" ;;', '  *"--json body"*) echo \'{"body":""}\' ;;', '  *"pr diff"*) echo "" ;;', "  *) exit 0 ;;", "esac", ""].join("\n"),
    { mode: 0o755 },
  );
}

function makeOrigin(seedExtra?: (seed: string) => void): string {
  const bare = mkdtempSync(join(tmpdir(), "fu-origin-"));
  execFileSync("git", ["init", "--quiet", "--bare", "-b", "main", bare], { encoding: "utf8", env: GIT_ENV });
  const seed = mkdtempSync(join(tmpdir(), "fu-seed-"));
  execFileSync("git", ["init", "--quiet", "-b", "main", seed], { encoding: "utf8", env: GIT_ENV });
  mkdirSync(join(seed, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(seed, "plan", "tasks.yaml"), CLEAN_TASK("W1-T4"));
  writeFileSync(join(seed, "MASTER-PLAN.md"), "# MASTER PLAN\n\nfixture\n");
  seedExtra?.(seed);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "chore: seed plan");
  git(seed, "remote", "add", "origin", bare);
  git(seed, "push", "--quiet", "origin", "main");
  rmSync(seed, { recursive: true, force: true });
  return bare;
}

async function withLane(seedExtra: ((seed: string) => void) | undefined, body: (configRoot: string) => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const bare = makeOrigin(seedExtra);
  const home = mkdtempSync(join(tmpdir(), "fu-home-"));
  const configRoot = mkdtempSync(join(tmpdir(), "fu-root-"));
  const shimDir = mkdtempSync(join(tmpdir(), "fu-shim-"));
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/usr/bin/true", root: configRoot, installRoot: REPO_ROOT }, null, 2));
    process.env.HOME = home;
    const originUrl = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    const repoName = originUrl.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/)![2];
    const repoDir = join(configRoot, "repos", repoName);
    mkdirSync(dirname(repoDir), { recursive: true });
    execFileSync("git", ["clone", "--quiet", bare, repoDir], { encoding: "utf8", env: GIT_ENV });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "t"], { encoding: "utf8" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "t@t"], { encoding: "utf8" });
    writeGhShim(shimDir);
    process.env.PATH = `${shimDir}:${savedPath}`;
    await body(configRoot);
    const p = join(configRoot, "state", "ledger.ndjson");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  } finally {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
    for (const d of [bare, home, configRoot, shimDir]) rmSync(d, { recursive: true, force: true });
  }
}

/**
 * The reserved id a lane prompt hands its worker — the relint lints exactly those ids, so a fixture
 * filing any other id would lint NOTHING and pass vacuously.
 *
 * Keyed on the prompt's own reservation sentence, NOT on the first `W1-T…` in the text: the prompt
 * can name other tasks, and a naive first-match fixture once silently filed under W1-T278, linted
 * nothing, and passed a test that proved nothing. That is exactly the vacuous-fixture trap this suite exists to avoid.
 */
function reservedFromPrompt(prompt: string, remembered?: string): string {
  const plan = /RESERVED these ids for this run: (W\d+-T\d+)/.exec(prompt);
  if (plan) return plan[1];
  const triage = /USE EXACTLY `(W\d+-T\d+)`/.exec(prompt);
  if (triage) return triage[1];
  // A RELINT prompt names the filed ids, not the reservation sentence — reuse what attempt 1 filed.
  const relint = /\(([^)]*)\) FAILED the plan's own linter/.exec(prompt);
  if (relint) {
    const m = /W\d+-T\d+/.exec(relint[1]);
    if (m) return m[0];
  }
  assert.ok(remembered, `the lane prompt must name its reserved id; got: ${prompt.slice(0, 240)}`);
  return remembered;
}

function fakeWorker(text: string): WorkerResult {
  return {
    sessionId: "FU", costUsd: 0, numTurns: 1, text, blocks: [text], stderr: "", subtype: "success",
    isError: false, apiError: false, model: "claude-opus-5", effort: "high",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, totalCostUsd: 0,
    billingMode: "subscription", verdict: "success", qualitySuspect: false, compactionEvents: [], childEnvKeys: [],
  } as unknown as WorkerResult;
}

// ── (8) THE PLAN LANE — injection only; this lane has never executed ──────────

test("PLAN LANE: changed-task lint relints clean filings", async () => {
  let attempts = 0;
  let planLintCalls = 0;
  let filedId = "";
  const prompts: string[] = [];
  const ledger = await withLane(undefined, async () => {
    const { planCommand } = await import("#src/run-task.js");
    await planCommand(["--mode=create", "a", "fixture", "brief"], {
      lintPlanForReviewFn: async () => {
        const call = planLintCalls++;
        if (call === 0) return { ran: false, reason: "fixture changed-task lint unavailable" };
        return {
          ran: true,
          label: "fixture changed-task lint",
          checked: 1,
          violations: call === 1
            ? [
                `${filedId} [shared-proof] fixture push lint refuses this otherwise-clean filing`,
                `${filedId} [call-site] fixture push lint requires a caller criterion`,
                `${filedId} [new-shard-rule-suite] fixture push lint rejects the suite basename`,
              ]
            : [],
        };
      },
      spawn: async (args: { cwd: string; prompt: string }) => {
        attempts++;
        prompts.push(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        // File under a RESERVED id — the loop lints exactly the ids this run reserved, so a fixture
        // filing an arbitrary id would be linted as nothing and pass vacuously.
        filedId = reservedFromPrompt(args.prompt, filedId || undefined);
        const id = filedId;
        // Attempt 1 files a PROSE proof; attempt 2 (the relint) files the executable dialect.
        const yaml = attempts === 1 ? DIRTY_TASK(id) : CLEAN_TASK(id);
        writeFileSync(join(dir, `${id}-x.yaml`), yaml);
        if (attempts > 1) {
          const task = parseTasksFromYaml(yaml, "plan changed-task fixture")[0];
          assert.ok(task);
          assert.deepEqual(lintTask(task).violations.filter((violation) => violation.severity === "block"), [],
            "the changed-task lint refuses a filing that the local task linter accepts");
        }
        return fakeWorker(`PROPOSED: file ${id}`);
      },
    } as never).catch(() => undefined); // the push/PR steps have no network in this fixture
  });

  assert.equal(attempts, 3, "the lane relints local and changed-task failures, then proceeds");
  assert.equal(planLintCalls, 3, "changed-task lint runs after each proposed filing");
  assert.equal(ledger.find((row) => row.step === "plan.relint_plan_lint_unavailable")?.reason,
    "fixture changed-task lint unavailable", "an unreadable changed-task lint is named and the local finding still relints");
  assert.match(prompts[1], /FAILED the plan's own linter/, "attempt 2 got the local-lint finding");
  assert.match(prompts[1], /\[proof-dialect\]/, "carrying the REAL check name from the REAL linter");
  for (const check of ["shared-proof", "call-site", "new-shard-rule-suite"]) {
    assert.match(prompts[2], new RegExp(`\\[${check}\\]`), `attempt 3 got changed-task ${check}`);
  }
  assert.equal(ledger.filter((l) => l.step === "plan.relint").length, 2, "both redrafts are on the ledger");
  assert.equal(ledger.filter((l) => l.step === "plan.relint_refused").length, 0, "a converged run refuses nothing");
});

test("PLAN LANE: an unconverged filing REFUSES before any PR, and ledgers why", async () => {
  let attempts = 0;
  const ledger = await withLane(undefined, async () => {
    const { planCommand } = await import("../src/run-task.js");
    await planCommand(["--mode=create", "a", "fixture", "brief"], {
      spawn: async (args: { cwd: string; prompt: string }) => {
        attempts++;
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        const id = reservedFromPrompt(args.prompt);
        writeFileSync(join(dir, `${id}-x.yaml`), DIRTY_TASK(id)); // never fixes it
        return fakeWorker(`PROPOSED: file ${id}`);
      },
    } as never).catch(() => undefined);
  });

  assert.equal(attempts, MAX_RELINT_ATTEMPTS, "bounded — the lane cannot burn turns forever");
  const refused = ledger.filter((l) => l.step === "plan.relint_refused");
  assert.equal(refused.length, 1, "the refusal is ledgered exactly once");
  assert.equal(refused[0].stop, "exhausted");
  assert.deepEqual(refused[0].checks, ["proof-dialect"], "naming the check that actually blocked");
  assert.equal(ledger.filter((l) => l.step === "pr.opened").length, 0, "and NO PR was opened — the whole point");
});

// ── (5) THE TRIAGE LANE — the same, on the lane that actually runs ───────────

const FEEDBACK_ID = "fb-fixture-relint";
const seedFeedback = (seed: string): void => {
  mkdirSync(join(seed, "plan", "feedback"), { recursive: true });
  writeFileSync(
    join(seed, "plan", "feedback", `${FEEDBACK_ID}.yaml`),
    // The REAL schema — `triagePrompt` reads entry.attachments.length, so an entry missing it
    // throws before the worker is even spawned (which is how this fixture first failed).
    [
      `id: ${FEEDBACK_ID}`,
      "ts: 2026-08-02T00:00:00.000Z",
      'raw: "a fixture feedback entry for the relint loop"',
      "origin: human",
      "attachments: []",
      "status: new",
      "",
    ].join("\n"),
  );
};

test("TRIAGE LANE: changed-task lint relints clean filings", async () => {
  let attempts = 0;
  let triageLintCalls = 0;
  let filedId = "";
  const prompts: string[] = [];
  const ledger = await withLane(seedFeedback, async () => {
    const { triageCommand } = await import("#src/run-task.js");
    await triageCommand([FEEDBACK_ID], {
      lintPlanForReviewFn: async () => {
        const call = triageLintCalls++;
        if (call === 0) return { ran: false, reason: "fixture changed-task lint unavailable" };
        return {
          ran: true,
          label: "fixture changed-task lint",
          checked: 1,
          violations: call === 1
            ? [
                `${filedId} [shared-proof] fixture push lint refuses this otherwise-clean filing`,
                `${filedId} [call-site] fixture push lint requires a caller criterion`,
                `${filedId} [new-shard-rule-suite] fixture push lint rejects the suite basename`,
              ]
            : [],
        };
      },
      spawn: async (args: { cwd: string; prompt: string }) => {
        attempts++;
        prompts.push(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        filedId = reservedFromPrompt(args.prompt, filedId || undefined);
        const id = filedId;
        const yaml = attempts === 1 ? DIRTY_TASK(id) : CLEAN_TASK(id);
        writeFileSync(join(dir, `${id}-x.yaml`), yaml);
        if (attempts > 1) {
          const task = parseTasksFromYaml(yaml, "triage changed-task fixture")[0];
          assert.ok(task);
          assert.deepEqual(lintTask(task).violations.filter((violation) => violation.severity === "block"), [],
            "the changed-task lint refuses a filing that the local task linter accepts");
        }
        return fakeWorker(`PROPOSED: file ${id}`);
      },
    } as never).catch(() => undefined);
  });

  assert.equal(attempts, 3, "triage relints local and changed-task failures, then proceeds");
  assert.equal(triageLintCalls, 3, "changed-task lint runs after each proposed filing");
  assert.equal(ledger.find((row) => row.step === "triage.relint_plan_lint_unavailable")?.reason,
    "fixture changed-task lint unavailable", "an unreadable changed-task lint is named and the local finding still relints");
  assert.match(prompts[1], /FAILED the plan's own linter/);
  assert.match(prompts[1], /\[proof-dialect\]/, "the worker is handed the local linter's finding");
  for (const check of ["shared-proof", "call-site", "new-shard-rule-suite"]) {
    assert.match(prompts[2], new RegExp(`\\[${check}\\]`), `attempt 3 got changed-task ${check}`);
  }
  assert.equal(ledger.filter((l) => l.step === "triage.relint").length, 2);
  assert.equal(ledger.filter((l) => l.step === "triage.relint_refused").length, 0);
});

test("TRIAGE LANE: the AGGREGATE assertion — what the loop lets through has NO blocking violation at all", async () => {
  // Trap 3: a test that pins one rule passes while a different rule blocks the PR. This asserts the
  // whole linter's blocking set is empty for what the loop accepted, not that one check passed.
  let filedYaml = "";
  await withLane(seedFeedback, async () => {
    const { triageCommand } = await import("../src/run-task.js");
    await triageCommand([FEEDBACK_ID], {
      spawn: async (args: { cwd: string; prompt: string }) => {
        const id = reservedFromPrompt(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        filedYaml = CLEAN_TASK(id);
        writeFileSync(join(dir, `${id}-x.yaml`), filedYaml);
        return fakeWorker(`PROPOSED: file ${id}`);
      },
    } as never).catch(() => undefined);
  });

  const task = parseTasksFromYaml(filedYaml, "filed")[0];
  const blocking = lintTask(task).violations.filter((v) => v.severity === "block");
  assert.deepEqual(blocking.map((v) => v.check), [], `the accepted filing must have NO blocking violation; got ${JSON.stringify(blocking, null, 2)}`);
});

test("TRIAGE LANE: an unconverged filing refuses, ledgers the reason, and opens no PR", async () => {
  let attempts = 0;
  const ledger = await withLane(seedFeedback, async () => {
    const { triageCommand } = await import("../src/run-task.js");
    await triageCommand([FEEDBACK_ID], {
      spawn: async (args: { cwd: string; prompt: string }) => {
        attempts++;
        const id = reservedFromPrompt(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${id}-x.yaml`), DIRTY_TASK(id));
        return fakeWorker(`PROPOSED: file ${id}`);
      },
    } as never).catch(() => undefined);
  });

  assert.equal(attempts, MAX_RELINT_ATTEMPTS, "bounded on the lane that fires unattended");
  const refused = ledger.filter((l) => l.step === "triage.relint_refused");
  assert.equal(refused.length, 1);
  assert.deepEqual(refused[0].checks, ["proof-dialect"]);
  assert.equal(ledger.filter((l) => l.step === "pr.opened").length, 0, "no PR — this is the $1.48 that is no longer spent on a doomed filing");
});


test("triage relint keeps the original contract for a fresh worker", async () => {
  const prompts: string[] = [];
  const ledger = await withLane(seedFeedback, async () => {
    const { triageCommand } = await import("#src/run-task.js");
    await triageCommand([FEEDBACK_ID], {
      spawn: async (args: { cwd: string; prompt: string }) => {
        prompts.push(args.prompt);
        const id = reservedFromPrompt(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        const yaml = (prompts.length === 1 ? DIRTY_TASK(id) : CLEAN_TASK(id))
          .replace("origin: architect", `origin: feedback#${FEEDBACK_ID}`);
        writeFileSync(join(dir, `${id}-x.yaml`), yaml);
        // A fresh worker can follow only the protocol actually present in this invocation.
        const text = args.prompt.includes("Exactly one of ALREADY_DECIDED / AMBIGUOUS / PROPOSED must be the LAST line")
          ? `PROPOSED: file ${id}` : "The YAML is now fixed.";
        return { ...fakeWorker(text), sessionId: `fresh-relint-${prompts.length}` };
      },
    } as never).catch(() => undefined);
  });
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].startsWith(`${prompts[0]}\n\n`), "the exact original feedback envelope, scope and verdict contract survive");
  assert.match(prompts[1], /\[proof-dialect\]/, "the current real lint failure is appended");
  assert.equal(ledger.filter(row => row.step === "triage.relint").length, 1);
  const errors = ledger.filter(row => row.step === "triage.error");
  assert.equal(errors.length, 1);
  assert.match(String(errors[0].error), /^live-write-guard: REFUSED git-push/, "the valid verdict reaches the unchanged write guard, never a missing-protocol error");
  assert.equal(ledger.filter(row => row.step === "pr.opened").length, 0);
});

test("relint preserves one original contract and only the current findings at every attempt", async () => {
  const initial = "ORIGINAL_SCOPE: plan/tasks.d/W1-T900-x.yaml only\nNO_NEW_AUTHORITY\nPROPOSED: is the verdict protocol";
  const prompts: string[] = [];
  const result = await runRelintLoop({
    lane: "plan", filedIds: ["W1-T900"], initialPrompt: initial,
    run: async prompt => { prompts.push(prompt); return true; }, filed: () => true,
    lint: () => prompts.length === 1 ? [V("proof-dialect", "FIRST_FINDING")]
      : prompts.length === 2 ? [V("declared-scope", "SECOND_FINDING")] : [],
    log: () => {},
  });
  assert.equal(result.stop, "clean");
  assert.equal(result.attempts, MAX_RELINT_ATTEMPTS);
  for (const prompt of prompts.slice(1)) {
    assert.ok(prompt.startsWith(`${initial}\n\n`));
    assert.equal(prompt.split(initial).length - 1, 1, "the original contract is not recursively duplicated");
  }
  assert.ok(prompts[1].includes("FIRST_FINDING"));
  assert.ok(prompts[2].includes("SECOND_FINDING"));
  assert.ok(!prompts[2].includes("FIRST_FINDING"), "superseded findings do not accumulate");
});

test("lintPlanForReview runs its real offline child against changed tasks", async () => {
  let outcome: { ran: true; checked: number; violations: string[] } | { ran: false; reason: string } | undefined;
  await withLane(undefined, async (configRoot) => {
    const repoDir = join(configRoot, "repos", "remudero");
    const taskId = "W1-T90000";
    const shardDir = join(repoDir, "plan", "tasks.d");
    mkdirSync(shardDir, { recursive: true });
    const marker = "relint_real_child_fixture_discriminates_head";
    const fixture = [
      `- id: ${taskId}`,
      `  title: "a guard with a head-only proof line"`,
      "  repo: remudero",
      "  origin: architect",
      "  depends_on: []",
      "  type: implement",
      "  design: |",
      "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
      "  verify: auto",
      "  status: queued",
      "  attempts: 0",
      "  files: [test/relint-loop.test.ts]",
      "  acceptance:",
      '    - claim: "the new fixture line distinguishes the head from base"',
      "      kind: guard",
      '      proof: "grep: const relint_real_child_fixture_discriminates_head in test/relint-loop.test.ts"',
      "",
    ].join("\n");
    writeFileSync(join(shardDir, `${taskId}-fixture.yaml`), fixture);
    mkdirSync(join(repoDir, "test"), { recursive: true });
    writeFileSync(join(repoDir, "test", "relint-loop.test.ts"), `const ${marker} = true;\n`);
    const proofHit = execFileSync("grep", ["-arn", "--", `const ${marker}`, "test/relint-loop.test.ts"], { cwd: repoDir, encoding: "utf8" });
    assert.match(proofHit, /relint_real_child_fixture_discriminates_head/);
    execFileSync("git", ["-C", repoDir, "add", "plan/tasks.d", "test/relint-loop.test.ts"], { encoding: "utf8", env: GIT_ENV });
    execFileSync("git", ["-C", repoDir, "commit", "--quiet", "-m", "test: add a clean changed-task fixture"], {
      encoding: "utf8",
      env: GIT_ENV,
    });

    const { lintPlanForReview } = await import("#src/run-task.js");
    outcome = await lintPlanForReview(repoDir);
  });

  assert.equal(outcome?.ran, true, "the default path launched and parsed the real lint-plan child");
  if (!outcome?.ran) return;
  assert.equal(outcome.checked, 1, "positive control: lint-plan observed the one changed task");
  assert.deepEqual(outcome.violations, [], "the changed task passes the real changed-task lint");
});

// W1-T16967: a plan or triage run whose own changed-task lint could not run opens no pull request.
// OBSERVED 2026-12-15, console #2873: the expand planner's lint "exited 1 with no summary" (ledger
// plan.relint_plan_lint_unavailable 03:46:23Z), planLintRelintViolations read that as no violations, the lane proposed
// and opened the PR at 03:47Z, and the review then withheld its PASS for the same reason. These cases live in this
// suite (already an importer of src/run-task.ts) so the affected-suite reach ceiling gains no importer.

const T16967_TASK = (id: string): string => [
  `- id: ${id}`,
  `  title: "a clean task the local linter accepts"`,
  "  repo: remudero",
  "  origin: architect",
  "  depends_on: []",
  "  type: implement",
  "  design: |",
  "    NO-INVARIANTS: synthetic lint fixture with no inherited behavior to preserve",
  "  verify: auto",
  "  status: queued",
  "  attempts: 0",
  "  files: [test/relint-loop.test.ts]",
  "  acceptance:",
  '    - claim: "the thing holds"',
  '      proof: "unit test: test/relint-loop.test.ts"',
  "",
].join("\n");

const T16967_FEEDBACK_ID = "fb-fixture-unlinted";

/** The seed files of the lane's origin: one clean task on main, plus a feedback entry for the triage lane. */
function t16967SeedFiles(withFeedback: boolean): Record<string, string> {
  const files: Record<string, string> = {
    "plan/tasks.yaml": T16967_TASK("W1-T4"),
    "plan/tasks.d/.keep": "",
    "MASTER-PLAN.md": "# MASTER PLAN\n\nfixture\n",
  };
  if (withFeedback) {
    files[`plan/feedback/${T16967_FEEDBACK_ID}.yaml`] = [
      `id: ${T16967_FEEDBACK_ID}`, "ts: 2026-08-02T00:00:00.000Z", 'raw: "a fixture feedback entry"', "origin: human",
      "attachments: []", "status: new", "",
    ].join("\n");
  }
  return files;
}

async function withT16967Lane(withFeedback: boolean, body: () => Promise<void>): Promise<Array<Record<string, unknown>>> {
  const home = mkdtempSync(join(tmpdir(), "rmd-t16967-home-"));
  const configRoot = mkdtempSync(join(tmpdir(), "rmd-t16967-root-"));
  const shim = ghShim([
    { when: "pr list", stdout: "[]" }, { when: "--json body", stdout: '{"body":""}' }, { when: "pr diff", stdout: "" },
  ], { kind: "t16967-gh" });
  let bare = "";
  const savedHome = process.env.HOME;
  const savedPath = process.env.PATH;
  try {
    mkdirSync(join(home, ".config", "remudero"), { recursive: true });
    writeFileSync(join(home, ".config", "remudero", "config.json"),
      JSON.stringify({ claudeBin: "/usr/bin/true", root: configRoot, installRoot: REPO_ROOT }, null, 2));
    process.env.HOME = home;
    const originUrl = execFileSync("git", ["-C", REPO_ROOT, "config", "--get", "remote.origin.url"], { encoding: "utf8" }).trim();
    const repoName = originUrl.match(/[/:]([^/:]+)\/([^/]+?)(?:\.git)?$/)![2];
    const repoDir = join(configRoot, "repos", repoName);
    mkdirSync(dirname(repoDir), { recursive: true });
    const { origin, clone } = originWithClone(repoDir, { seed: t16967SeedFiles(withFeedback) });
    bare = origin.dir;
    clone.git("config", "user.name", "t");
    clone.git("config", "user.email", "t@t");
    process.env.PATH = `${shim.dir}:${savedPath}`;
    await body();
    const p = join(configRoot, "state", "ledger.ndjson");
    return existsSync(p) ? readFileSync(p, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>) : [];
  } finally {
    process.env.HOME = savedHome;
    process.env.PATH = savedPath;
    for (const d of [bare, home, configRoot, shim.dir]) if (d) rmSync(d, { recursive: true, force: true });
  }
}

function t16967ReservedId(prompt: string): string {
  const id = /RESERVED these ids for this run: (W\d+-T\d+)/.exec(prompt)?.[1] ?? /USE EXACTLY `(W\d+-T\d+)`/.exec(prompt)?.[1];
  assert.ok(id, `the lane prompt must name its reserved id; got: ${prompt.slice(0, 240)}`);
  return id;
}

function t16967Worker(text: string): WorkerResult {
  return {
    sessionId: "T16967", costUsd: 0, numTurns: 1, text, blocks: [text], stderr: "", subtype: "success",
    isError: false, apiError: false, model: "claude-opus-5", effort: "high",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, totalCostUsd: 0,
    billingMode: "subscription", verdict: "success", qualitySuspect: false, compactionEvents: [], childEnvKeys: [],
  } as unknown as WorkerResult;
}

type T16967Lane = "plan" | "triage";

/** Drives the real lane with an injected worker that files one LINT_CLEAN task and a scripted changed-task lint. */
async function runT16967Lane(lane: T16967Lane, lints: (filedId: string) => PlanLintOutcome[]): Promise<{
  ledger: Array<Record<string, unknown>>; workerCalls: number; lintCalls: number;
}> {
  let workerCalls = 0;
  let lintCalls = 0;
  let filedId = "";
  const ledger = await withT16967Lane(lane === "triage", async () => {
    const opts = {
      lintPlanForReviewFn: async (): Promise<PlanLintOutcome> => {
        const script = lints(filedId);
        return script[Math.min(lintCalls++, script.length - 1)];
      },
      spawn: async (args: { cwd: string; prompt: string }) => {
        workerCalls++;
        filedId = t16967ReservedId(args.prompt);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${filedId}-x.yaml`), T16967_TASK(filedId));
        return t16967Worker(`PROPOSED: file ${filedId}`);
      },
    };
    const run = await import("#src/run-task.js");
    const done = lane === "plan"
      ? run.planCommand(["--mode=create", "a", "fixture", "brief"], opts as never)
      : run.triageCommand([T16967_FEEDBACK_ID], opts as never);
    await done.catch(() => undefined); // the push/PR steps have no network in this fixture
  });
  return { ledger, workerCalls, lintCalls };
}

const LINT_UNAVAILABLE: Extract<PlanLintOutcome, { ran: false }> = { ran: false, reason: "lint-plan exited 1 with no summary" };
const LINT_CLEAN: PlanLintOutcome = { ran: true, label: "fixture changed-task lint", checked: 1, violations: [] };

async function assertUnlintedRefusal(lane: T16967Lane): Promise<void> {
  const { ledger, workerCalls, lintCalls } = await runT16967Lane(lane, () => [LINT_UNAVAILABLE]);
  assert.equal(workerCalls, 1, "a lint that cannot run hands the worker nothing to redraft");
  assert.equal(lintCalls, 2, "the lint is run once more before the lane refuses");
  const refused = ledger.filter((row) => row.step === `${lane}.relint_refused`);
  assert.equal(refused.length, 1, `exactly one ${lane}.relint_refused row`);
  assert.equal(refused[0].stop, "plan-lint-unavailable");
  assert.deepEqual(refused[0].checks, ["plan-lint-unavailable"]);
  assert.deepEqual(refused[0].reasons, [LINT_UNAVAILABLE.reason, LINT_UNAVAILABLE.reason], "both lint reasons are named");
  assert.equal(ledger.filter((row) => row.step === "pr.opened").length, 0, "no pull request is opened");
}

test("W1-T16967 criterion 1: a plan run whose changed-task lint cannot run, even when run again, refuses and opens no pull request", () =>
  assertUnlintedRefusal("plan"));
test("W1-T16967 criterion 2: a triage run whose changed-task lint cannot run, even when run again, refuses and opens no pull request", () =>
  assertUnlintedRefusal("triage"));

for (const lane of ["plan", "triage"] as const) {
  test(`W1-T16967 criterion 3: a ${lane} run whose lint runs on the second try is judged by that lint`, async () => {
    const clean = await runT16967Lane(lane, () => [LINT_UNAVAILABLE, LINT_CLEAN]);
    assert.equal(clean.lintCalls, 2);
    assert.equal(clean.ledger.filter((row) => row.step === `${lane}.relint_refused`).length, 0,
      "a retried lint that runs clean lets the filing proceed");

    const named = await runT16967Lane(lane, (id) => [LINT_UNAVAILABLE, { ...LINT_CLEAN, violations: [
      `${id} [grep-proof-bare-identifier] criterion 4 \`grep: delegations in lib/page-titles.ts\` uses a bare identifier`,
    ] }]);
    const refused = named.ledger.filter((row) => row.step === `${lane}.relint_refused`);
    assert.equal(refused.length, 1, "a retried lint that names a violation on a filed id refuses");
    assert.equal(refused[0].stop, "plan-lint-retried");
    assert.deepEqual(refused[0].checks, ["grep-proof-bare-identifier"]);
    assert.equal(named.ledger.filter((row) => row.step === "pr.opened").length, 0);
  });

  test(`W1-T16967 criterion 4: invariant:a-lint-that-ran-is-unchanged — a ${lane} run whose first lint runs clean is never linted again`, async () => {
    const { ledger, lintCalls, workerCalls } = await runT16967Lane(lane, () => [LINT_CLEAN]);
    assert.equal(workerCalls, 1);
    assert.equal(lintCalls, 1, "no second lint when the first one ran");
    assert.equal(ledger.filter((row) => row.step === `${lane}.relint_refused`).length, 0);
  });
}

// ── W1-T15550: a linter that ran and refused the filed plan is not an unavailable linter ─────────────────────

type ReviewLint = (typeof import("#src/run-task.js"))["lintPlanForReview"];

/** Drives the real triage lane; the worker files `drafts[n]` on attempt n+1 and the last draft after that. */
async function runTriageWithPlanLint(drafts: Array<(id: string) => string>, lintFn: (real: ReviewLint) => ReviewLint,
  seedExtra: (seed: string) => void = seedFeedback): Promise<{
  ledger: Array<Record<string, unknown>>; prompts: string[]; outcomes: PlanLintOutcome[]; filedId: string;
}> {
  const prompts: string[] = [];
  const outcomes: PlanLintOutcome[] = [];
  let filedId = "";
  const ledger = await withLane(seedExtra, async () => {
    const { lintPlanForReview, triageCommand } = await import("#src/run-task.js");
    const lint = lintFn(lintPlanForReview);
    await triageCommand([FEEDBACK_ID], {
      lintPlanForReviewFn: async (...args: Parameters<ReviewLint>): Promise<PlanLintOutcome> => {
        const outcome = await lint(...args);
        outcomes.push(outcome);
        return outcome;
      },
      spawn: async (args: { cwd: string; prompt: string }) => {
        prompts.push(args.prompt);
        filedId = reservedFromPrompt(args.prompt, filedId || undefined);
        const dir = join(args.cwd, "plan", "tasks.d");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, `${filedId}-x.yaml`), drafts[Math.min(prompts.length, drafts.length) - 1](filedId));
        return fakeWorker(`PROPOSED: file ${filedId}`);
      },
    } as never).catch(() => undefined); // the push/PR steps have no network in this fixture
  });
  return { ledger, prompts, outcomes, filedId };
}

const unavailableRows = (ledger: Array<Record<string, unknown>>): unknown[] =>
  ledger.filter((row) => row.step === "triage.relint_plan_lint_unavailable").map((row) => row.reason);

test("TRIAGE LANE: the real plan linter runs for a valid filing", async () => {
  const valid = await runTriageWithPlanLint([CLEAN_TASK], (real) => real);
  assert.equal(valid.prompts.length, 1);
  assert.equal(valid.outcomes.length, 1);
  const outcome = valid.outcomes[0];
  assert.ok(outcome.ran, `the real lint-plan child ran: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.checked, 1, "positive control: it saw the one filed task");
  assert.deepEqual(outcome.violations, []);
  assert.deepEqual(unavailableRows(valid.ledger), []);

  // The shape every production row had: the child ran and refused to load the filed record.
  const redrafted = await runTriageWithPlanLint(
    [(id) => CLEAN_TASK(id).replace("status: queued", "status: pending"), CLEAN_TASK],
    (real) => real,
  );
  const id = redrafted.filedId;
  assert.equal(redrafted.prompts.length, 2, "the refusal is redrafted into a valid filing");
  assert.ok(redrafted.prompts[1].includes(`${id}: task ${id}: invalid status 'pending'`), "the child's own refusal reaches the worker");
  assert.deepEqual(unavailableRows(redrafted.ledger), [], "a linter that ran is never recorded as unavailable");
  assert.equal(redrafted.ledger.filter((row) => row.step === "triage.relint_refused").length, 0);
});

// W1-T20491: the 2026-12-31 refusal. Both lints, the lane's own and the real child's, refused a proof on a Dockerfile.
const DOCKERFILE_TASK = (target: string) => (id: string): string => CLEAN_TASK(id)
  .replace("files: [test/filed-fixture.test.ts]", `files: [${target}]`)
  .replace("grep: the filed line in test/filed-fixture.test.ts", `grep: cloudflare/cloudflared:2026.12.2@sha256 in ${target}`);

test("W1-T20491: a triage filing whose grep proof names an existing Dockerfile passes both lints", async () => {
  const run = await runTriageWithPlanLint([DOCKERFILE_TASK("deploy/cloudflared/Dockerfile")], (real) => real, (seed) => {
    seedFeedback(seed);
    mkdirSync(join(seed, "deploy", "cloudflared"), { recursive: true });
    writeFileSync(join(seed, "deploy", "cloudflared", "Dockerfile"), "FROM cloudflare/cloudflared:2026.11.0\n");
  });
  assert.equal(run.prompts.length, 1, "no redraft is bought");
  const outcome = run.outcomes[0];
  assert.ok(outcome.ran, `the real lint-plan child ran: ${JSON.stringify(outcome)}`);
  assert.equal(outcome.checked, 1, "positive control: it saw the one filed task");
  assert.deepEqual(outcome.violations, []);
  assert.equal(run.ledger.filter((row) => row.step === "triage.relint_refused").length, 0);
});

test("W1-T20491: a triage filing whose grep proof names an absent Dockerfile is still refused and recorded", async () => {
  const run = await runTriageWithPlanLint([DOCKERFILE_TASK("deploy/absent/Dockerfile")], () => async () => LINT_CLEAN);
  assert.equal(run.prompts.length, MAX_RELINT_ATTEMPTS);
  const refused = run.ledger.filter((row) => row.step === "triage.relint_refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0].stop, "exhausted");
  assert.deepEqual([...refused[0].checks as string[]].sort(), ["proof-dialect", "proof-grep-safety"]);
});

test("TRIAGE LANE: an unavailable plan linter records its reason", async () => {
  // Each child result goes through the real lintPlanForReview; only the spawn itself is substituted. One per draft.
  const childResults = [
    { status: null, signal: "SIGKILL", stderr: "" },
    // Refused by name, but about the harness's own arguments rather than the filed task.
    { status: 2, signal: null, stderr: "### rmd lint-plan: cannot resolve --base 0000000\n" },
    // A crash that happens to mention the filed task judged nothing.
    { status: 1, signal: null, stderr: "crashed reading FILED\n" },
  ] as const;
  let filed = "";
  let calls = 0;
  const draft = (lines: (id: string) => string) => (id: string): string => lines(filed = id);
  const run = await runTriageWithPlanLint([draft(DIRTY_TASK), draft(DIRTY_TASK), draft(CLEAN_TASK)], (real) => (dir, git, _run, options) => {
    const child = childResults[Math.min(calls++, childResults.length - 1)];
    return real(dir, git, async () => ({ status: child.status, signal: child.signal, stdout: "", stderr: child.stderr.replace("FILED", filed) }), options);
  });
  const [killed, unresolved, crashed, ...rest] = unavailableRows(run.ledger).map(String);
  assert.equal(killed, "lint-plan killed by SIGKILL");
  assert.match(unresolved, /^cannot resolve --base 0000000/);
  assert.equal(crashed, `lint-plan exited 1 with no summary; it printed: crashed reading ${run.filedId}`);
  assert.deepEqual(rest, [], "one row per attempt");
  assert.equal(run.ledger.find((row) => row.step === "triage.relint_refused")?.stop, "plan-lint-unavailable");
});

// ── W1-T19134: the plan lane reads such a refusal the same way ───────────────────────────────────────────────

/** The outcome lintPlanForReview gives for a child that ran and turned the plan down by name. */
function refusedBy(reason: string): PlanLintOutcome {
  const outcome = { ran: false as const, reason, refused: true as const };
  return outcome;
}
const PENDING_REFUSAL = (id: string): string => `${id}: task ${id}: invalid status 'pending'`;

test("W1-T19134 criterion 1: a plan-lane load refusal naming a reserved id is redrafted, not recorded as unavailable", async () => {
  const { ledger, workerCalls } = await runT16967Lane("plan", (id) => [refusedBy(PENDING_REFUSAL(id)), LINT_CLEAN]);
  assert.equal(workerCalls, 2, "the refusal goes back to the worker for one redraft");
  assert.deepEqual(ledger.filter((row) => row.step === "plan.relint_plan_lint_unavailable"), []);
  const relints = ledger.filter((row) => row.step === "plan.relint");
  assert.equal(relints.length, 1);
  assert.match(String((relints[0].violations as string[])[0]), /invalid status 'pending'/, "the redraft names the refusal");
  assert.equal(ledger.filter((row) => row.step === "plan.relint_refused").length, 0, "the redraft converges");
});

test("W1-T19134 criterion 2: a plan-lane rerun that refuses a filed record by name is not recorded as plan-lint-unavailable", async () => {
  const { ledger, lintCalls } = await runT16967Lane("plan", (id) => [LINT_UNAVAILABLE, refusedBy(PENDING_REFUSAL(id))]);
  assert.equal(lintCalls, 2);
  const refused = ledger.filter((row) => row.step === "plan.relint_refused");
  assert.equal(refused.length, 1);
  assert.equal(refused[0].stop, "plan-lint-retried");
  assert.deepEqual(refused[0].checks, ["plan-load"]);
  assert.match(String((refused[0].violations as string[])[0]), /invalid status 'pending'/);
  assert.equal(ledger.filter((row) => row.step === "pr.opened").length, 0, "no pull request is opened");
});

test("W1-T19134 criterion 3: a plan-lane lint that could not run is still recorded as unavailable with its reason", async () => {
  // Refused by name, but about the harness's own arguments rather than a filed task.
  const unresolved = refusedBy("cannot resolve --base 0000000");
  for (const outcome of [LINT_UNAVAILABLE, unresolved]) {
    const { ledger, workerCalls } = await runT16967Lane("plan", () => [outcome]);
    assert.equal(workerCalls, 1, "nothing to redraft");
    assert.deepEqual(ledger.filter((row) => row.step === "plan.relint_plan_lint_unavailable").map((row) => row.reason),
      [(outcome as { reason: string }).reason]);
    assert.equal(ledger.find((row) => row.step === "plan.relint_refused")?.stop, "plan-lint-unavailable");
  }
});
