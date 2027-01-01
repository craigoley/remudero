/**
 * W1-T16295: a fix round whose candidate stops matching a grep proof that matched at the round's start is refused
 * before it commits or pushes.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { PROOF_ANCHOR_LOST, PROOF_TEST_LOST, readProofAnchorRefusal, readProofTestLossRefusal } from "#src/lib/fix-round-proof-anchor.js";
import type { Mount } from "#src/lib/mounts.js";
import { parseWhitelistedProof } from "#src/lib/review.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost, harnessCommitForShellLessWorker } from "#test/helpers/run-task-test.js";

const TASK = "W1-T9";
const PROOF = "grep: W1-T9 criterion 1 in test/a.test.ts";
const WRAPPED_PROOF = "`" + PROOF + "`";
const TEST_FILE = "test/a.test.ts";
const HELPER = "test/helpers/a-suite.ts";
const PROOF_BLOCK = [`test("W1-T9 criterion 1: the proof", () => {`, `  assert.equal(proven(), 1);`, `});`, ``].join("\n");
const NEIGHBOUR = [`test("a neighbour", () => {`, `  assert.equal(other(), 1);`, `});`, ``].join("\n");
const BEFORE = `import assert from "node:assert/strict";\n${PROOF_BLOCK}${NEIGHBOUR}`;
const MOVED_OUT = `import assert from "node:assert/strict";\n${NEIGHBOUR}`;
const lost = `${PROOF_ANCHOR_LOST} the round stops matching the acceptance proof "${PROOF}" at ${TEST_FILE}, which matched at the round's start`;

function seeded(t: TestContext, kind: string) {
  const repo = gitRepo({ scope: t, kind });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(TEST_FILE, BEFORE);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed the proof test");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  return { repo, put, base: repo.git("rev-parse", "HEAD") };
}

test("W1-T16295 criterion 1: a round that moves the proof's test out of its file is refused, naming the proof and the path", async (t) => {
  const { repo, put, base } = seeded(t, "anchor-lost");
  put(TEST_FILE, MOVED_OUT);
  put(HELPER, PROOF_BLOCK);
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF]), lost, "in the worktree");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "fix: move the proof test");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, "HEAD", [PROOF]), lost, "once committed");
  assert.ok(lost.startsWith("fix-round-proof-anchor-lost:"));
});

test("W1-T16295 criterion 2: an edit that keeps the matched line, a proof that never matched, and a non-grep proof commit as before", async (t) => {
  const { repo, put, base } = seeded(t, "anchor-kept");
  // POSITIVE CONTROL: the same repo refuses the real move.
  put(TEST_FILE, MOVED_OUT);
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF]), lost);
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, ["unit test: W1-T9 criterion 1"]), undefined, "a unit test proof");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, ["prose proof"]), undefined, "prose");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, ["grep: W1-T9 criterion 7 in test/a.test.ts"]), undefined,
    "a grep proof that did not match at the round's start");
  assert.equal(await readProofAnchorRefusal(repo.dir, "head-a", undefined, [PROOF]), undefined, "a symbolic base names no tree");
  put(TEST_FILE, BEFORE.replace("proven(), 1", "proven(), 2"));
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF]), undefined, "an edit keeping the line");
  repo.git("commit", "-q", "-am", "fix: sharpen");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, "HEAD", [PROOF]), undefined, "committed");
});

test("W1-T16295 criterion 3: a round that amends the proof to a pattern and path that match at its candidate is not refused", async (t) => {
  const { repo, put, base } = seeded(t, "anchor-amended");
  put(TEST_FILE, MOVED_OUT);
  put(HELPER, PROOF_BLOCK);
  const amend = (newProof: string) => ["REPORT", "PROOF_AMENDMENT:", "1. claim: the proof holds", `   old_proof: ${PROOF}`,
    `   new_proof: ${newProof}`].join("\n");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF], amend(`grep: W1-T9 criterion 1 in ${HELPER}`)), undefined);
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF], amend(`grep: W1-T9 criterion 1 in test/missing.test.ts`)), lost,
    "an amendment that does not match at the candidate answers nothing");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF], amend(`unit test: W1-T9 criterion 1`)), lost,
    "a non-grep amendment answers nothing");
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF], "REPORT with no amendment"), lost);
});

test("W1-T16295 criterion 2: a worktree whose .git entry is gone answers no refusal, leaving it to the scope and push guards", async (t) => {
  const { repo, put, base } = seeded(t, "anchor-unreadable");
  put(TEST_FILE, MOVED_OUT);
  // POSITIVE CONTROL: the intact worktree refuses the same move.
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [PROOF]), lost);
  const bare = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}proof-anchor-no-git-`));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  assert.equal(await readProofAnchorRefusal(bare, base, undefined, [PROOF]), undefined);
});

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
type Row = Record<string, unknown> & { step: string };

function review(headSha: string, met: boolean, proof = PROOF): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the proof holds", proof, met, reason: "proof", proof_exec: "not_executable" }] };
}

/** One fix rung through the real runFixRung: the worker writes `files` and the harness commits them. */
async function fixRung(t: TestContext, files: Readonly<Record<string, string>>, proof = PROOF, before = BEFORE) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "anchor-rung" });
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(TEST_FILE, before);
  repo.git("add", "-A");
  repo.git("commit", "-m", "seed the proof test");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const rows: Row[] = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  await runFixRung({
    taskId: TASK, runId: "anchor-run", task: { id: TASK, title: "answer the finding", files: [TEST_FILE, HELPER],
      acceptance: [{ claim: "the proof holds", proof }] },
    prUrl: "https://github.com/craigoley/remudero/pull/21343", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review(base, false, proof),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        prompts.push(String(args.prompt));
        if (prompts.length === 1) for (const [path, text] of Object.entries(files)) put(path, text);
        return {
          sessionId: "anchor-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): answer the finding",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true, proof),
      push: (_cwd: string, _branch: string, sha?: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => rows,
      log: (step: string, extra?: Record<string, unknown>) =>
        rows.push({ step, task_id: TASK, run_id: "anchor-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "-A");
          if (!repo.git("diff", "--cached", "--name-only")) return { committed: false, undeclared: [] };
          repo.git("commit", "-m", "fix(review): answer the finding");
          const sha = repo.git("rev-parse", "HEAD");
          harnessCommits.push(sha);
          return { committed: true, sha, undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  }, fixCommandHost());
  return { rows, prompts, pushes, harnessCommits };
}

test("W1-T16295 criterion 1: the commit and push hook refuses the move, pushes nothing and tells the next strike to keep the line", async (t) => {
  const run = await fixRung(t, { [TEST_FILE]: MOVED_OUT, [HELPER]: PROOF_BLOCK });
  assert.deepEqual(run.pushes, [], "nothing is pushed");
  assert.deepEqual(run.harnessCommits, [], "the harness commits nothing");
  const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
  assert.ok(refusals.length >= 1, JSON.stringify(run.rows.map((row) => row.step)));
  for (const row of refusals) assert.equal(row.reason, lost);
  assert.match(run.prompts[1] ?? "", /keep the line each acceptance grep proof matches/);
});

test("W1-T16295 criterion 2: a round that edits the proof's file and keeps its line commits and pushes as before", async (t) => {
  const run = await fixRung(t, { [TEST_FILE]: BEFORE.replace("proven(), 1", "proven(), 2") });
  assert.equal(run.harnessCommits.length, 1, JSON.stringify(run.rows.map((row) => row.step)));
  assert.deepEqual(run.pushes, run.harnessCommits);
  assert.equal(run.rows.some((row) => row.step === "fix.commit_refused"), false);
});

test("a fix round that moves a backtick-wrapped grep proof's line out of its file is refused", async (t) => {
  const run = await fixRung(t, { [TEST_FILE]: MOVED_OUT, [HELPER]: PROOF_BLOCK }, WRAPPED_PROOF);
  assert.deepEqual(run.harnessCommits, []);
  assert.deepEqual(run.pushes, []);
  assert.ok(run.rows.some((row) => row.step === "fix.commit_refused" && row.reason === lost.replace(PROOF, WRAPPED_PROOF)));
});

test("the proof anchor reads a backtick-wrapped grep proof through the executor's own parse", async (t) => {
  const { repo, put, base } = seeded(t, "anchor-wrapped");
  const parsed = parseWhitelistedProof(WRAPPED_PROOF);
  assert.equal(parsed?.kind, "grep");
  assert.deepEqual(parsed?.args.slice(-2), ["W1-T9 criterion 1", TEST_FILE]);
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [WRAPPED_PROOF]), undefined);
  put(TEST_FILE, MOVED_OUT);
  assert.equal(await readProofAnchorRefusal(repo.dir, base, undefined, [WRAPPED_PROOF]), lost.replace(PROOF, WRAPPED_PROOF));
});

test("W1-T16295 criterion 4: with the proof still matching, the hook answers the assertion-drop refusal it always did", async (t) => {
  // The round keeps the proof's line and rewrites a main-held neighbour assertion: today's refusal, unchanged.
  const run = await fixRung(t, { [TEST_FILE]: BEFORE.replace("other(), 1", "other(), 2") });
  assert.deepEqual(run.pushes, []);
  const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
  assert.ok(refusals.length >= 1, JSON.stringify(run.rows.map((row) => row.step)));
  for (const row of refusals) assert.match(String(row.reason), /^fix-round-assertion-drop: .*other\(\), 1/);
  // And a round that both loses the anchor and drops the assertion still meets the earlier gate first.
  const both = await fixRung(t, { [TEST_FILE]: MOVED_OUT.replace("other(), 1", "other(), 2"), [HELPER]: PROOF_BLOCK });
  for (const row of both.rows.filter((entry) => entry.step === "fix.commit_refused")) {
    assert.match(String(row.reason), /^fix-round-assertion-drop: /);
  }
});

/** W1-T20656: core #26125. CI refused how the proof's test read main, and the round answered by deleting that test. The test asserted
 *  through a helper, so the guard that quotes each removed assertion counted none. */
const HELPED_BLOCK = [`test("W1-T9 criterion 1: the proof", () => {`, `  checkProven();`, `});`, ``].join("\n");
const HELPED = `import assert from "node:assert/strict";\n${HELPED_BLOCK}${NEIGHBOUR}`;
const UNIT_PROOF = "unit test: W1-T9 criterion 1: the proof";
const removed = `${PROOF_TEST_LOST} the round removes the test the acceptance proof "${UNIT_PROOF}" names, which a file under test/ held at the round's start`;

test("W1-T20656 criterion 1: a round that deletes the test a unit test proof names is refused before it commits or pushes", async (t) => {
  const run = await fixRung(t, { [TEST_FILE]: MOVED_OUT }, UNIT_PROOF, HELPED);
  assert.deepEqual(run.pushes, [], "nothing is pushed");
  assert.deepEqual(run.harnessCommits, [], "the harness commits nothing");
  const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
  assert.ok(refusals.length >= 1, JSON.stringify(run.rows.map((row) => row.step)));
  for (const row of refusals) assert.equal(row.reason, removed);
  assert.match(run.prompts[1] ?? "", /keep the test each acceptance unit test proof names/);
});

test("W1-T20656 criterion 1: the committed head is refused as the worktree is, unless the report amends the proof to a test it holds", async (t) => {
  const { repo, put, base } = seeded(t, "unit-proof-lost");
  put(TEST_FILE, MOVED_OUT);
  assert.equal(await readProofTestLossRefusal(repo.dir, base, undefined, [UNIT_PROOF]), removed, "in the worktree");
  repo.git("commit", "-q", "-am", "fix: drop the proof test");
  assert.equal(await readProofTestLossRefusal(repo.dir, base, "HEAD", [UNIT_PROOF]), removed, "once committed");
  const amend = (newProof: string) => ["REPORT", "PROOF_AMENDMENT:", "1. claim: the proof holds", `   old_proof: ${UNIT_PROOF}`,
    `   new_proof: ${newProof}`].join("\n");
  const answered = await readProofTestLossRefusal(repo.dir, base, "HEAD", [UNIT_PROOF], amend("unit test: a neighbour"));
  assert.equal(answered, undefined, "amended to a test the head holds");
  assert.equal(await readProofTestLossRefusal(repo.dir, base, "HEAD", [UNIT_PROOF], amend(`grep: a neighbour in ${TEST_FILE}`)), undefined,
    "amended to a grep proof the head matches");
  assert.equal(await readProofTestLossRefusal(repo.dir, base, "HEAD", [UNIT_PROOF], amend("unit test: nothing holds this")), removed);
});

test("W1-T20656 criterion 2: invariant:a-moved-proof-test-is-kept — a moved test, an edited test and a title never held commit as before", async (t) => {
  const { repo, put, base } = seeded(t, "unit-proof-kept");
  put(TEST_FILE, MOVED_OUT);
  put(HELPER, PROOF_BLOCK);
  assert.equal(await readProofTestLossRefusal(repo.dir, base, undefined, [UNIT_PROOF]), undefined, "moved to an untracked file under test/");
  put(TEST_FILE, BEFORE.replace("proven(), 1", "proven(), 2"));
  assert.equal(await readProofTestLossRefusal(repo.dir, base, undefined, [UNIT_PROOF]), undefined, "edited in place");
  put(TEST_FILE, MOVED_OUT);
  put(HELPER, NEIGHBOUR);
  for (const proof of ["unit test: W1-T9 criterion 7: never written", `unit test: ${TEST_FILE}`, "prose proof"]) {
    assert.equal(await readProofTestLossRefusal(repo.dir, base, undefined, [proof]), undefined, proof);
  }
  const run = await fixRung(t, { [TEST_FILE]: MOVED_OUT, [HELPER]: HELPED_BLOCK }, UNIT_PROOF, HELPED);
  assert.deepEqual(run.pushes, run.harnessCommits);
  assert.equal(run.harnessCommits.length, 1, JSON.stringify(run.rows.map((row) => row.step)));
});

test("W1-T20656: a worktree whose .git entry is gone, and a base that names no commit, answer no refusal", async (t) => {
  const { repo, put, base } = seeded(t, "unit-proof-unreadable");
  put(TEST_FILE, MOVED_OUT);
  // POSITIVE CONTROL: the intact worktree refuses the same deletion.
  assert.equal(await readProofTestLossRefusal(repo.dir, base, undefined, [UNIT_PROOF]), removed);
  assert.equal(await readProofTestLossRefusal(repo.dir, "head-a", undefined, [UNIT_PROOF]), undefined, "a symbolic base names no tree");
  const bare = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}proof-test-no-git-`));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  assert.equal(await readProofTestLossRefusal(bare, base, undefined, [UNIT_PROOF]), undefined);
});
