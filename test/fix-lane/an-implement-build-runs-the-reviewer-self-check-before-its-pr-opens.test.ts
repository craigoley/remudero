/**
 * W1-T15527 — an implement build runs the posted review's own check on its local change before the PR opens, and
 * hands the criteria it did not clear back to the builder while the uncleared count keeps falling.
 *
 * Criteria 1 and 2 drive runImplementSelfCheck with fake checks and continuations. Criterion 3 drives the gating
 * helper and then the REAL runTask against a local origin, with the reviewer spawn replaced by the
 * `implementSelfCheck` seam. No reviewer, model or network is reached.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { maybeRunImplementSelfCheck } from "#src/cli/commands/run-task-verb.js";
import type { Clock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import {
  buildImplementSelfCheckPrompt, implementSelfCheckUnclearedLines, runImplementSelfCheck,
  type FixSelfCheckRunArgs, type FixSelfCheckRunResult,
} from "#src/lib/fix-self-check.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import type { ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { Mount } from "#src/lib/mounts.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { runTask } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const ACCEPTANCE: AcceptanceCriterion[] = [
  { claim: "the parser accepts a quoted field", proof: "unit test: test/parser.test.ts" },
  { claim: "the parser rejects a torn row", proof: "unit test: test/parser.test.ts" },
  { claim: "the writer names its version", proof: "grep: VERSION in src/writer.ts" },
];
const verdicts = (...lines: string[]) => lines.join("\n");
const ALL_PASS = verdicts("REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: PASS", "REVIEW_VERDICT 3: PASS");
const TWO_FAIL = verdicts("REVIEW_VERDICT 1: FAIL (a) quotes break", "REVIEW_VERDICT 2: FAIL (b) the torn row parses",
  "REVIEW_VERDICT 3: PASS");
const ONE_FAIL = verdicts("REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: FAIL (b) the torn row still parses", "REVIEW_VERDICT 3: PASS");

type Row = { step: string; row: Record<string, unknown> };
function recorder() {
  const rows: Row[] = [];
  return { rows, log: (step: string, row: Record<string, unknown>) => rows.push({ step, row }) };
}
/** A fake check that returns each transcript in turn (an Error entry throws). */
function checks(...transcripts: Array<string | Error>) {
  const attempts: number[] = [];
  return {
    attempts,
    check: async (attempt: number) => {
      attempts.push(attempt);
      const next = transcripts[attempt - 1];
      if (next === undefined) throw new Error(`fixture ran out of checks at attempt ${attempt}`);
      if (next instanceof Error) throw next;
      return next;
    },
  };
}
const ticking = (): Clock => { let t = 0; const now = () => (t += 1000); return { now, date: () => new Date(now()), iso: () => new Date(now()).toISOString() }; };

test("W1-T15527 criterion 1: the self-check asks the posted review's prompt over every criterion and returns at the first clear check", async () => {
  const prompt = buildImplementSelfCheckPrompt({ task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", headSha: "abc123head" });
  assert.equal(prompt.match(/^\s+\d+\. CLAIM: /gm)?.length, 3, "one CLAIM line per criterion");
  for (const c of ACCEPTANCE) assert.ok(prompt.includes(`CLAIM: ${c.claim}`), c.claim);
  assert.match(prompt, /for n = 1\.\.3\./, "the verdict contract asks for all three");
  assert.match(prompt, /\(not opened yet\)/, "no PR exists yet");
  assert.match(prompt, /SELF-CHECK BEFORE THE PULL REQUEST OPENS/);
  assert.match(prompt, /HEAD abc123head plus any uncommitted edits/, "the change is the local head plus uncommitted edits");
  assert.match(prompt, /git diff \$\(git merge-base origin\/main HEAD\) /, "it reads committed and uncommitted changes");
  assert.match(prompt, /git status --porcelain/, "it sees new untracked files");
  assert.match(prompt, /never edit, stage, commit, reset or check out/);

  const { rows, log } = recorder();
  const fake = checks(ALL_PASS);
  let continued = 0;
  const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "abc123head", check: fake.check,
    continueWorker: async () => { continued++; return true; }, log, clock: ticking() });
  assert.deepEqual(outcome, { state: "clear", checks: 1, continuations: 0 });
  assert.equal(continued, 0, "a clear check hands nothing back");
  assert.deepEqual(rows, [{ step: "implement.self_check", row: { attempt: 1, head_sha: "abc123head", criteria_total: 3,
    state: "clear", cleared_count: 3, uncleared_count: 0, uncleared_indices: [], duration_ms: 1000 } }]);
});

test("W1-T15527 criterion 2: uncleared criteria go back to the builder while the uncleared count falls, and no turn count ends it", async () => {
  // Falls 2 -> 1 -> 0: two continuations, then clear. Only the uncleared criteria, with the reviewer's clause, go back.
  {
    const { rows, log } = recorder();
    const handed: string[][] = [];
    let head = 0;
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => `head${head}`,
      check: checks(TWO_FAIL, ONE_FAIL, ALL_PASS).check,
      continueWorker: async (lines) => { handed.push([...lines]); head++; return true; }, log, clock: ticking() });
    assert.deepEqual(outcome, { state: "clear", checks: 3, continuations: 2 });
    assert.deepEqual(rows.map((r) => [r.row.attempt, r.row.state, r.row.uncleared_count, r.row.head_sha]),
      [[1, "uncleared", 2, "head0"], [2, "uncleared", 1, "head1"], [3, "clear", 0, "head2"]]);
    const first = handed[0]!.join("\n");
    assert.match(first, /criterion 1: the parser accepts a quoted field\n {2}reviewer: \(a\) quotes break/);
    assert.match(first, /criterion 2: the parser rejects a torn row\n {2}reviewer: \(b\) the torn row parses/);
    assert.doesNotMatch(first, /criterion 3/, "a cleared criterion is not handed back");
    assert.match(first, /change at head0/);
    assert.deepEqual(handed[1], implementSelfCheckUnclearedLines("head1",
      [{ criterionIndex: 2, claim: "the parser rejects a torn row", clause: "(b) the torn row still parses" }]));
  }
  // No progress: the count stays at 1, so it stops after one continuation and marks the row.
  {
    const { rows, log } = recorder();
    let continued = 0;
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h",
      check: checks(ONE_FAIL, ONE_FAIL).check, continueWorker: async () => { continued++; return true; }, log });
    assert.deepEqual(outcome, { state: "uncleared", checks: 2, continuations: 1 });
    assert.equal(continued, 1);
    assert.equal(rows[1]?.row.stopped, "no-progress");
    assert.equal(rows[0]?.row.stopped, undefined, "the first uncleared check has nothing to compare with");
  }
  // A thrown check is unavailable and carries its reason.
  {
    const { rows, log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h",
      check: checks(TWO_FAIL, new Error("the self-check passed its 900000 ms bound")).check, continueWorker: async () => true, log, clock: ticking() });
    assert.deepEqual(outcome, { state: "unavailable", checks: 2, continuations: 1 });
    assert.deepEqual(rows[1], { step: "implement.self_check", row: { attempt: 2, head_sha: "h", criteria_total: 3,
      state: "unavailable", reason: "the self-check passed its 900000 ms bound", duration_ms: 1000 } });
  }
  // A thrown non-Error check still records a reason.
  {
    const { rows, log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h",
      check: async () => { throw "spawn refused"; }, continueWorker: async () => true, log });
    assert.equal(outcome.state, "unavailable");
    assert.equal(rows[0]?.row.reason, "spawn refused");
  }
  // A thrown continuation is unavailable in the continuation phase.
  {
    const { rows, log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h", check: checks(TWO_FAIL).check,
      continueWorker: async () => { throw new Error("resume refused"); }, log });
    assert.deepEqual(outcome, { state: "unavailable", checks: 1, continuations: 0 });
    assert.deepEqual(rows[1]?.row, { attempt: 1, head_sha: "h", criteria_total: 3, state: "unavailable", phase: "continuation", reason: "resume refused" });
  }
  // A continuation that could not be spawned ends uncleared.
  {
    const { log } = recorder();
    const outcome = await runImplementSelfCheck({ criteria: ACCEPTANCE, headSha: () => "h", check: checks(TWO_FAIL).check,
      continueWorker: async () => false, log });
    assert.deepEqual(outcome, { state: "uncleared", checks: 1, continuations: 0 });
  }
  // Only a holdout uncleared: nothing visible to hand back, so it ends uncleared without a continuation.
  {
    const { log } = recorder();
    const withHoldout = [...ACCEPTANCE.slice(0, 2), { claim: "hidden", proof: "grep: X in x", holdout: true }];
    let continued = 0;
    const outcome = await runImplementSelfCheck({ criteria: withHoldout, headSha: () => "h",
      check: checks(verdicts("REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: PASS", "REVIEW_VERDICT 3: FAIL hidden")).check,
      continueWorker: async () => { continued++; return true; }, log });
    assert.deepEqual(outcome, { state: "uncleared", checks: 1, continuations: 0 });
    assert.equal(continued, 0);
  }
  // Five falling checks: more turns than any fixed count the fix lane uses, and still it runs to clear.
  {
    const { log } = recorder();
    const many: AcceptanceCriterion[] = Array.from({ length: 5 }, (_, i) => ({ claim: `claim ${i + 1}`, proof: "grep: X in x" }));
    const failing = (n: number) => verdicts(...many.map((_, i) => `REVIEW_VERDICT ${i + 1}: ${i < n ? "FAIL (x) not yet" : "PASS"}`));
    const outcome = await runImplementSelfCheck({ criteria: many, headSha: () => "h",
      check: checks(failing(5), failing(4), failing(3), failing(2), failing(1), failing(0)).check, continueWorker: async () => true, log });
    assert.deepEqual(outcome, { state: "clear", checks: 6, continuations: 5 });
  }
});

const MOUNT: Pick<Mount, "model" | "provider" | "effort" | "maxTurns"> = { model: "opus", effort: "high", maxTurns: 40, provider: "claude" };
function gated(over: Partial<Parameters<typeof maybeRunImplementSelfCheck>[0]>) {
  return maybeRunImplementSelfCheck({ runner: undefined, gateRan: true, workerOpenedPr: false,
    task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", worktreePath: "/wt", reviewerMount: MOUNT,
    settingsFile: "/s.json", config: { root: "/r" } as Config, budgetUsd: 3, runId: "R", taskId: "W1-T9",
    headSha: () => "abc123head", continueWorker: async () => true, log: () => {}, ...over });
}

test("W1-T15527 criterion 3: the self-check runs only after the gate, before the open, with a runner and criteria", async () => {
  const calls: FixSelfCheckRunArgs[] = [];
  const runner = async (args: FixSelfCheckRunArgs): Promise<FixSelfCheckRunResult> => { calls.push(args); return { transcript: ALL_PASS }; };
  assert.equal(await gated({ runner: undefined }), undefined, "no runner: as on origin/main");
  assert.equal(await gated({ runner, gateRan: false }), undefined, "no gate ran");
  assert.equal(await gated({ runner, workerOpenedPr: true }), undefined, "the worker opened its own PR");
  assert.equal(await gated({ runner, task: { id: "W1-T9", acceptance: [] } }), undefined, "no criteria");
  assert.equal(await gated({ runner, task: { id: "W1-T9" } }), undefined, "no acceptance at all");
  assert.equal(calls.length, 0);

  const { rows, log } = recorder();
  assert.deepEqual(await gated({ runner, log }), { state: "clear", checks: 1, continuations: 0 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.worktreePath, "/wt");
  assert.equal(calls[0]?.commitSha, "abc123head");
  assert.equal(calls[0]?.timeoutMs, 900000, "the fix lane's bound by default");
  assert.equal(calls[0]?.mount, MOUNT);
  assert.equal(calls[0]?.prompt, buildImplementSelfCheckPrompt({ task: { id: "W1-T9", acceptance: ACCEPTANCE }, owner: "acme", repo: "r", headSha: "abc123head" }));
  assert.equal(rows[0]?.row.state, "clear");

  // The bound is real: a runner that never settles ends unavailable at the bound and its signal aborts.
  const slow: FixSelfCheckRunArgs[] = [];
  const hung = (args: FixSelfCheckRunArgs) => { slow.push(args); return new Promise<FixSelfCheckRunResult>(() => {}); };
  const timed = recorder();
  assert.deepEqual(await gated({ runner: hung, timeoutMs: 20, log: timed.log }), { state: "unavailable", checks: 1, continuations: 0 });
  assert.match(String(timed.rows[0]?.row.reason), /passed its 20 ms bound/);
  assert.equal(slow[0]?.signal.aborted, true);
});

// ── The real runTask: the self-check sits between the pre-open gate and the open, and hands back to the worker.
const TASK_ID = "W1-T990527";
function planFor(proof: string): string {
  return [`- id: ${TASK_ID}`, "  title: an implement build self-checks before its pr opens", "  repo: remudero", "  type: implement",
    "  verify: auto", "  risk: medium", "  files: [README.md]", "  origin: test", "  status: queued", "  acceptance:",
    "    - claim: the readme carries the mark", `      proof: "${proof}"`, ""].join("\n");
}
const OFFLINE_GITHUB: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const holdingContainmentExec = (token: string): Promise<ProbeExecResult> =>
  Promise.resolve({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });
const cleanIsolationExec = (): Promise<IsolationProbeExecResult> =>
  Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 });
function workerResult(text: string): WorkerResult {
  return { sessionId: "impl-session", costUsd: 0.02, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}
function buildRun(proof: string) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}implement-self-check-root-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, planFor(proof));
  const origin = gitRepo({ bare: true, kind: "implement-self-check-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "implement-self-check-seed" });
  writeFileSync(join(seed.dir, "README.md"), "seed\n");
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), planFor(proof));
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", "remudero");
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "fixture@remudero.invalid"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "remudero test fixture"]);
  const config: Config = { claudeBin: "/bin/true", root, installRoot: process.cwd() };
  return { root, planPath, config, cleanup: () => { origin.cleanup(); seed.cleanup(); rmSync(root, { recursive: true, force: true }); } };
}
function ledger(root: string): Array<Record<string, unknown>> {
  return readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
/** Recon, then the implement worker commits; any later call is a continuation that commits again. */
function spawnRecording() {
  const prompts: Array<{ prompt: string; resumeSessionId?: string }> = [];
  let calls = 0;
  const spawn = (async (args: { cwd: string; prompt: string; resumeSessionId?: string }) => {
    calls += 1;
    if (calls === 1) return workerResult("RECON REPORT\nOBSERVED: fixture\n");
    prompts.push({ prompt: args.prompt, resumeSessionId: args.resumeSessionId });
    writeFileSync(join(args.cwd, "README.md"), `seed\nthe worker's change ${calls}\n`);
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qam", `fix: the worker's change ${calls}`]);
    return workerResult("REPORT\ncommitted, no PR opened\n");
  }) as unknown as typeof spawnWorker;
  return { spawn, prompts };
}

async function drive(implementSelfCheck: ((args: FixSelfCheckRunArgs) => Promise<FixSelfCheckRunResult>) | undefined) {
  const fx = buildRun("grep: NEVER_WRITTEN_MARK in README.md");
  const worker = spawnRecording();
  const order: string[] = [];
  let proofCalls = 0;
  try {
    const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
      skipGitSync: true, owner: "acme", planPath: fx.planPath, config: fx.config, github: OFFLINE_GITHUB, spawn: worker.spawn,
      containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
      preopenGate: async () => { order.push("gate"); return { kind: "pass", durationMs: 0 }; },
      ...(implementSelfCheck === undefined ? {} : { implementSelfCheck: async (args: FixSelfCheckRunArgs) => { order.push("self-check"); return implementSelfCheck(args); } }),
      // The gate's filed proof passes; the open's re-run fails, so the run ends at a recorded refusal and never reaches GitHub.
      prOpenProofRunner: async () => {
        proofCalls += 1;
        order.push(proofCalls === 1 ? "gate-proof" : "open-proof");
        return proofCalls === 1 ? { status: 0, stdout: "verdict:    pass\n" } : { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" };
      },
      prCreateExec: () => { order.push("pr-create"); return ""; },
    }));
    return { result, rows: ledger(fx.root), order, prompts: worker.prompts };
  } finally {
    fx.cleanup();
  }
}

test("W1-T15527 criterion 3: runTask runs the self-check after the pre-open gate and before the open, and a missing runner changes nothing", async () => {
  const without = await drive(undefined);
  assert.equal(without.rows.filter((r) => r.step === "implement.self_check").length, 0, "no runner: no self-check row");
  assert.equal(without.order.includes("self-check"), false);

  const judged: FixSelfCheckRunArgs[] = [];
  const clear = await drive(async (args) => { judged.push(args); return { transcript: "REVIEW_VERDICT 1: PASS" }; });
  assert.equal(judged.length, 1);
  assert.match(judged[0]!.prompt, /SELF-CHECK BEFORE THE PULL REQUEST OPENS/);
  assert.match(judged[0]!.prompt, /CLAIM: the readme carries the mark/);
  assert.match(judged[0]!.worktreePath, new RegExp(TASK_ID));
  const at = (o: string) => clear.order.indexOf(o);
  assert.ok(at("gate") < at("self-check") && at("self-check") < at("open-proof"), clear.order.join(" > "));
  const steps = clear.rows.map((r) => r.step);
  const row = clear.rows.find((r) => r.step === "implement.self_check")!;
  assert.equal(row.state, "clear");
  assert.equal(row.head_sha, judged[0]!.commitSha);
  assert.ok(steps.indexOf("preopen_gate") < steps.indexOf("implement.self_check"), steps.join(" > "));
  assert.equal(clear.prompts.length, 1, "a clear check spawns no continuation");
  // The open went on exactly as without the check: the same refusal, never a refusal by the check.
  assert.equal(clear.result.verdict, without.result.verdict);
  assert.deepEqual(clear.rows.filter((r) => r.step === "pr.open_refused").map((r) => r.refusal_class),
    without.rows.filter((r) => r.step === "pr.open_refused").map((r) => r.refusal_class));
});

test("W1-T15527 criterion 3: runTask hands an uncleared criterion to a resumed implement session, then checks the new head", async () => {
  const heads: string[] = [];
  const out = await drive(async (args) => {
    heads.push(args.commitSha);
    return { transcript: heads.length === 1 ? "REVIEW_VERDICT 1: FAIL (a) the mark is missing" : "REVIEW_VERDICT 1: PASS" };
  });
  assert.equal(out.prompts.length, 2, "one implement turn, one continuation");
  assert.equal(out.prompts[1]?.resumeSessionId, "impl-session", "the continuation resumes the implement session");
  assert.match(out.prompts[1]!.prompt, /SELF-CHECK UNCLEARED/);
  assert.match(out.prompts[1]!.prompt, /criterion 1: the readme carries the mark\n {2}reviewer: \(a\) the mark is missing/);
  assert.equal(heads.length, 2);
  assert.notEqual(heads[0], heads[1], "the second check judges the continuation's commit");
  assert.deepEqual(out.rows.filter((r) => r.step === "implement.self_check").map((r) => r.state), ["uncleared", "clear"]);
  assert.equal(out.rows.filter((r) => r.step === "implement.preopen_continued" && r.continued_by === "self_check").length, 1,
    "the continuation is priced as the pre-open continuation it is");
});
