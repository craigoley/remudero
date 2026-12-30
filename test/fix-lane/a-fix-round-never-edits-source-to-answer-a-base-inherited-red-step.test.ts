/**
 * W1-T15064: a fix round dispatches no source edit for a red step the base already carries, and never changes an
 * existing test's expected value unless the review finding it answers names that test.
 */
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import { EXPECTATION_REWRITE, readExpectationRewriteRefusal, skipBaseInheritedRound } from "#src/lib/ci-remedy-execution.js";
import type { Config } from "#src/lib/config.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { allowGhRefusals } from "#test/setup/tmp-hygiene.js";
import { fixCommandHost, harnessCommitForShellLessWorker } from "#test/helpers/run-task-test.js";

allowGhRefusals("the production job-log reader shells out to gh; one test drives it on purpose and asserts the recorded read failure");

// `scripts/**` sits outside tsconfig's `include`, so the real census is loaded through a computed specifier.
const { formatReport } = await import(pathToFileURL(join(REPO_ROOT, "scripts/expiring-fixture-census.mjs")).href);

const TASK = "W1-T15064";
const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };
type Row = Record<string, unknown> & { step: string };

/** The census's own report, from its own formatter, so a change to its wording reaches this test. */
function report(...inherited: boolean[]): string {
  return formatReport({
    population: 10, exempt: [],
    reported: inherited.map((own, i) => ({
      file: `test/ledger/fixture-${i}.test.ts`, line: 4, field: "ts", stamp: "2026-01-01", threshold: "30d",
      expiresAt: Date.UTC(2026, 1, 1), daysLeft: 2, inherited: own, verification: { verdict: "confirmed", pass: 0, tests: 1, shiftDays: 3 },
    })),
  });
}

/** A job log as actions/runner writes it: the echoed script in colour, the report, its annotation and the exit line. */
function jobLog(body: string, command = "node scripts/expiring-fixture-census.mjs 2>&1 | tee census.log"): string {
  const lines = ["##[group]Run set -o pipefail", "\u001b[36;1mset -o pipefail\u001b[0m", `\u001b[36;1m${command}\u001b[0m`, "##[endgroup]",
    ...body.split("\n"), `##[error]${body.replace(/\n/g, "%0A")}`, "##[error]Process completed with exit code 1."];
  return lines.map((line) => `2026-12-08T21:40:00.0000000Z ${line}`).join("\n");
}

const CHECK = "comment-load-ratchet";
const logRows = () => {
  const rows: Row[] = [];
  return { rows, log: (step: string, extra?: Record<string, unknown>) => rows.push({ step, ...extra }) };
};
const skip = (logTail: string, full = logTail, name = CHECK) => {
  const { rows, log } = logRows();
  return skipBaseInheritedRound([{ name, logTail, jobId: "7" }], async () => full, false, log, {}).then((steps) => ({ steps, rows }));
};

function review(headSha: string, met: boolean, proof: string): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return { headSha, reviewerOutcome: met ? "pass" : "failure", state: met ? "success" : "failure",
    summary: met ? "fixed" : "blocked", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false,
    criteria: [{ claim: "the total stays right", proof, met, reason: "counter", proof_exec: "not_executable" }] };
}

const TEST_FILE = "test/sweep/counter.test.ts";
const BEFORE = [
  `import assert from "node:assert/strict";`,
  `import { test } from "node:test";`,
  `test("the counter counts once", () => {`,
  `  const want: number = 1;`,
  `  assert.equal(count(), want, "once");`,
  `});`,
  ``,
].join("\n");
const REWRITTEN = BEFORE.replace("want: number = 1", "want: number = 2");

/** One fix rung through the real runFixRung, on a repo whose PR (not main) added TEST_FILE. */
async function fixRung(t: TestContext, over: { after?: string; proof?: string; ciLog?: string; ledger?: Row[]; jobLog?: () => Promise<string> }) {
  const branch = `run-${TASK}-1`;
  const repo = gitRepo({ scope: t, branch, kind: "expectation-rung" });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  repo.git("commit", "--allow-empty", "-m", "main");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(join(repo.dir, "test/sweep"), { recursive: true });
  put(TEST_FILE, BEFORE);
  repo.git("add", "--", TEST_FILE);
  repo.git("commit", "-m", "the PR adds its test");
  const base = repo.git("rev-parse", "HEAD");
  const rows: Row[] = [...(over.ledger ?? []).map((row) => ({ ...row, head_sha: base }))];
  const prompts: string[] = [];
  const pushes: string[] = [];
  let jobReads = 0;
  const failure = over.ciLog === undefined ? undefined : [{ name: CHECK, logTail: over.ciLog, jobId: "7" }];
  const proof = over.proof ?? "unit test: something else entirely";
  const outcome = await runFixRung({
    taskId: TASK, runId: "expectation-run", task: { id: TASK, title: "answer the finding", files: [TEST_FILE], acceptance: [] },
    prUrl: "https://github.com/craigoley/remudero/pull/21035", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review(base, false, proof), ...(failure ? { ciFailures: failure } : {}),
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    deps: {
      spawn: async (args) => {
        prompts.push(String(args.prompt));
        if (over.after !== undefined) put(TEST_FILE, over.after);
        return {
          sessionId: "expectation-session", provider: "claude", costUsd: 1, numTurns: 1,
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
        rows.push({ step, task_id: TASK, run_id: "expectation-run", ts: new Date().toISOString(), ...extra }),
      say: () => {}, account: (result: WorkerResult) => result,
      harnessCommitForShellLessWorker: (input) => harnessCommitForShellLessWorker(input, {
        commit: () => {
          repo.git("add", "--", TEST_FILE);
          if (!repo.git("diff", "--cached", "--name-only", "--", TEST_FILE)) return { committed: false, undeclared: [] };
          repo.git("commit", "-m", "fix(review): answer the finding");
          return { committed: true, sha: repo.git("rev-parse", "HEAD"), undeclared: [] };
        },
        ahead: () => 1,
      }),
    },
  }, over.jobLog === undefined ? fixCommandHost()
    : { ...fixCommandHost(), readCiJobLog: async () => { jobReads++; return over.jobLog!(); } });
  return { rows, prompts, pushes, outcome, jobReads: () => jobReads, base };
}

test("W1-T15064 criterion 1: an all-inherited red step dispatches no source edit", async (t) => {
  const full = jobLog(report(true, true));
  const run = await fixRung(t, { ciLog: report(true, true), jobLog: async () => full });
  assert.deepEqual(run.prompts, [], "no worker is spawned");
  assert.deepEqual(run.pushes, []);
  const skipped = run.rows.find((row) => row.step === "fix.round_skipped");
  assert.equal(skipped?.reason, "base_inherited", JSON.stringify(run.rows.map((row) => row.step)));
  assert.deepEqual(skipped?.steps, [CHECK]);
  const held = run.rows.find((row) => row.step === "fix.stood_down" && row.reason === "base_inherited");
  assert.equal(held?.read_head_sha, run.base, "the sweep holds this head until its inputs change");
  assert.equal(run.outcome.outcome, "stood_down");
  assert.equal(run.outcome.strikes, 0);

  // The same jobs at the same head are not read a second time.
  const again = await fixRung(t, { ciLog: report(true, true), jobLog: async () => full,
    ledger: [{ step: "fix.round_skipped", task_id: TASK, jobs: "7" }] });
  assert.equal(again.jobReads(), 0);
  assert.deepEqual(again.prompts, []);
});

test("W1-T15064 criterion 1: a step this diff owns still dispatches", async (t) => {
  const run = await fixRung(t, { ciLog: report(true, false), jobLog: async () => jobLog(report(true, false)) });
  assert.equal(run.prompts.length, 1);
  assert.equal(run.rows.some((row) => row.step === "fix.round_skipped"), false);
});

test("W1-T15064 criterion 1: any doubt about a red step's log dispatches", async () => {
  const inherited = report(true, true);
  assert.deepEqual((await skip(inherited, jobLog(inherited))).steps, [CHECK]);
  const doubts: Array<[string, string, string]> = [
    ["a crossing this diff planted", inherited, jobLog(report(true, false))],
    ["a report shorter than its own count", inherited, jobLog(inherited.split("\n").filter((l) => !l.includes("fixture-1")).join("\n"))],
    ["a failed test beside it", inherited, `${jobLog(inherited)}\nnot ok 1 - something`],
    ["another step's exit", inherited, jobLog(inherited, "npm run --silent console-parity")],
    ["another gate's annotation", inherited, `${jobLog(inherited)}\n##[error]source-size: BLOCKED`],
    ["a population drop", inherited, `${jobLog(inherited)}\n  - test/a.test.ts: measured 1 stamp(s), recorded 2 (1 missing)`],
    ["a log with no census report", "boom", "boom"],
  ];
  for (const [label, region, full] of doubts) assert.equal((await skip(region, full)).steps, undefined, label);
  const mixed = logRows();
  assert.equal(await skipBaseInheritedRound([{ name: CHECK, logTail: inherited }, { name: "test", logTail: "not ok 1" }],
    async () => inherited, false, mixed.log, {}), undefined, "one owned step dispatches the round");
  assert.equal(await skipBaseInheritedRound([], async () => "", false, mixed.log, {}), undefined, "no red step is not all-inherited");
  assert.deepEqual(mixed.rows, []);
});

test("W1-T15064 criterion 1: with no injected reader the rung reads GitHub's job log, and a failed read is recorded", async (t) => {
  // The test preload refuses `gh`, so the production reader runs and fails; the cut region then dispatches.
  const run = await fixRung(t, { ciLog: "expiring-fixture-census: BLOCKED -- cut" });
  const unread = run.rows.find((row) => row.step === "fix.gate_read_error" && row.read === "base_inherited_job_log");
  assert.equal(unread?.check, CHECK, JSON.stringify(run.rows.map((row) => row.step)));
  assert.equal(run.prompts.length, 1);
});

test("W1-T15064 criterion 1: an unreadable job log records why, and the log region decides", async () => {
  const { rows, log } = logRows();
  const steps = await skipBaseInheritedRound([{ name: CHECK, logTail: "expiring-fixture-census: BLOCKED -- cut", jobId: "7" }],
    async () => { throw new Error("HTTP 502"); }, false, log, { site: "rung.strike" });
  assert.equal(steps, undefined);
  assert.equal(rows[0]?.step, "fix.gate_read_error");
  assert.match(String(rows[0]?.error), /HTTP 502/);
});

test("W1-T15064 criterion 2: a round that changes an unnamed test's expected value is refused before commit and push", async (t) => {
  const run = await fixRung(t, { after: REWRITTEN });
  assert.deepEqual(run.pushes, []);
  const refused = run.rows.find((row) => row.step === "fix.commit_refused");
  assert.ok(String(refused?.reason).startsWith(`${EXPECTATION_REWRITE} `), JSON.stringify(run.rows.map((row) => row.step)));
  assert.match(String(refused?.reason), /test\/sweep\/counter\.test\.ts: "assert\.equal\(count\(\), want/);
});

test("W1-T15064 criterion 2: the same rewrite pushes when the review finding names the test", async (t) => {
  const run = await fixRung(t, { after: REWRITTEN, proof: "unit test: the counter counts once" });
  assert.equal(run.pushes.length, 1, JSON.stringify(run.rows.filter((row) => row.step === "fix.commit_refused")));
});

/** A repo whose branch holds `files`, read by the guard from that commit. */
function seeded(t: TestContext, files: Record<string, string>) {
  const repo = gitRepo({ scope: t, branch: "main", kind: "expectation-read" });
  const put = (path: string, text: string) => writeFileSync(join(repo.dir, path), text);
  mkdirSync(join(repo.dir, "test"), { recursive: true });
  for (const [path, text] of Object.entries(files)) put(path, text);
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "-b", "run");
  const unread: string[] = [];
  const read = (base: string, head?: "HEAD", answered: unknown = []) => readExpectationRewriteRefusal(
    (args) => hostWorktreeGitAsync(repo.dir, args), repo.dir, base, head, answered, (error) => unread.push(error));
  return { repo, put, read, unread, base: repo.git("rev-parse", "HEAD") };
}

const SHAPES = [
  `import assert, { equal, strictEqual } from "node:assert/strict";`,
  `const LIMIT = 3;`,
  `const CASES = [["a", 1], ["b", 2]] as const;`,
  `test("shapes", (t) => {`,
  `  assert.deepEqual(rows(), [LIMIT]);`,
  `  assert.ok(ready() === 2);`,
  `  equal(total(), 5);`,
  `  t.assert.match(name(), /fix/);`,
  `  expect(size()).toBe(7);`,
  `  assert.throws(boom, "a message");`,
  `  for (const [input, want] of CASES) assert.equal(parse(input), want);`,
  `  CASES.forEach(([input, other]) => assert.strictEqual(read(input), other));`,
  `});`,
  ``,
].join("\n");

test("W1-T15064 criterion 2: expected values are compared through consts, tables, imports and matchers", async (t) => {
  const { put, read, base } = seeded(t, { "test/shapes.test.ts": SHAPES });
  const changes: Array<[string, string, string]> = [
    ["a derived constant", "LIMIT = 3", "LIMIT = 4"],
    ["a table row", `["b", 2]`, `["b", 3]`],
    ["a comparison inside ok", "ready() === 2", "ready() === 3"],
    ["a re-spelled assertion method", "equal(total(), 5)", "strictEqual(total(), 6)"],
    ["a named import", "equal(total(), 5)", "equal(total(), 6)"],
    ["a context assert", "/fix/", "/.*/"],
    ["an expect matcher", "toBe(7)", "toBe(8)"],
  ];
  for (const [label, from, to] of changes) {
    put("test/shapes.test.ts", SHAPES.replace(from, to));
    assert.match(String(await read(base)), /^fix-round-expectation-rewrite: /, label);
  }
  const kept: Array<[string, string, string]> = [
    ["a removed assertion", "  assert.ok(ready() === 2);\n", ""],
    ["a test retitled with its expectations intact", `test("shapes"`, `test("shapes, retitled"`],
    ["an added table row", `["b", 2]]`, `["b", 2], ["c", 3]]`],
    ["a re-spelled actual", "equal(total(), 5)", "equal(sum(), 5)"],
    ["a reworded message", `"a message"`, `"another message"`],
    ["an added test", `test("shapes"`, `test("new", () => { const LIMIT = 9; assert.equal(x, LIMIT); });\ntest("shapes"`],
  ];
  for (const [label, from, to] of kept) {
    put("test/shapes.test.ts", SHAPES.replace(from, to));
    assert.equal(await read(base), undefined, label);
  }
  put("test/shapes.test.ts", SHAPES.replace("toBe(7)", "toBe(8)"));
  assert.equal(await read(base, undefined, [{ path: "test/shapes.test.ts" }]), undefined, "named by path");
  assert.equal(await read(base, undefined, [{ reason: "shapes.test.ts expects 7" }]), undefined, "named by file name");
  assert.match(String(await read(base, undefined, [{ path: "test/other-shapes.test.ts" }])), /toBe\(7\)/, "another file's name");
});

test("W1-T15064 criterion 2: a renamed test is compared, and main's own change is not the round's", async (t) => {
  const FILE = "test/a.test.ts";
  const text = `import assert from "node:assert/strict";\nassert.equal(one(), 1);\nassert.equal(two(), 2);\n`;
  const { repo, put, read, base } = seeded(t, { [FILE]: text });
  repo.git("mv", FILE, "test/b.test.ts");
  assert.equal(await read(base), undefined, "a pure rename keeps every expectation");
  put("test/b.test.ts", text.replace("one(), 1", "one(), 9"));
  assert.match(String(await read(base)), /^fix-round-expectation-rewrite: .*one\(\), 1/);
  repo.git("reset", "-q", "--hard", base);
  rmSync(join(repo.dir, FILE));
  assert.equal(await read(base), undefined, "a deleted test changes no expected value; the main-held guard owns deletion");
  repo.git("reset", "-q", "--hard", base);

  // Two tests hold one statement: rewriting the named one leaves the other, and rewriting the other is still refused.
  const twin = (a: number, b: number) =>
    `test("the first twin of the pair", () => { assert.equal(n(), ${a}); });\ntest("the second twin of the pair", () => { assert.equal(n(), ${b}); });\n`;
  put("test/twin.test.ts", twin(1, 1));
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "twins");
  const twins = repo.git("rev-parse", "HEAD");
  const named = ["unit test: the first twin of the pair"];
  put("test/twin.test.ts", twin(2, 1));
  assert.equal(await read(twins, undefined, named), undefined);
  put("test/twin.test.ts", twin(1, 2));
  assert.match(String(await read(twins, undefined, named)), /test\/twin\.test\.ts/);
  repo.git("reset", "-q", "--hard", base);

  put("other.txt", "ours");
  repo.git("add", "-A");
  repo.git("commit", "-q", "-m", "the PR");
  const ours = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-q", "main");
  put(FILE, text.replace("one(), 1", "one(), 10"));
  repo.git("commit", "-q", "-am", "main changes its expectation");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-commit", "--no-ff", "main");
  assert.equal(await read(ours), undefined, "an uncommitted merge of main's change");
  repo.git("commit", "-q", "--no-edit");
  assert.equal(await read(ours, "HEAD"), undefined, "a committed merge of main's change");
  put(FILE, text);
  repo.git("commit", "-q", "-am", "the round undoes main's expectation");
  assert.match(String(await read(ours, "HEAD")), /one\(\), 10/);
});

test("W1-T15064: an expectation diff that cannot be read records why and lets the round continue", async (t) => {
  const { put, read, unread, base } = seeded(t, { "test/a.test.ts": `assert.equal(one(), 1);\n` });
  assert.equal(await read("0".repeat(40)), undefined);
  assert.match(unread[0]!, /0{40}/);
  put("test/a.test.ts", "assert.equal(one(), 2;\n");
  assert.equal(await read(base), undefined);
  assert.match(unread[1]!, /^test\/a\.test\.ts: /);
});

test("W1-T15067: a merged main version that does not parse excuses no rewritten expectation", async (t) => {
  const FILE = "test/a.test.ts";
  const text = `assert.equal(one(), 1);\n`;
  const { repo, put, read, unread, base } = seeded(t, { [FILE]: text });
  repo.git("checkout", "-q", "main");
  put(FILE, `${text}/*`);
  repo.git("commit", "-q", "-am", "main breaks the test file");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run");
  repo.git("merge", "-q", "--no-ff", "--no-edit", "main");
  put(FILE, text.replace("one(), 1", "one(), 2"));
  repo.git("commit", "-q", "-am", "the round rewrites the expectation");
  assert.match(String(await read(base, "HEAD")), /one\(\), 1/);
  assert.equal(unread.length, 1);
  assert.match(unread[0]!, /^test\/a\.test\.ts: /);
});
