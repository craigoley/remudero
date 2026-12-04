/**
 * W1-T15553: a fix round that removes or changes an `assert.*` statement origin/main's copy of a test holds is refused
 * before it commits or pushes.
 *
 * OBSERVED 2026-12-01 on #21343: fleet round c59c37749 rewrote main's
 * `assert.equal(dispositions(f.ledgerPath).length, 1, "rotation retains the legacy acted row")` to `length, 2`.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import {
  ASSERTION_TEST_FILE,
  assertionDropRefusal,
  assertionStatements,
  droppedAssertions,
  readAssertionDropRefusal,
} from "#src/lib/fix-round-assertion-drop.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost, harnessCommitForShellLessWorker } from "#test/helpers/run-task-test.js";

const TASK = "W1-T15553";
const TEST_FILE = "test/sweep/rotation.test.ts";
const HELD = `assert.equal(dispositions(f.ledgerPath).length, 1, "rotation retains the legacy acted row");`;
const BEFORE = [
  `import assert from "node:assert/strict";`,
  `test("rotation", () => {`,
  `  const f = fixture();`,
  `  ${HELD}`,
  `  assert.ok(`,
  `    f.rotated,`,
  `    "the ledger rotated (once)",`,
  `  );`,
  `});`,
  ``,
].join("\n");
/** The real case: main's `length, 1` rewritten to `length, 2`. */
const REWRITTEN = BEFORE.replace("length, 1,", "length, 2,");
const DELETED = BEFORE.replace(`  ${HELD}\n`, "");
const ADDED = BEFORE.replace(`  ${HELD}\n`, `  ${HELD}\n  assert.equal(f.archives, 1);\n`);
const refusal = `fix-round-assertion-drop: the round removes or changes a main-held assertion at ${TEST_FILE}: "${HELD}"`;

/** A repo whose main holds BEFORE, and a run branch the round starts on. */
function seeded(t: TestContext, kind: string) {
  const repo = gitRepo({ scope: t, kind });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "test/sweep"), { recursive: true });
  put(TEST_FILE, BEFORE);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed the assertion");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  return { repo, put, base: repo.git("rev-parse", "HEAD") };
}

test("W1-T15553 criterion 1: a fix round that changes or removes a main-held assertion is refused, naming it", async (t) => {
  const { repo, put, base } = seeded(t, "assertion-drop");
  for (const [label, after] of [["rewritten to length 2", REWRITTEN], ["deleted", DELETED]] as const) {
    put(TEST_FILE, after);
    assert.equal(await readAssertionDropRefusal(repo.dir, base), refusal, `${label} in the worktree`);
    repo.git("commit", "-q", "-am", `fix: ${label}`);
    assert.equal(await readAssertionDropRefusal(repo.dir, base, "HEAD"), refusal, `${label} once committed`);
    repo.git("reset", "-q", "--hard", base);
  }
  // A continuation-line argument belongs to its statement: changing it changes the assertion.
  put(TEST_FILE, BEFORE.replace(`"the ledger rotated (once)"`, `"the ledger rotated (twice)"`));
  assert.match(String(await readAssertionDropRefusal(repo.dir, base)), /assert\.ok\( f\.rotated, "the ledger rotated \(once\)", \);/);
  rmSync(join(repo.dir, TEST_FILE));
  assert.match(String(await readAssertionDropRefusal(repo.dir, base)), /^fix-round-assertion-drop: .*rotation retains the legacy acted row/,
    "deleting the test file drops its assertions too");
});

test("W1-T15553 criterion 2: adding assertions, editing the PR's own tests or merging main's change lands as before", async (t) => {
  const { repo, put, base } = seeded(t, "assertion-kept");
  assert.equal(await readAssertionDropRefusal(repo.dir, "head-a"), undefined, "a symbolic base names no tree");
  put(TEST_FILE, ADDED);
  assert.equal(await readAssertionDropRefusal(repo.dir, base), undefined, "a new assertion beside main's lands");
  put(TEST_FILE, BEFORE.replace("const f = fixture();", "const f = fixture({ legacy: true });"));
  assert.equal(await readAssertionDropRefusal(repo.dir, base), undefined, "an edit beside the assertion lands");
  // POSITIVE CONTROL beside each negative: the same repo refuses the real rewrite.
  put(TEST_FILE, REWRITTEN);
  assert.equal(await readAssertionDropRefusal(repo.dir, base), refusal);
  // A test the PR itself added is not main-held: a later round may change its assertions.
  repo.git("checkout", "-q", "--", TEST_FILE);
  put("test/sweep/own.test.ts", `assert.equal(count(), 1);\n`);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "the PR adds its own test");
  const own = repo.git("rev-parse", "HEAD");
  put("test/sweep/own.test.ts", `assert.equal(count(), 2);\n`);
  assert.equal(await readAssertionDropRefusal(repo.dir, own), undefined, "a PR-added test may change");
  // An assertion the PR itself changed earlier is not main-held either.
  put(TEST_FILE, BEFORE.replace("(once)", "(at least once)"));
  repo.git("commit", "-q", "-am", "the PR rewords its own copy");
  const reworded = repo.git("rev-parse", "HEAD");
  put(TEST_FILE, BEFORE.replace("(once)", "(exactly once)"));
  assert.equal(await readAssertionDropRefusal(repo.dir, reworded), undefined, "an assertion main no longer matches may change");
  repo.git("checkout", "-q", "--", TEST_FILE);
  // Main itself changes the assertion and the round merges main: the change is main's, not the round's.
  repo.git("checkout", "-q", "main");
  put(TEST_FILE, REWRITTEN);
  repo.git("commit", "-q", "-am", "main changes the assertion");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-edit", "-X", "theirs", "main");
  assert.equal(await readAssertionDropRefusal(repo.dir, reworded, "HEAD"), undefined, "a merge of main's own change lands");
  // A source file is not a test file, whatever it calls.
  assert.equal(ASSERTION_TEST_FILE.test("src/guard.ts"), false);
  assert.equal(ASSERTION_TEST_FILE.test("scripts/x.test.mjs"), true);
  repo.git("update-ref", "-d", "refs/remotes/origin/main");
  put(TEST_FILE, "");
  assert.equal(await readAssertionDropRefusal(repo.dir, own), undefined, "a worktree without origin/main refuses nothing");
});

test("W1-T15553: assertion statements are read whole, and the pure pieces agree", () => {
  const text = [
    `assert(ok);`,
    `await assert.rejects(run(), /boom/);`,
    `  assert.deepEqual(`,
    `    rows,`,
    `    [")", "(" + 'x'], // a paren ( in a comment`,
    `  );`,
    `notassert.equal(1, 1);`,
    `myassert(1);`,
    `x.assert(1);`,
    `assert.match(s, "(");`,
  ].join("\n");
  assert.deepEqual([...assertionStatements(text)], [
    "assert(ok);",
    "assert.rejects(run(), /boom/);",
    `assert.deepEqual( rows, [")", "(" + 'x'], // a paren ( in a comment );`,
    `assert.match(s, "(");`,
  ]);
  // A statement whose parentheses never close is bounded, not read to the end of the file.
  const open = ["assert.match(x, /(/);", ...Array.from({ length: 60 }, (_, n) => `line${n};`)].join("\n");
  const [unbounded] = [...assertionStatements(open)];
  assert.equal(unbounded!.split(";").length - 1, 40, "forty lines, then the statement ends");
  assert.deepEqual(droppedAssertions([{ path: TEST_FILE, start: BEFORE, after: REWRITTEN }]), [], "no main version, nothing main-held");
  assert.deepEqual(droppedAssertions([{ path: TEST_FILE, main: BEFORE, after: REWRITTEN }]), [], "no start version, nothing to drop");
  assert.deepEqual(droppedAssertions([{ path: TEST_FILE, start: BEFORE, main: BEFORE }]).length, 2, "an absent tree drops both");
  assert.equal(assertionDropRefusal([]), undefined);
});

test("W1-T15553: an unreadable worktree pointer refuses nothing, and any other git failure is thrown", async (t) => {
  const { repo, put, base } = seeded(t, "assertion-git-failure");
  // POSITIVE CONTROL: the same repo reads a real rewrite before the failure cases.
  put(TEST_FILE, REWRITTEN);
  assert.equal(await readAssertionDropRefusal(repo.dir, base), refusal);
  await assert.rejects(readAssertionDropRefusal(repo.dir, "0".repeat(40)), /0{40}/, "an unknown base is not read as no drop");
  const pointerless = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15553-pointerless-`));
  t.after(() => rmSync(pointerless, { recursive: true, force: true }));
  mkdirSync(join(pointerless, "test/sweep"), { recursive: true });
  writeFileSync(join(pointerless, TEST_FILE), REWRITTEN);
  assert.equal(await readAssertionDropRefusal(pointerless, base), undefined, "a worktree with no .git entry is left to the push guards");
});

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
type Row = Record<string, unknown> & { step: string };

function review(headSha: string, met: boolean): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the rotation keeps the legacy row", proof: "unit test: rotation", met, reason: "rotation",
      proof_exec: "not_executable" }] };
}

/** One fix rung through the real runFixRung: the worker writes `after` (and commits it itself for `worker`). */
async function fixRung(t: TestContext, kind: "harness" | "worker", after: string, proofs: readonly string[] = []) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "assertion-drop-rung" });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "test/sweep"), { recursive: true });
  put(TEST_FILE, BEFORE);
  repo.git("add", "--", TEST_FILE);
  repo.git("commit", "-m", "seed the assertion");
  const base = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  const rows: Row[] = [];
  const prompts: string[] = [];
  const pushes: string[] = [];
  const harnessCommits: string[] = [];
  await runFixRung({
    taskId: TASK, runId: "assertion-drop-run", task: { id: TASK, title: "answer the finding", files: [TEST_FILE],
      acceptance: proofs.map((proof) => ({ claim: "the PR's own proof", proof })) },
    prUrl: "https://github.com/craigoley/remudero/pull/21343", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: kind === "harness" } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review(base, false),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        prompts.push(String(args.prompt));
        if (prompts.length === 1) {
          put(TEST_FILE, after);
          if (kind === "worker") {
            repo.git("add", "--", TEST_FILE);
            repo.git("commit", "-m", "fix(review): answer the finding");
          }
        }
        return {
          sessionId: "assertion-drop-session", provider: "claude", costUsd: 1, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(review): answer the finding",
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: MOUNT.model, effort: MOUNT.effort, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      fetchPrBody: async () => "REPORT",
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => review(repo.git("rev-parse", "HEAD"), true),
      push: (_cwd: string, _branch: string, sha?: string) => { pushes.push(String(sha)); },
      readRemoteBranchHead: async () => pushes.at(-1) ?? base,
      readHeadShaForProvenance: () => pushes.at(-1) ?? base,
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"),
      ledgerLines: () => rows,
      log: (step: string, extra?: Record<string, unknown>) =>
        rows.push({ step, task_id: TASK, run_id: "assertion-drop-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", TEST_FILE);
          if (!repo.git("diff", "--cached", "--name-only", "--", TEST_FILE)) return { committed: false, undeclared: [] };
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

test("W1-T15553 criterion 1: both commit ownership modes refuse the rewrite and tell the next strike to keep the assertion", async (t) => {
  for (const kind of ["harness", "worker"] as const) {
    const run = await fixRung(t, kind, REWRITTEN);
    assert.deepEqual(run.pushes, [], `${kind}: nothing is pushed`);
    assert.deepEqual(run.harnessCommits, [], `${kind}: the harness commits nothing`);
    const refusals = run.rows.filter((row) => row.step === "fix.commit_refused");
    assert.ok(refusals.length >= 1, `${kind}: ${JSON.stringify(run.rows.map((row) => row.step))}`);
    for (const row of refusals) assert.equal(row.reason, refusal, kind);
    assert.ok(run.prompts[1]?.includes(refusal), `${kind}: the next strike reads the refusal`);
    assert.match(run.prompts[1]!, /never remove or change an assertion origin\/main's copy of a test holds/);
  }
});

test("W1-T15553 criterion 2: a fix round that adds an assertion commits and pushes as before", async (t) => {
  const added = await fixRung(t, "harness", ADDED);
  assert.equal(added.harnessCommits.length, 1);
  assert.deepEqual(added.pushes, added.harnessCommits);
  assert.equal(added.rows.some((row) => row.step === "fix.commit_refused"), false);
});

/** #21343's own proofs, verbatim: none is held by the file its round rewrote. */
const PR_21343_PROOFS = [
  "unit test: W1-T15382 criterion 1: each blocker class's deadline is the p95 of its own cleared dwell",
  "unit test: W1-T15382 criterion 4: no SLO path carries a fixed time constant",
];

test("W1-T15553 criterion 3: the PR's own acceptance-proof test may be sharpened; every other main-held one may not", async (t) => {
  const { repo, put, base } = seeded(t, "assertion-own-proof");
  put(TEST_FILE, REWRITTEN);
  // The #21343 replay: the PR's proofs name other tests, so the rewrite of main's assertion is still refused.
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, PR_21343_PROOFS), refusal);
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, ["grep: rotation in src/sweep.ts"]), refusal,
    "a grep proof over another file exempts nothing");
  // The PR's own proof lives here, by title or by path: the reviewer judges it, and the round may sharpen it (W1-T15206).
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, ["unit test: rotation"]), undefined, "by title");
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, [`unit test: \`${TEST_FILE}\``]), undefined, "by path");
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, [`\`grep: rotation in ${TEST_FILE}\``]), undefined,
    "by a grep proof naming that test in the file it reads");
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, [`grep: legacy acted row in ${TEST_FILE}`]), refusal,
    "a grep pattern that names no test exempts nothing");
  assert.equal(await readAssertionDropRefusal(repo.dir, base, undefined, ["unit test: test/rotation.test.ts"]), undefined,
    "by a path the test has since moved from");
  // Exempting one file leaves another file's main-held assertion refused.
  const other = "test/sweep/other.test.ts";
  repo.git("checkout", "-q", "main");
  // Its text never holds the title "rotation": a title matches as a literal substring, as the proof executor reads it.
  const archive = (text: string) => text.replaceAll("rotat", "archiv");
  put(other, archive(BEFORE));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "main holds another test");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-edit", "main");
  const merged = repo.git("rev-parse", "HEAD");
  put(TEST_FILE, REWRITTEN);
  put(other, archive(REWRITTEN));
  assert.equal(await readAssertionDropRefusal(repo.dir, merged, undefined, ["unit test: rotation"]),
    archive(refusal.replace(TEST_FILE, other)));
});

test("W1-T15553 criterion 3: rewriting an assertion in the PR's file-proof test pushes; with #21343's proofs the same round is refused", async (t) => {
  const own = await fixRung(t, "harness", REWRITTEN, [`unit test: ${TEST_FILE}`]);
  assert.equal(own.harnessCommits.length, 1, JSON.stringify(own.rows.map((row) => row.step)));
  assert.deepEqual(own.pushes, own.harnessCommits);
  const replay = await fixRung(t, "harness", REWRITTEN, PR_21343_PROOFS);
  assert.deepEqual(replay.pushes, []);
  assert.ok(replay.rows.some((row) => row.step === "fix.commit_refused" && row.reason === refusal));
});

test("W1-T15553 criterion 3: a proof added to an existing test file exempts only its own test, never a main-held neighbour", async (t) => {
  const { repo, put, base } = seeded(t, "assertion-proof-neighbour");
  const proofTest = [`test("W1-T9 criterion 1: the proof", () => {`, `  assert.equal(proven(), 1);`, `});`, ``].join("\n");
  repo.git("checkout", "-q", "main");
  put(TEST_FILE, BEFORE + proofTest);
  repo.git("commit", "-q", "-am", "main holds the neighbour and the proof test");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-edit", "main");
  const merged = repo.git("rev-parse", "HEAD");
  const proofs = ["unit test: W1-T9 criterion 1:"];
  // The #21444 review's case: the neighbour's main-held assertion is rewritten in the file that holds the proof.
  put(TEST_FILE, REWRITTEN + proofTest);
  assert.equal(await readAssertionDropRefusal(repo.dir, merged, undefined, proofs), refusal);
  // The proof's own test may be sharpened.
  put(TEST_FILE, BEFORE + proofTest.replace("proven(), 1", "proven(), 2"));
  assert.equal(await readAssertionDropRefusal(repo.dir, merged, undefined, proofs), undefined);
  // Without the proof, the same sharpening is a main-held change and is refused (positive control).
  assert.match(String(await readAssertionDropRefusal(repo.dir, merged)), /proven\(\), 1/);
});
