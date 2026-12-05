import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { gitPushRunBranchAsync } from "#src/lib/git-push.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { renderFixPrompt, type FixEvidence } from "#src/lib/prompt-render.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T16035";
const branch = `run-${taskId}-1796405286467`;
const prUrl = "https://github.com/acme/remudero/pull/7";
const source = "src/cli/commands/fix.ts";
const sibling = "test/fix-lane/a-fix-sibling.test.ts";
const typedTest = "test/fix-lane/fix-types.test.ts";
const passingTitle = "preserves the stored ship date";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;

function fixture(t: TestContext, redAtStart = false, hookFailsAfterStart = false) {
  const repo = gitRepo({ scope: t, branch });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const write = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const writeSource = (stamp: string, revision: number) =>
    write(source, `export const stamp: string = ${JSON.stringify(stamp)};\nexport const revision = ${revision};\n`);
  write(".gitignore", "node_modules\nstate/\n");
  write("package.json", JSON.stringify({ type: "module", imports: { "#src/*": "./src/*" } }));
  write("tsconfig.json", JSON.stringify({ compilerOptions: { target: "ES2022", module: "nodenext", strict: true, skipLibCheck: true, types: ["node"] },
    include: ["src/**/*.ts", "test/**/*.ts"] }));
  writeSource("stored", 0);
  write(typedTest, `export const reviewed: string = "good";\n`);
  write(sibling, `import { strictEqual } from "node:assert";
import { before, describe, test } from "node:test";
import { revision, stamp } from "#src/cli/commands/fix.js";
describe("adoption scan", () => {
  before(() => { if (${hookFailsAfterStart} && revision > 0) throw new Error("the scan hook lost its ship dates"); });
  test(${JSON.stringify(passingTitle)}, () => strictEqual(stamp, "stored"));
  test("unrelated assertion", () => strictEqual(${redAtStart}, false));
});\n`);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "test(fix): seed the sibling suite");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", branch, "HEAD:refs/heads/main");
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  return { repo, start, remoteHead, write, writeSource };
}

async function runRound(t: TestContext, edits: Array<(repo: ReturnType<typeof fixture>) => void>,
  options: { redAtStart?: boolean; hookFailsAfterStart?: boolean; budgetMs?: number; workerOwned?: boolean; outcome?: string;
    staged?: string[] } = {}) {
  const fx = fixture(t, options.redAtStart, options.hookFailsAfterStart);
  const rows: Array<Record<string, unknown> & { step: string }> = [];
  const pushes: string[] = [];
  const prompts: string[] = [];
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  const host = { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => {
    rows.push({ step: "fix.census_check", outcome: "passed" });
    return {};
  } };
  const result = await runFixRung({
    taskId, runId: "fix-preflight-fixture", task: { id: taskId, title: "repair the original check", files: [source, typedTest] },
    prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount, settingsFile: join(fx.repo.dir, "settings.json"),
    config: { root: fx.repo.dir, ...(options.workerOwned ? {} : { workerProviders: { harnessCommitsFix: true } }) } as Config,
    budgetUsd: 10, strikeCap: edits.length, guardRoundHead: true, initialReview: review, fixPreflightBudgetMs: options.budgetMs,
    partialRepairTypecheck: { testSlot: { dir: join(fx.repo.dir, "state", "slots"), slots: 1, waitBoundMs: 1000,
      load: () => ({ cores: 4, load1: 0 }), memoryHeadroom: () => undefined } },
    ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
    deps: {
      spawn: async ({ prompt }) => {
        const edit = edits[prompts.length];
        assert.ok(edit, "unexpected worker turn");
        prompts.push(String(prompt));
        edit(fx);
        if (options.workerOwned) {
          // A worker-owned round holds git: it commits, and it pushes exactly when its prompt tells it to.
          fx.repo.git("add", "--", ...(options.staged ?? ["src", "test"]));
          fx.repo.git("commit", "-qm", "fix(ci): repair the original check");
          if (String(prompt).includes("`git push origin HEAD`")) fx.repo.git("push", "-q", "origin", "HEAD");
        }
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
          text: `REPORT:\nFIX_OUTCOME: ${options.outcome ?? "FIXED"}\nCOMMIT_MESSAGE: fix(ci): repair the original check`, blocks: [], stderr: "",
          permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
        } satisfies WorkerResult;
      },
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readRemoteBranchHead: async () => fx.remoteHead(),
      readHeadShaForProvenance: () => fx.remoteHead(),
      push: async (dir, ref, sha, lease) => {
        assert.equal(sha, fx.repo.git("rev-parse", "HEAD"));
        if (options.workerOwned) {
          // The production leaf under pushFixRound: it pushes the worktree's HEAD after checking it is the round's commit.
          assert.equal(lease, undefined);
          await withLiveWritesAllowed(() => gitPushRunBranchAsync(dir, { expectedHeadSha: sha, exec: (_file, args) => {
            assert.deepEqual(args.slice(0, 2), ["-C", dir]);
            fx.repo.git(...args.slice(2));
          } }));
        } else {
          assert.equal(lease, fx.start);
          fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
        }
        pushes.push(sha!);
        rows.push({ step: "fixture.push" });
      },
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: taskId, ...fields }), say: () => {}, account: worker => worker,
    },
  }, host);
  assert.equal(fx.repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  const preflightRows = rows.filter(row => row.step === "fix.done").map(row => row.commit_preflight as Record<string, unknown> | undefined);
  return { ...fx, rows, pushes, prompts, result, preflightRows };
}

test("W1-T16035 criterion 1: a worker commit with a test-file type error is refused before the push", async t => {
  const run = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.match(String(refusal.detail), /test\/fix-lane\/fix-types\.test\.ts.*TS2322/);
  assert.equal(refusal.candidate_head_sha, run.repo.git("rev-parse", "HEAD"));
  assert.equal(run.result.strikes, 1);
  assert.ok(run.rows.findIndex(row => row.step === "fix.census_check") < run.rows.indexOf(refusal));
});

test("W1-T16035 criterion 2: a green sibling test regresses and the next strike sees the refusal", async t => {
  const run = await runRound(t, [fx => fx.writeSource("lost", 1), fx => fx.writeSource("lost", 2)], { redAtStart: true });
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  assert.equal(run.result.strikes, 2);
  const refusals = run.rows.filter(row => row.step === "fix.commit_refused");
  assert.deepEqual(refusals.map(row => [row.reason, row.detail]), Array.from({ length: 2 }, () =>
    ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`]));
  assert.ok(run.prompts[1]?.includes(`${sibling} :: adoption scan > ${passingTitle}`));
});

test("W1-T16035 criterion 2: green sibling tests cancelled by a throwing hook are a regression, not an unmeasured suite", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { hookFailsAfterStart: true });
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  assert.equal(run.remoteHead(), run.start);
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "affected-suite-red", JSON.stringify(run.preflightRows));
  assert.match(String(refusal.detail), new RegExp(`^${sibling.replace(/[.]/g, "[.]")} :: adoption scan`));
});

test("W1-T16035 criterion 2: a source change that stops a green sibling suite loading is a whole-file regression", async t => {
  const run = await runRound(t, [fx => fx.write(source,
    `export const stamp: string = "stored";\nexport const revision = 1;\nif (revision > 0) throw new Error("the scan module no longer loads");\n`)]);
  assert.deepEqual(run.pushes, [], JSON.stringify(run.preflightRows));
  const refusal = run.rows.find(row => row.step === "fix.commit_refused");
  assert.deepEqual([refusal?.reason, refusal?.detail], ["affected-suite-red", `${sibling} :: (whole file)`], JSON.stringify(run.preflightRows));
});

test("W1-T16035 criterion 3: a green round pushes with both green and already-red sibling suites", async t => {
  for (const redAtStart of [false, true]) {
    const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { redAtStart });
    assert.deepEqual(run.pushes, [run.remoteHead()]);
    assert.notEqual(run.remoteHead(), run.start);
    assert.equal(run.repo.git("rev-parse", `${run.remoteHead()}^`), run.start);
    assert.deepEqual(run.rows.filter(row => row.step === "fix.commit_refused"), []);
    const [preflight] = run.preflightRows;
    assert.deepEqual([preflight?.outcome, preflight?.suites], ["passed", 1], JSON.stringify(preflight));
  }
});

test("an exhausted affected-suite budget is logged before the original push proceeds", async t => {
  const run = await runRound(t, [fx => fx.writeSource("stored", 1)], { budgetMs: 0 });
  assert.deepEqual(run.pushes, [run.remoteHead()]);
  const [preflight] = run.preflightRows;
  assert.deepEqual([preflight?.outcome, preflight?.reason], ["skipped", "affected-suite budget exhausted (0ms)"]);
});

test("W1-T16035 criterion 4: a worker-owned round is told not to push and only the gated harness push publishes", async t => {
  const red = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")], { workerOwned: true });
  assert.equal(red.prompts.length, 1);
  assert.doesNotMatch(red.prompts[0]!, /git push origin HEAD/);
  assert.match(red.prompts[0]!, new RegExp(`COMMIT your edits on ${branch} and do NOT push`));
  // Review c4: the same footer serves the pre-PR census rung, whose push runs the pre-push hook, not this lane's gates.
  assert.match(red.prompts[0]!, /The harness\s+pushes your commit after its own pre-push checks\./);
  assert.doesNotMatch(red.prompts[0]!, /runs the suites that import/);
  const workerCommit = red.repo.git("rev-parse", "HEAD");
  assert.equal(red.repo.git("rev-parse", `${workerCommit}^`), red.start);
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.equal(refusal.candidate_head_sha, workerCommit);
  const green = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true });
  assert.doesNotMatch(green.prompts[0]!, /git push origin HEAD/);
  assert.deepEqual(green.pushes, [green.repo.git("rev-parse", "HEAD")]);
  assert.equal(green.remoteHead(), green.pushes[0]);
  assert.equal(green.repo.git("rev-parse", `${green.remoteHead()}^`), green.start);
  assert.deepEqual(green.rows.filter(row => row.step === "fix.commit_refused"), []);
  const conflict = renderFixPrompt({ task: { id: taskId, title: "repair the original check", files: [source] }, round: 1, branch,
    evidence: { mergeConflict: { files: [{ path: source, oursDeleted: 1, theirsDeleted: 1 }], oursLog: "o", theirsLog: "t" } } as FixEvidence });
  assert.match(conflict, /MODE: merge-conflict/);
  assert.doesNotMatch(conflict, /git push origin HEAD|then push\b/);
  assert.match(conflict, /resolve the conflicting file\(s\) below, then commit the\s+merge WITHOUT pushing/);
});

// Review c3: the worker-owned footer forbids the worker's push, so an exit that publishes only saved edits would strand
// the commit the worker made. On origin/main the worker pushed that commit itself, before any harness gate.
const needsDesign = "NEEDS_DESIGN the reviewer asks for a decision only the operator can make";
const workflow = ".github/workflows/ci.yml";

test("W1-T16035 criterion 4: a worker-owned NEEDS_DESIGN commit is published only through the gated harness push", async t => {
  const green = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true, outcome: needsDesign });
  assert.equal(green.result.outcome, "needs_design");
  assert.deepEqual(green.pushes, [green.repo.git("rev-parse", "HEAD")], JSON.stringify(green.preflightRows));
  assert.equal(green.remoteHead(), green.pushes[0]);
  assert.equal(green.repo.git("rev-parse", `${green.remoteHead()}^`), green.start);
  assert.deepEqual([green.preflightRows.at(-1)?.outcome, green.preflightRows.at(-1)?.suites], ["passed", 1]);
  assert.equal(green.rows.find(row => row.step === "fix.needs_design")?.kept_head_sha, green.pushes[0]);
  const red = await runRound(t, [fx => fx.write(typedTest, "export const reviewed: string = 42;\n")], { workerOwned: true, outcome: needsDesign });
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  const refusal = red.rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.reason, "typecheck-red");
  assert.equal(refusal.candidate_head_sha, red.repo.git("rev-parse", "HEAD"));
  const held = await runRound(t, [fx => {
    fx.writeSource("stored", 1);
    fx.write(workflow, "name: ci\n");
  }], { workerOwned: true, outcome: needsDesign, staged: ["src", ".github"] });
  assert.deepEqual(held.pushes, []);
  const kept = held.rows.find(row => row.step === "fix.needs_design");
  assert.deepEqual([kept?.kept_diff_outcome, kept?.kept_diff_reason], ["refused", `protected paths cannot be kept: ${workflow}`]);
});

test("W1-T16035 criterion 4: a worker-owned NEEDS_SCOPE commit is published only through the gated harness push", async t => {
  const green = await runRound(t, [fx => fx.writeSource("stored", 1)], { workerOwned: true, outcome: `NEEDS_SCOPE ${workflow}` });
  assert.equal(green.result.outcome, "stood_down");
  assert.deepEqual(green.pushes, [green.repo.git("rev-parse", "HEAD")], JSON.stringify(green.preflightRows));
  assert.equal(green.remoteHead(), green.pushes[0]);
  assert.equal(green.repo.git("rev-parse", `${green.remoteHead()}^`), green.start);
  assert.deepEqual([green.preflightRows.at(-1)?.outcome, green.preflightRows.at(-1)?.suites], ["passed", 1]);
  assert.equal(green.rows.find(row => row.step === "fix.scope_amendment")?.head_sha, green.pushes[0]);
  const red = await runRound(t, [fx => fx.writeSource("lost", 1)], { workerOwned: true, outcome: `NEEDS_SCOPE ${workflow}` });
  assert.deepEqual(red.pushes, []);
  assert.equal(red.remoteHead(), red.start);
  assert.deepEqual([red.rows.find(row => row.step === "fix.commit_refused")?.reason], ["affected-suite-red"]);
  // The scope route never publishes the paths it is asking scope for, whoever committed them.
  const held = await runRound(t, [fx => {
    fx.writeSource("stored", 1);
    fx.write(workflow, "name: ci\n");
  }], { workerOwned: true, outcome: `NEEDS_SCOPE ${workflow}`, staged: ["src", ".github"] });
  assert.deepEqual(held.pushes, []);
  assert.equal(held.remoteHead(), held.start);
  assert.equal(held.rows.find(row => row.step === "fix.scope_amendment")?.head_sha, held.start);
});
