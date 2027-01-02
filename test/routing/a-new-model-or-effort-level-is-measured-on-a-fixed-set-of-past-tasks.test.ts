/** W1-T12156: a trial's candidate builds a frozen list of past tasks beside its baseline, and the record decides nothing.
 *  @source-text-subject: criterion 3 reads src/ because what it claims is which files name the two holdout steps. */
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { reportModelHoldout, runModelHoldout, MODEL_HOLDOUT_PASS_STEP, MODEL_HOLDOUT_RESULT_STEP, type HoldoutTask, type ModelHoldoutInput } from "#src/lib/model-holdout.js";
import type { ModelTrial } from "#src/lib/model-trial.js";
import type { PairedAttemptRequest } from "#src/lib/paired-trial.js";
import { loadPlan } from "#src/lib/plan.js";
import { readCorpusRows } from "#src/lib/skill-eval-command.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-03-20T00:00:00.000Z");
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2026-04-11" },
};
const READY: ProviderCapacity = { provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent: 10 }] };
const proofOf = (id: string) => `grep: PROOFTEXT-${id} in notes.txt`;

/** A checkout whose base commit holds the records of `count` merged tasks, and the ledger rows that credit them. */
function fixture(t: TestContext, count = 22) {
  const repo = gitRepo();
  const ids = Array.from({ length: count }, (_, i) => `W1-T${100 + i}`);
  mkdirSync(join(repo.dir, "plan"), { recursive: true });
  mkdirSync(join(repo.dir, ".remudero"), { recursive: true });
  copyFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml"), join(repo.dir, ".remudero", "mounts.yaml"));
  const planPath = join(repo.dir, "plan", "tasks.yaml");
  writeFileSync(planPath, ids.map((id) => `- id: ${id}\n  title: build ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  status: merged\n  acceptance:\n    - claim: it ships\n      proof: "${proofOf(id)}"\n`).join(""));
  repo.git("add", "plan");
  repo.git("commit", "--quiet", "-m", "records");
  const sha = repo.git("rev-parse", "HEAD");
  const tasks = loadPlan(planPath).tasks;
  const rows: Row[] = ids.flatMap((id, i) => [
    { ts: new Date(NOW - (100 - i) * 3_600_000).toISOString(), step: "review.posted", task_id: id, merge_base_sha: sha,
      decision_verdict: { criteria: [{ claim: "it ships", proof: proofOf(id), proof_exec: "executed_pass", reason: "" }] } },
    { ts: new Date(NOW - (99 - i) * 3_600_000).toISOString(), step: "verdict.merged", task_id: id },
  ]);
  const root = ownedFixtureDir(t, "holdout").dir;
  const logged: Row[] = [], asked: Array<{ task: HoldoutTask; request: PairedAttemptRequest<string> }> = [], graded: unknown[] = [];
  const input: ModelHoldoutInput = {
    config: { root } as Config, repoRoot: repo.dir, loadPlanTasks: () => tasks, restart: new AbortController().signal,
    clock: fixedClock(NOW), workerAbandonMs: 60_000, trials: () => [TRIAL], codexTrials: () => [],
    readRows: async function* () { yield* rows; },
    log: (step, fields) => { logged.push({ step, ...fields }); },
    capacity: async () => READY, availableMib: () => 1e9,
    dispatcher: (task) => async (request) => {
      asked.push({ task, request });
      return { headDir: `/${request.arm}`, headSha: "a".repeat(40), servedModel: request.pin.model, billingMode: "subscription",
        costUsd: 0.5, pushedRef: null, prUrl: null, breach: null } as never;
    },
    grade: async (head) => { graded.push(head.criteria); return { verdict: head.headDir === "/candidate" ? "pass" : "fail", reasons: ["no"] } as never; },
  };
  const dir = join(root, "state", "model-holdout");
  const pass = (over: Partial<ModelHoldoutInput> = {}) => withLiveWritesAllowed(() => runModelHoldout({ ...input, ...over }));
  return { input, pass, logged, asked, graded, dir, listPath: join(dir, "list-v1.json"), tasks, sha, root };
}

const pairsDir = (dir: string) => join(dir, "claude-claude-new-mount", "pairs");

test("W1-T12156 criterion 1: the list is frozen once and read back, and an unreadable list is never derived again", async (t) => {
  const f = fixture(t);
  await f.pass();
  const frozen = readFileSync(f.listPath, "utf8");
  assert.equal(statSync(f.listPath).mode & 0o777, 0o600);
  assert.equal(JSON.parse(frozen).tasks.length, 20);
  let derived = 0;
  const noDerive: Partial<ModelHoldoutInput> = { readRows: async function* () { derived += 1; }, loadPlanTasks: () => { derived += 1; return []; } };
  await f.pass(noDerive);
  assert.equal(derived, 0);
  assert.equal(readFileSync(f.listPath, "utf8"), frozen);
  assert.equal(readdirSync(pairsDir(f.dir)).length, 2);
  for (const bad of ["{ not json", JSON.stringify({ version: 2, tasks: [] })]) {
    writeFileSync(f.listPath, bad);
    await f.pass(noDerive);
    assert.equal(f.logged.at(-1)!.reason, "list-unreadable");
    assert.equal(readFileSync(f.listPath, "utf8"), bad);
  }
  assert.equal(derived, 0);
});

test("W1-T12156 criterion 2: both models build a listed task from its frozen base and prompt, only the grader gets the proofs, and no trial row is written", async (t) => {
  const f = fixture(t);
  await f.pass();
  const list = JSON.parse(readFileSync(f.listPath, "utf8")).tasks as HoldoutTask[];
  assert.deepEqual(f.asked.map((a) => a.request.arm).sort(), ["baseline", "candidate"]);
  assert.deepEqual(f.asked[0]!.task, f.asked[1]!.task);
  assert.deepEqual(f.asked[0]!.task, list[0]);
  assert.equal(list[0]!.baseSha, f.sha);
  assert.ok(list.every((task) => !task.prompt.includes("PROOFTEXT") && task.prompt.includes(task.id)));
  assert.deepEqual(f.graded, [list[0]!.proofs, list[0]!.proofs]);
  assert.equal(list[0]!.proofs[0]!.proof, proofOf(list[0]!.id));
  assert.deepEqual(f.logged.map((row) => row.step), [MODEL_HOLDOUT_PASS_STEP]);
  assert.equal(f.logged[0]!.outcome, "progressed");
});

test("W1-T12156 criterion 2: the production dispatcher starts from the frozen base in the fleet's clone", async (t) => {
  const f = fixture(t);
  // A real clone that lacks the base commit: the sealed attempt stops at it, before any worker.
  mkdirSync(join(f.root, "repos"), { recursive: true });
  symlinkSync(gitRepo({ fresh: true }).dir, join(f.root, "repos", "remudero"));
  await f.pass({ dispatcher: undefined });
  const [file] = readdirSync(pairsDir(f.dir));
  const pair = JSON.parse(readFileSync(join(pairsDir(f.dir), file!), "utf8"));
  assert.equal(pair.arms.candidate.outcome, "unmeasurable");
  assert.ok(pair.arms.candidate.reason.includes(f.sha), pair.arms.candidate.reason);
});

test("W1-T12156 criterion 3: a candidate gets one result row after its last pair, only its writer uses the row, and no later pass measures it again", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 19; i++) await f.pass();
  assert.equal(f.logged.filter((row) => row.step === MODEL_HOLDOUT_RESULT_STEP).length, 0);
  await f.pass();
  const [result, ...more] = f.logged.filter((row) => row.step === MODEL_HOLDOUT_RESULT_STEP);
  assert.equal(more.length, 0);
  assert.equal(result!.outcome, "measured");
  assert.deepEqual([result!.pairs, result!.graded, result!.discordant, result!.candidate_only, result!.baseline_only, result!.starts], [20, 20, 20, 20, 0, 20]);
  const arms = result!.arms as Record<string, Row>;
  assert.deepEqual([arms.candidate!.passed, arms.baseline!.failed, arms.candidate!.cost_usd, arms.candidate!.minutes], [20, 20, 10, 0]);
  assert.ok((result!.p_value as number) < 0.001);
  assert.ok(!("cost_usd" in result!) && !("model" in result!));
  assert.ok(!JSON.stringify(result).includes("PROOFTEXT"));
  const before = f.logged.length;
  assert.match(await f.pass(), /no active trial/);
  assert.equal(f.logged.length, before);
  const users = (readdirSync(join(REPO_ROOT, "src"), { recursive: true }) as string[]).filter((name) => name.endsWith(".ts")
    && /model_holdout\.(pass|result)|MODEL_HOLDOUT_(PASS|RESULT)_STEP/.test(readFileSync(join(REPO_ROOT, "src", name), "utf8")));
  assert.deepEqual(users.sort(), ["lib/ledger-steps.ts", "lib/model-holdout.ts"]);
});

test("W1-T12156 criterion 4: a pass that cannot run names its reason and writes no result", async (t) => {
  const few = fixture(t, 19);
  await few.pass();
  assert.deepEqual([few.logged[0]!.outcome, few.logged[0]!.reason, few.logged[0]!.eligible], ["not-run", "too-few-eligible-tasks", 19]);
  assert.equal(existsSync(few.listPath), false);
  await few.pass({ readRows: readCorpusRows }); // the production reader, over a state folder with no ledger
  assert.equal(few.logged.at(-1)!.eligible, 0);

  const f = fixture(t);
  await f.pass({ readRows: async function* (_dir, unread) { unread("ledger.x"); } });
  assert.equal(f.logged.at(-1)!.reason, "ledger-unreadable");
  // A record that is not in the base commit's tree leaves its task out.
  await f.pass({ loadPlanTasks: () => f.tasks.map((task) => ({ ...task, sourcePath: join(f.input.repoRoot, "plan", "gone.yaml") })) });
  assert.deepEqual([f.logged.at(-1)!.reason, f.logged.at(-1)!.unread_records], ["too-few-eligible-tasks", 22]);
  await f.pass({ loadPlanTasks: () => { throw new Error("plan unreadable"); } });
  assert.deepEqual([f.logged.at(-1)!.reason, f.logged.at(-1)!.error], ["fault", "plan unreadable"]);
  await f.pass({ trials: () => [], codexTrials: () => [{ ...TRIAL, provider: "codex" }] });
  assert.equal(f.logged.at(-1)!.reason, "codex-attempt-not-sealed");
  await f.pass({ capacity: async () => undefined });
  assert.deepEqual([f.logged.at(-1)!.reason, f.logged.at(-1)!.starts, f.logged.at(-1)!.done], ["quota", 0, 0]);
  assert.equal(readdirSync(pairsDir(f.dir)).length, 0);
  assert.ok(f.logged.every((row) => row.step === MODEL_HOLDOUT_PASS_STEP));

  const said: string[] = [];
  await reportModelHoldout({ ...f.input, trials: () => { throw new Error("bad registration"); } }, (line) => said.push(line));
  assert.deepEqual(said, ["model holdout: the pass failed: bad registration"]);

  said.length = 0;
  await reportModelHoldout({ ...f.input, trials: () => [], codexTrials: () => [] }, (line) => said.push(line));
  assert.deepEqual(said, [], "no candidate means the pass has nothing to report");
});

test("W1-T12156 criterion 4: a cut pair counts its start, is tried again, and the start cap ends with too few graded", async (t) => {
  const f = fixture(t);
  const cut = async () => {
    const restart = new AbortController();
    await f.pass({ restart: restart.signal, dispatcher: () => async () => {
      restart.abort("PAUSE requested: container recycle (deploy/recycle-container.sh)");
      throw new Error("cut");
    } });
  };
  await cut();
  assert.deepEqual([f.logged.at(-1)!.reason, f.logged.at(-1)!.starts, f.logged.at(-1)!.done], ["restart", 1, 0]);
  assert.equal(readdirSync(pairsDir(f.dir)).length, 0);
  for (let i = 1; i < 30; i++) await cut();
  const result = f.logged.find((row) => row.step === MODEL_HOLDOUT_RESULT_STEP)!;
  assert.deepEqual([result.outcome, result.pairs, result.starts], ["too-few-graded", 0, 30]);
});
