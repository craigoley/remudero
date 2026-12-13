/**
 * W1-T16679: a fix rung whose live head is GitHub's update-branch merge of origin/main into the
 * commit the rung last pushed keeps working on that head. PR #22013 stood down on exactly this
 * head (66e50f4b1, "Merge branch 'main' into run-W1-T15571-1796955297653", parents 0e0d5e445 and
 * a main commit, tree equal to the clean merge). Every head here is a real commit built the way
 * update-branch builds it; nothing about the decision reads an author name.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test, type TestContext } from "node:test";

import { adoptUpdateBranchMerge } from "#src/cli/commands/fix.js";
import { runFixRung, type LiveHeadResult } from "#test/helpers/run-task-test.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";
import type { CriterionVerdict, ReviewVerdict } from "#src/lib/review.js";
import type { IssueGateway, OpenIssue } from "#src/lib/escalate.js";
import type { Mount } from "#src/lib/mounts.js";
import type { Config } from "#src/lib/config.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";

const BRANCH = "run-W1-T0000-1";
const MOVED = /branch moved by a non-rung push/;

interface Heads {
  origin: GitRepo;
  wt: GitRepo;
  /** The rung's own last push. */
  a: string;
  /** GitHub's update-branch merge of main into `a`. */
  u: string;
}

function commitFile(repo: GitRepo, file: string, content: string, message: string): string {
  writeFileSync(join(repo.dir, file), content);
  repo.git("add", file);
  repo.git("commit", "--quiet", "-m", message);
  return repo.git("rev-parse", "HEAD");
}

/** Origin holds main and the run branch; the rung's worktree is a clone that has seen only its own push `a`. */
function updateBranchHeads(t: TestContext): Heads {
  const origin = gitRepo({ scope: t, kind: "w1t16679-origin" });
  commitFile(origin, "base.txt", "base\n", "chore: seed");
  origin.git("checkout", "--quiet", "-b", BRANCH);
  const a = commitFile(origin, "fix.txt", "rung work\n", "fix: the rung's own push");
  origin.git("checkout", "--quiet", "main");
  const wt = gitRepo({ scope: t, kind: "w1t16679-wt", cloneFrom: origin.dir });
  wt.git("checkout", "--quiet", BRANCH);
  commitFile(origin, "main.txt", "main moved\n", "feat: main moves on");
  origin.git("checkout", "--quiet", BRANCH);
  origin.git("merge", "--quiet", "--no-ff", "-m", `Merge branch 'main' into ${BRANCH}`, "main");
  return { origin, wt, a, u: origin.git("rev-parse", "HEAD") };
}

/** A plain git port over the worktree; the full-rung tests below drive the rung's own default port instead. */
const portFor = (wt: GitRepo) => async (args: string[]) =>
  (await promisify(execFile)("git", ["-C", wt.dir, ...args], { encoding: "utf8", maxBuffer: 1 << 26 })).stdout;

// ── the full rung ────────────────────────────────────────────────────────────────────────────────

function result(over: Partial<WorkerResult> = {}): WorkerResult {
  return {
    sessionId: "s", costUsd: 0, numTurns: 0, text: "", blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "default", effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false, ...over,
  };
}

const unmet: CriterionVerdict = { claim: "criterion A holds", met: false, proof: "proof", reason: "r", proof_exec: "not_executable" };

function verdict(state: "success" | "failure", headSha: string): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return {
    state, criteria: [{ ...unmet, met: state === "success" }], testTheater: false, summary: state, floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false, headSha, reviewerOutcome: "success",
  };
}

function issueStore(): IssueGateway & { calls: Array<{ title: string; body: string }> } {
  const calls: Array<{ title: string; body: string }> = [];
  const open: OpenIssue[] = [];
  return {
    calls,
    create(title, body) {
      const url = `https://github.com/acme/remudero/issues/${900 + calls.length}`;
      calls.push({ title, body });
      open.push({ number: 900 + calls.length, url, title, body });
      return url;
    },
    listOpen: () => open,
    comment() {},
  };
}

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 400, contextBudget: 120000 };

/**
 * Round 1 lands `a` (its review fails, so the rung heads for round 2); before round 2's strike the live head
 * reads `live`. Round 2's review passes, so a rung that does not stand down ends `fixed` after two strikes.
 */
async function driveRung(wt: GitRepo, a: string, live: LiveHeadResult) {
  const spawns: SpawnWorkerArgs[] = [];
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const said: string[] = [];
  const reviewed: string[] = [];
  const issues = issueStore();
  let round = 0;
  const outcome = await runFixRung({
    taskId: "W1-T0000", runId: "W1-T0000-1", task: { id: "W1-T0000", title: "Some task" },
    prUrl: "https://github.com/acme/remudero/pull/1", branch: BRANCH, worktreePath: wt.dir,
    initialSessionId: "session-0", mount: MOUNT, settingsFile: join(wt.dir, ".no-settings.json"), config: {} as Config,
    budgetUsd: 10, reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: wt.dir, reviewerMount: MOUNT },
    strikeCap: 2,
    initialReview: verdict("failure", "0000000000000000000000000000000000000000"),
    deps: {
      fetchPrBody: async () => "## Summary\n\nfixture.\n\nRemudero-Task: W1-T0000\n",
      spawn: async (args) => {
        spawns.push(args);
        return result({ sessionId: `fix-session-${spawns.length}` });
      },
      waitForCiGreen: async () => "green",
      runReview: async () => {
        round++;
        const head = wt.git("rev-parse", "HEAD");
        reviewed.push(head);
        return round === 1 ? verdict("failure", a) : verdict("success", head);
      },
      push: () => {},
      issues,
      ledgerPath: join(mkdtempSync(join(tmpdir(), "rmd-w1t16679-")), "ledger.ndjson"),
      log: (step, extra) => logs.push({ step, extra }),
      say: (line) => said.push(line),
      account: (r) => r,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readLiveHead: async () => (round === 0 ? { ok: true, headSha: a, author: "rung" } : live),
    },
  });
  return { outcome, spawns, logs, said, issues, reviewed };
}

test("W1-T16679 criterion 1: a live head that is update-branch's merge of origin/main into the rung's last push is adopted, not stood down on", async (t) => {
  const { wt, a, u } = updateBranchHeads(t);
  assert.throws(() => wt.git("cat-file", "-e", u), "the worktree has not fetched the merge yet");
  assert.equal(wt.git("rev-parse", "HEAD"), a, "the worktree holds only the rung's own push before the read");
  assert.deepEqual(await adoptUpdateBranchMerge(portFor(wt), a, u), { kind: "adopted" });
  assert.equal(wt.git("rev-parse", "HEAD"), u, "the worktree now stands on the merge, so the next push fast-forwards it");
  assert.equal(wt.git("rev-parse", "HEAD^1"), a);
});

test("W1-T16679 criterion 1: the rung continues on the update-branch merge and spends its next strike there, with no stand-down", async (t) => {
  const { wt, a, u } = updateBranchHeads(t);
  const run = await driveRung(wt, a, { ok: true, headSha: u, author: "remudero-fleet[bot]" });
  assert.equal(run.logs.filter((l) => l.step === "fix.stood_down").length, 0, JSON.stringify(run.outcome.standDownReason));
  assert.doesNotMatch(run.outcome.standDownReason ?? "", MOVED);
  assert.equal(run.issues.calls.length, 0, "no branch-moved escalation is opened");
  assert.equal(run.spawns.length, 2, "round 2's strike is spent on the adopted head");
  assert.equal(run.outcome.outcome, "fixed");
  assert.equal(run.reviewed[1], u, "round 2 worked on the merge commit itself");
  assert.ok(run.said.some((line) => line.includes(`${u.slice(0, 7)} is the update-branch merge`)), run.said.join("\n"));
});

// ── criterion 2: every other live head still stands the rung down ────────────────────────────────

async function assertStandsDown(wt: GitRepo, a: string, live: string) {
  assert.deepEqual(await adoptUpdateBranchMerge(portFor(wt), a, live), { kind: "declined" });
  assert.equal(wt.git("rev-parse", "HEAD"), a, "a declined head never moves the worktree");
  const run = await driveRung(wt, a, { ok: true, headSha: live, author: "remudero-fleet[bot]" });
  assert.equal(run.outcome.outcome, "stood_down");
  assert.match(run.outcome.standDownReason ?? "", MOVED);
  assert.match(run.outcome.standDownReason ?? "", new RegExp(`head is now ${live} \\(author: remudero-fleet\\[bot\\]\\), not the ${a}`));
  assert.equal(run.spawns.length, 1, "no strike after round 1");
  assert.equal(run.issues.calls.length, 1, "the same branch-moved escalation as on origin/main");
  assert.equal(run.logs.filter((l) => l.step === "fix.gate_read_error").length, 0, "declined on structure, not on a failed read");
  assert.equal(wt.git("rev-parse", "HEAD"), a);
}

test("W1-T16679 criterion 2: a single-parent commit on top of the rung's push still stands the rung down", async (t) => {
  const { origin, wt, a } = updateBranchHeads(t);
  origin.git("reset", "--quiet", "--hard", a);
  const single = commitFile(origin, "other.txt", "someone else\n", "fix: another hand");
  await assertStandsDown(wt, a, single);
});

test("W1-T16679 criterion 2: a merge whose first parent is not the rung's last push still stands the rung down", async (t) => {
  const { origin, wt, a } = updateBranchHeads(t);
  origin.git("reset", "--quiet", "--hard", a);
  const other = commitFile(origin, "other.txt", "someone else\n", "fix: another hand");
  origin.git("merge", "--quiet", "--no-ff", "-m", `Merge branch 'main' into ${BRANCH}`, "main");
  const merge = origin.git("rev-parse", "HEAD");
  assert.equal(origin.git("rev-parse", "HEAD^1"), other);
  await assertStandsDown(wt, a, merge);
});

test("W1-T16679 criterion 2: a merge whose second parent is not on origin/main still stands the rung down", async (t) => {
  const { origin, wt, a } = updateBranchHeads(t);
  origin.git("checkout", "--quiet", "-b", "side", "main~1");
  commitFile(origin, "side.txt", "side\n", "feat: never merged to main");
  origin.git("checkout", "--quiet", BRANCH);
  origin.git("reset", "--quiet", "--hard", a);
  origin.git("merge", "--quiet", "--no-ff", "-m", `Merge branch 'main' into ${BRANCH}`, "side");
  await assertStandsDown(wt, a, origin.git("rev-parse", "HEAD"));
});

test("W1-T16679 criterion 2: an evil merge whose tree differs from the clean merge of its parents still stands the rung down", async (t) => {
  const { origin, wt, a } = updateBranchHeads(t);
  origin.git("reset", "--quiet", "--hard", a);
  origin.git("merge", "--quiet", "--no-ff", "--no-commit", "main");
  writeFileSync(join(origin.dir, "smuggled.txt"), "not from either parent\n");
  origin.git("add", "smuggled.txt");
  origin.git("commit", "--quiet", "-m", `Merge branch 'main' into ${BRANCH}`);
  assert.equal(origin.git("rev-parse", "HEAD^1"), a);
  await assertStandsDown(wt, a, origin.git("rev-parse", "HEAD"));
});

// ── criterion 3: unreadable heads behave exactly as on origin/main ────────────────────────────────

test("W1-T16679 criterion 3: an unreadable live head proceeds exactly as on origin/main, never consulting the merge check", async (t) => {
  const { wt, a } = updateBranchHeads(t);
  const run = await driveRung(wt, a, { ok: false });
  assert.equal(run.outcome.outcome, "fixed");
  assert.equal(run.spawns.length, 2);
  assert.equal(run.logs.filter((l) => l.step === "fix.live_head_indeterminate").length, 1);
  assert.equal(run.logs.filter((l) => l.step === "fix.gate_read_error" && l.extra?.read === "update_branch_merge").length, 0);
  assert.equal(wt.git("rev-parse", "HEAD"), a);
});

test("W1-T16679 criterion 3: a live head whose commit cannot be fetched stands down with the same reason and names the failed read", async (t) => {
  const { wt, a } = updateBranchHeads(t);
  const ghost = "1234567890abcdef1234567890abcdef12345678";
  const adoption = await adoptUpdateBranchMerge(portFor(wt), a, ghost);
  assert.equal(adoption.kind, "unread");
  const run = await driveRung(wt, a, { ok: true, headSha: ghost, author: "remudero-fleet[bot]" });
  assert.equal(run.outcome.outcome, "stood_down");
  assert.match(run.outcome.standDownReason ?? "", MOVED);
  assert.match(run.outcome.standDownReason ?? "", new RegExp(`head is now ${ghost} \\(author: remudero-fleet\\[bot\\]\\), not the ${a}`));
  const read = run.logs.filter((l) => l.step === "fix.gate_read_error" && l.extra?.read === "update_branch_merge");
  assert.equal(read.length, 1);
  assert.equal(read[0]!.extra?.site, "rung.strike");
});

test("W1-T16679 criterion 3: a merge whose parents, ancestry or tree cannot be read is never adopted", async (t) => {
  const { wt, a, u } = updateBranchHeads(t);
  const real = portFor(wt);
  for (const failing of ["rev-list", "merge-base", "rev-parse", "merge-tree"]) {
    const port = async (args: string[]) => {
      if (args[0] === failing) throw Object.assign(new Error(`${failing} unreadable`), { status: 128, code: 128 });
      return real(args);
    };
    const adoption = await adoptUpdateBranchMerge(port, a, u);
    assert.deepEqual(adoption, { kind: "unread", error: `${failing} unreadable` }, failing);
    assert.equal(wt.git("rev-parse", "HEAD"), a, `${failing}: the worktree is not moved`);
  }
});
