/**
 * A fix round whose red is the write-only ledger step may repair the ledger itself, but only by tightening it.
 *
 * MEASURED 2026-12-03: PR #21613's red asked for two STALE debt entries to go and one record-only row for a step the
 * PR adds. The ledger is an instrument a scope amendment always refuses, so the round escalated to the operator
 * (remudero-ops #2710) for an edit the ratchet itself prescribes. These rows hold the self-serve path: the ledger is
 * offered to that round, the fix prompt states the rule, and the push carries only an edit that tightens.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  RATCHET_SOURCE_RE,
  SELF_SERVE_BASELINES,
  WRITE_ONLY_LEDGER_BASELINE,
  WRITE_ONLY_LEDGER_GATE,
  judgeSelfServeRound as judgeRound,
  judgeWriteOnlyBaselineEdit,
  selfServeBaselinePromptLine,
  selfServeBaselinesForFailures,
  type StepPresence,
} from "#src/lib/baseline-self-serve.js";
import type { Config } from "#src/lib/config.js";
import { ratchetEmittedSteps } from "#src/lib/merged-ratchet-worker.js";
import { renderFixPrompt } from "#src/lib/prompt-render.js";
import type { CiFailure } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
// @ts-ignore the executable .mjs module has no declaration file.
import { BASELINE_PATH, GATE } from "#scripts/write-only-ledger-step-ratchet.mjs";
import { prBranchRepo } from "#test/helpers/pr-branch-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

/** The judge as the fix rung calls it: with the scan that runs on a worker thread. */
const judgeSelfServeRound = (git: Parameters<typeof judgeRound>[0], input: Omit<Parameters<typeof judgeRound>[1], "scan">) =>
  judgeRound(git, { ...input, scan: ratchetEmittedSteps });

const ledger = (writeOnly: string[], recordOnly: Record<string, string>, comment = "debt only shrinks") =>
  `${JSON.stringify({ _comment: comment, writeOnly, recordOnly }, null, 2)}\n`;
const before = ledger(["a.gone", "b.kept"], { "c.main_row": "nothing reads it" });
const fresh: StepPresence = { atHead: true, atBase: false };
const presence = (entries: Record<string, StepPresence>) => new Map(Object.entries(entries));

test("the table names the ratchet's own ledger and gate", () => {
  assert.equal(WRITE_ONLY_LEDGER_BASELINE, BASELINE_PATH);
  assert.equal(WRITE_ONLY_LEDGER_GATE, GATE);
  assert.deepEqual(SELF_SERVE_BASELINES.map((row) => row.path), [BASELINE_PATH]);
});

test("removing debt and rows, and recording a step this PR adds, is admitted", () => {
  const after = ledger(["b.kept"], { "d.new_step": "an audit row nothing reads" });
  assert.deepEqual(judgeWriteOnlyBaselineEdit({ before, after, presence: presence({ "d.new_step": fresh }), staleDebt: new Set(["a.gone"]) }), {
    kind: "admitted", removedDebt: ["a.gone"], removedRecordOnly: ["c.main_row"], recordedSteps: ["d.new_step"],
  });
  assert.deepEqual(judgeWriteOnlyBaselineEdit({ before, after: before, presence: new Map() }), { kind: "unchanged" });
});

test("every loosening is refused with its reason", () => {
  const refused = (after: string, entries: Record<string, StepPresence> = {}) => {
    const verdict = judgeWriteOnlyBaselineEdit({ before, after, presence: presence(entries) });
    assert.equal(verdict.kind, "refused");
    return verdict.kind === "refused" ? verdict.reasons.join("\n") : "";
  };
  assert.match(refused(ledger(["a.gone", "b.kept", "e.debt"], { "c.main_row": "nothing reads it" })), /adds e\.debt to "writeOnly"/);
  assert.match(refused(ledger(["a.gone", "b.kept"], { "c.main_row": "reworded" }), { "c.main_row": { atHead: true, atBase: true } }),
    /c\.main_row is already in src\/ on main/);
  assert.match(refused(ledger(["b.kept"], { "a.gone": "relabelled", "c.main_row": "nothing reads it" }), { "a.gone": fresh }),
    /moves debt entry a\.gone/);
  assert.match(refused(ledger(["a.gone", "b.kept"], { "c.main_row": "nothing reads it", "d.new_step": " " }), { "d.new_step": fresh }),
    /empty reason/);
  assert.match(refused(ledger(["a.gone", "b.kept"], { "c.main_row": "nothing reads it", "d.new_step": "why" })),
    /could not read whether d\.new_step is new/);
  assert.match(refused(ledger(["a.gone", "b.kept"], { "c.main_row": "nothing reads it", "d.new_step": "why" }),
    { "d.new_step": { atHead: false, atBase: false } }), /does not appear in src\/ at this head/);
  assert.match(refused(ledger(["a.gone"], { "c.main_row": "nothing reads it" }, "rewritten")), /changes "_comment"/);
  assert.match(refused("{"), /is not valid JSON/);
  assert.match(refused(JSON.stringify({ writeOnly: "x", recordOnly: {} })), /"writeOnly" is not a list/);
  assert.match(refused(JSON.stringify({ writeOnly: [], recordOnly: [] })), /"recordOnly" is not an object/);
  assert.match(refused("[]"), /is not a JSON object/);
});

test("the ledger is offered only to a red that can be its gate", () => {
  const offered = [{ path: BASELINE_PATH, job: GATE }];
  assert.deepEqual(selfServeBaselinesForFailures([{ name: "comment-load-ratchet", logTail: `${GATE}: BLOCKED — 1 stale` }]), offered);
  assert.deepEqual(selfServeBaselinesForFailures([{ name: "comment-load-ratchet", logTail: "" }]), offered);
  assert.deepEqual(selfServeBaselinesForFailures([{ name: "comment-load-ratchet", logTail: "comment-load-ratchet: BLOCKED src/a.ts" }]), []);
  assert.deepEqual(selfServeBaselinesForFailures([{ name: "depcruise", logTail: GATE }]), []);
  assert.equal(selfServeBaselinePromptLine(["scripts/comment-load-baseline.json"]), undefined);
  assert.match(selfServeBaselinePromptLine([BASELINE_PATH]) ?? "", /only to tighten it/);
});

test("the fix prompt states the rule beside the offered ledger, and a plan-only task is told nothing", () => {
  const evidence = { ciFailures: [{ name: "comment-load-ratchet", logTail: `${GATE}: BLOCKED` }] } as never;
  const prompt = (files: string[]) => renderFixPrompt({ task: { id: "W1-T1", title: "t", files }, round: 1, branch: "run-W1-T1-1",
    evidence, reachableRemedyFiles: [{ path: BASELINE_PATH, job: GATE }] });
  assert.match(prompt(["src/lib/a.ts"]), /SELF-SERVE BASELINE: you MAY edit scripts\/write-only-ledger-step-baseline\.json/);
  assert.doesNotMatch(prompt(["plan/tasks.d/W1-T1-t.yaml"]), /SELF-SERVE BASELINE/);
});

/** Main emits the baseline steps. The PR gives `a.gone` a reader and adds `d.new_step`. */
const twoCommitPr = (t: TestContext) => prBranchRepo(t, { kind: "self-serve-ledger", branch: "run-W1-T1-1",
  main: { [BASELINE_PATH]: before, "src/lib/main.ts": 'log("a.gone", {});\nlog("b.kept", {});\nlog("c.main_row", {});\n' },
  pr: {
    "src/lib/new.ts": 'log("d.new_step", {});\n',
    "src/lib/reader.ts": 'export const reads = row => row.step === "a.gone";\n',
  },
});

const gitIn = (dir: string) => async (args: string[], input?: string) =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", input, maxBuffer: 1 << 26, stdio: ["pipe", "pipe", "pipe"] });

test("the judge scans the same src/ modules the ratchet scans, and nothing else", () => {
  assert.equal(RATCHET_SOURCE_RE.test("src/lib/review.ts"), true);
  assert.equal(RATCHET_SOURCE_RE.test("src/cli/x.mjs"), true);
  assert.equal(RATCHET_SOURCE_RE.test("test/a.test.ts"), false, "a test file emits no ledger step the gate counts");
  assert.equal(RATCHET_SOURCE_RE.test("src/lib/rows.json"), false);
});

test("the round judge reads the edit, and which steps are new, from git", async (t) => {
  const { repo, head, write } = twoCommitPr(t);
  const git = gitIn(repo.dir);
  assert.deepEqual(await judgeSelfServeRound(git, { priorHead: head, nextHead: head, declaredFiles: [] }), { kind: "untouched" });
  write(BASELINE_PATH, ledger(["b.kept"], { "c.main_row": "nothing reads it", "d.new_step": "an audit row" }));
  repo.git("commit", "-qam", "tighten");
  const admitted = repo.git("rev-parse", "HEAD");
  assert.deepEqual(await judgeSelfServeRound(git, { priorHead: head, nextHead: admitted, declaredFiles: [] }), {
    kind: "admitted", path: BASELINE_PATH, removedDebt: ["a.gone"], removedRecordOnly: [], recordedSteps: ["d.new_step"],
  });
  assert.deepEqual(await judgeSelfServeRound(git, { priorHead: head, nextHead: admitted, declaredFiles: [BASELINE_PATH] }),
    { kind: "untouched" }, "a ledger the task declares is the task's own scope");
  write(BASELINE_PATH, ledger(["a.gone", "b.kept"], { "c.main_row": "reworded" }));
  repo.git("commit", "-qam", "loosen");
  const loosened = repo.git("rev-parse", "HEAD");
  const refused = await judgeSelfServeRound(git, { priorHead: head, nextHead: loosened, declaredFiles: [] });
  assert.equal(refused.kind, "refused");
  if (refused.kind === "refused") {
    assert.deepEqual(refused.refusal.offeredBaselines, [BASELINE_PATH]);
    assert.deepEqual(refused.refusal.censuses, ["self-serve-baseline"]);
    assert.match(refused.refusal.text, /c\.main_row is already in src\/ on main/);
  }
  const unreadable = await judgeSelfServeRound(git, { priorHead: head, nextHead: loosened, declaredFiles: [], baseRef: "refs/heads/missing" });
  assert.equal(unreadable.kind, "refused");
  assert.match(unreadable.kind === "refused" ? unreadable.reasons[0]! : "", /could not read the edit/);
  assert.deepEqual(await judgeSelfServeRound(async () => { throw new Error("no git"); }, { priorHead: head, nextHead: loosened, declaredFiles: [] }),
    { kind: "untouched" }, "an unreadable diff fails open; CI's ratchet still judges the head");
});

test("a step whose name the PR builds from a template is read as the gate reads it", async (t) => {
  const { repo, head, write } = twoCommitPr(t);
  write("src/lib/finding.ts", 'const PREFIX = "cfg";\nlog(`${PREFIX}.new_finding`, {});\n');
  write(BASELINE_PATH, ledger(["a.gone", "b.kept"], { "c.main_row": "nothing reads it", "cfg.new_finding": "an audit row" }));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "templated step");
  assert.deepEqual(await judgeSelfServeRound(gitIn(repo.dir), { priorHead: head, nextHead: repo.git("rev-parse", "HEAD"), declaredFiles: [] }), {
    kind: "admitted", path: BASELINE_PATH, removedDebt: [], removedRecordOnly: [], recordedSteps: ["cfg.new_finding"],
  });
});

test("a round that merges main brings main's own ledger rows without being refused them", async (t) => {
  const { repo, head, write } = twoCommitPr(t);
  repo.git("checkout", "-q", "-b", "main-moves", "refs/remotes/origin/main");
  write("src/lib/later.ts", 'log("e.main_later", {});\n');
  write(BASELINE_PATH, ledger(["a.gone", "b.kept", "f.main_debt"], { "c.main_row": "reworded on main", "e.main_later": "main's row" }, "main's note"));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main moves");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  repo.git("checkout", "-q", "run-W1-T1-1");
  repo.git("merge", "-q", "--no-edit", "main-moves");
  const merged = repo.git("rev-parse", "HEAD");
  assert.deepEqual(await judgeSelfServeRound(gitIn(repo.dir), { priorHead: head, nextHead: merged, declaredFiles: [] }), { kind: "untouched" },
    "a merge that only brings main's ledger is main's change, not this round's");
  write(BASELINE_PATH, ledger(["b.kept", "f.main_debt"], { "c.main_row": "reworded on main", "e.main_later": "main's row", "d.new_step": "an audit row" }, "main's note"));
  repo.git("commit", "-qam", "tighten on top of main");
  assert.deepEqual(await judgeSelfServeRound(gitIn(repo.dir), { priorHead: head, nextHead: repo.git("rev-parse", "HEAD"), declaredFiles: [] }), {
    kind: "admitted", path: BASELINE_PATH, removedDebt: ["a.gone"], removedRecordOnly: [], recordedSteps: ["d.new_step"],
  });
});

function worker(text: string): WorkerResult {
  return {
    sessionId: "fix-session", costUsd: 1, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false, provider: "claude",
  };
}

async function fixRound(t: TestContext, edits: string[], later?: { red: CiFailure; source: string },
  failures: CiFailure[] = [{ name: "comment-load-ratchet", logTail: `${GATE}: BLOCKED — 1 unrecorded, 1 stale` }]) {
  const { repo, head, write } = twoCommitPr(t);
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const prompts: string[] = [];
  const pushed: string[] = [];
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const initialReview = {
    state: "failure" as const, headSha: head, criteria: [], testTheater: false, summary: "required checks red",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "sweep-reconstructed-ci-log",
  };
  const outcome = await runFixRung({
    taskId: "W1-T1", runId: "self-serve-ledger", task: { id: "W1-T1", title: "repair the ledger step", files: ["src/lib/new.ts"] },
    prUrl: "https://github.com/acme/remudero/pull/1", branch: "run-W1-T1-1", worktreePath: repo.dir,
    mount, settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir } as Config,
    budgetUsd: 5, strikeCap: 2, initialSessionId: "initial", initialReview, ciFailures: failures,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    deps: {
      spawn: async (args) => {
        prompts.push(String(args.prompt));
        const edit = edits[prompts.length - 1];
        if (edit !== undefined) write(BASELINE_PATH, edit);
        else write("src/lib/new.ts", later?.source ?? assert.fail("no edit for this round"));
        repo.git("commit", "-qam", `round ${prompts.length}`);
        return worker("FIX_OUTCOME: FIXED");
      },
      waitForCiGreen: async () => ({ state: later !== undefined && pushed.length === 1 ? "red" as const : "green" as const,
        sha: pushed.at(-1) ?? assert.fail("CI expects the pushed head") }),
      ...(later === undefined ? {} : {
        fetchCiFailures: async () => (pushed.length === 1 ? [later.red] : []),
        fetchPrDiffFiles: async () => (pushed.length === 0 ? ["src/lib/new.ts"] : ["src/lib/new.ts", BASELINE_PATH]),
      }),
      runReview: async () => ({ ...initialReview, state: "success", headSha: pushed.at(-1) ?? assert.fail("review expects the pushed head") }),
      fetchPrBody: async () => "## Summary\n\nRepair the ledger step.",
      readHeadShaForProvenance: () => pushed.at(-1) ?? assert.fail("provenance expects the pushed head"),
      push: (_worktree, _branch, sha) => { pushed.push(sha ?? assert.fail("a fix push names its head")); },
      issues: { create: () => assert.fail("a self-served ledger edit asks the operator nothing"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, ...extra }); }, say: () => {}, account: (result) => result,
    },
  });
  return { outcome, prompts, pushed, rows };
}

test("a round that only tightens the ledger pushes it and records what it self-served", async (t) => {
  const tightened = ledger(["b.kept"], { "c.main_row": "nothing reads it", "d.new_step": "an audit row nothing reads" });
  const { outcome, prompts, pushed, rows } = await fixRound(t, [tightened]);
  assert.equal(outcome.outcome, "fixed");
  assert.equal(pushed.length, 1);
  assert.match(prompts[0]!, /SELF-SERVE BASELINE/);
  const served = rows.find((row) => row.step === "fix.baseline_self_served");
  assert.deepEqual([served?.path, served?.removed_debt, served?.recorded_steps], [BASELINE_PATH, ["a.gone"], ["d.new_step"]]);
});

test("a later round with another red keeps the ledger it self-served in scope", async (t) => {
  const tightened = ledger(["b.kept"], { "c.main_row": "nothing reads it", "d.new_step": "an audit row nothing reads" });
  const { outcome, prompts, pushed, rows } = await fixRound(t, [tightened],
    { red: { name: "unit-tests", logTail: "1 failing" }, source: 'log("d.new_step", { fixed: true });\n' });
  assert.equal(prompts.length, 2, "the second red got its own round");
  assert.deepEqual(rows.filter((row) => row.step === "fix.stood_down").map((row) => row.site), [],
    "the self-served ledger is not read as the round leaving scope");
  assert.equal(pushed.length, 2);
  assert.equal(outcome.outcome, "fixed");
});

test("a loosening never leaves the worktree, and the next strike is told why with the ledger still offered", async (t) => {
  const loosened = ledger(["a.gone", "b.kept", "d.new_step"], { "c.main_row": "nothing reads it" });
  const repaired = ledger(["a.gone", "b.kept"], { "c.main_row": "nothing reads it", "d.new_step": "an audit row nothing reads" });
  const { outcome, prompts, pushed, rows } = await fixRound(t, [loosened, repaired]);
  const refused = rows.find((row) => row.step === "fix.push_refused");
  assert.deepEqual(refused?.censuses, ["self-serve-baseline"]);
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /adds d\.new_step to "writeOnly"/);
  assert.match(prompts[1]!, /SELF-SERVE BASELINE/);
  assert.equal(pushed.length, 1, "only the repaired round is pushed");
  assert.equal(outcome.outcome, "fixed");
});

// W1-T19169: the ratchet passes with a stale recordOnly row and only reports it; a suite refuses the row, so the red is a
// test shard's. The excerpt is the one core pull request 24380's coverage-shard (16/24) printed on 2026-12-26.
const SHARD = "coverage-shard (16/24)";
const STALE_ROW_LOG = `not ok 1 - every recordOnly row is still unread\n  error: ${BASELINE_PATH} lists c.main_row, which src/ now reads`;

test("W1-T19169 criterion 1: a coverage shard whose log names the ledger offers it", () => {
  assert.deepEqual(selfServeBaselinesForFailures([{ name: SHARD, logTail: STALE_ROW_LOG }]), [{ path: BASELINE_PATH, job: GATE }]);
});

test("W1-T19169 criterion 2: a round red only on a coverage shard removes the stale record-only row and pushes", async (t) => {
  const { outcome, prompts, pushed, rows } = await fixRound(t, [ledger(["a.gone", "b.kept"], {})], undefined, [{ name: SHARD, logTail: STALE_ROW_LOG }]);
  assert.match(prompts[0]!, /SELF-SERVE BASELINE/);
  assert.deepEqual(rows.filter((row) => row.step === "fix.stood_down").map((row) => row.site), []);
  assert.equal(pushed.length, 1);
  assert.equal(outcome.outcome, "fixed");
  assert.deepEqual(rows.find((row) => row.step === "fix.baseline_self_served")?.removed_record_only, ["c.main_row"]);
});

test("W1-T19169 criterion 3: a coverage shard that does not name the ledger offers nothing", () => {
  for (const logTail of [undefined, "", `not ok 1 - ${GATE} reads its own scan`, "not ok 1 - test/a.test.ts"]) {
    assert.deepEqual(selfServeBaselinesForFailures([{ name: SHARD, logTail }]), [], String(logTail));
  }
  assert.deepEqual(selfServeBaselinesForFailures([{ name: "coverage-ratchet", logTail: STALE_ROW_LOG }]), [], "only a shard runs the suites");
});

test("W1-T19169 criterion 4: a loosening is still refused when a coverage shard offered the ledger", async (t) => {
  const loosened = ledger(["a.gone", "b.kept", "d.new_step"], { "c.main_row": "nothing reads it" });
  const { prompts, pushed, rows } = await fixRound(t, [loosened, ledger(["a.gone", "b.kept"], {})], undefined, [{ name: SHARD, logTail: STALE_ROW_LOG }]);
  assert.deepEqual(rows.find((row) => row.step === "fix.push_refused")?.censuses, ["self-serve-baseline"]);
  assert.match(prompts[1]!, /adds d\.new_step to "writeOnly"/);
  assert.equal(pushed.length, 1, "only the repaired round is pushed");
});
