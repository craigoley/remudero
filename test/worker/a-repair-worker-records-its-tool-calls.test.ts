/** W1-T20472: a repair worker's tool calls reach the ledger as a build worker's do, and never change or stop the repair. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung as runFixRungWith, type FixCommandHost } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import type { SpawnWorkerArgs, WorkerResult, WorkerStreamEvent } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { workerResult } from "#test/helpers/pr-open-run.js";
import { buildWorkerStateSensor, fixCommandHost } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
type Options = Parameters<typeof runFixRungWith>[0];
type Assignment = Parameters<NonNullable<SpawnWorkerArgs["onSelectionAssignment"]>>[0];

const TASK = "W1-T20472";
const RUN = "fix-T20472-1";
const BRANCH = `run-${TASK}-1798245278670`;
const PR_URL = "https://github.com/acme/remudero/pull/20472";
const ASSIGNMENT = { id: "assignment-7", requested: { model: "sonnet" }, selected: { provider: "claude", model: "claude-sonnet" } } as unknown as Assignment;
const CALLS: WorkerStreamEvent[] = [
  { kind: "working", tsMs: 1_000, text: "I read the failing test first." },
  { kind: "tool-executing", tsMs: 2_000, toolName: "Bash", toolInput: { command: "git status" }, turnsSoFar: 1 },
  { kind: "message", tsMs: 5_500, toolOutcome: "success" },
];

/** What the build's own sensor writes for the same events, without the ids and the write time. */
function buildRows(dir: string): Row[] {
  const ledgerPath = join(dir, "build.ndjson");
  writeFileSync(ledgerPath, "");
  const sensor = buildWorkerStateSensor({ ledgerPath, runId: "build", taskId: TASK, root: dir });
  for (const event of CALLS) {
    sensor.observer({ ...event, cwd: dir, provider: "claude", requestedModel: "sonnet", selectionAssignmentId: ASSIGNMENT.id, routedProvider: "claude", routedModel: "claude-sonnet" });
  }
  return rowsOf(ledgerPath, "worker.activity").map(bare);
}
const rowsOf = (path: string, step: string): Row[] => readFileSync(path, "utf8").split("\n").filter(Boolean)
  .map((line) => JSON.parse(line) as Row).filter((row) => row.step === step);
const bare = ({ ts: _ts, run_id: _run, ...row }: Row): Row => row;

function repair(t: TestContext, spawn: (args: SpawnWorkerArgs) => Promise<WorkerResult>, over: Partial<FixCommandHost> = {}, deps: Partial<Options["deps"]> = {}) {
  const { dir } = ownedFixtureDir(t, "fix-tool-calls");
  const ledgerPath = join(dir, "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const said: string[] = [];
  const review: Options["initialReview"] = { state: "failure", criteria: [{ claim: "it is fixed", met: false, proof: "proof", reason: "red", proof_exec: "not_executable" }],
    summary: "unmet", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: "deadbeef", reviewerOutcome: "success" };
  const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 10, contextBudget: 120000 };
  const run = () => runFixRungWith({
    taskId: TASK, runId: RUN, task: { id: TASK, title: "a red pull request" }, prUrl: PR_URL, branch: BRANCH, initialSessionId: "session-0", worktreePath: dir,
    settingsFile: join(dir, "settings.json"), config: {} as Config, mount, budgetUsd: 10, strikeCap: 1, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: dir, reviewerMount: mount },
    deps: {
      spawn, fixProgressJudge: async () => ({ verdict: "continue", reason: "one round" }), fetchPrBody: async () => "PR body", waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", criteria: [], headSha: "sha-1" }), push: () => {}, issues: { create() { assert.fail("unexpected escalation"); } },
      ledgerPath, log: (step, fields) => appendLedger(ledgerPath, { step, task_id: TASK, run_id: RUN, ...fields }), say: (line) => { said.push(line); }, account: (result) => result, ...deps,
    },
  }, { ...fixCommandHost(), ...over });
  return { dir, run, said, rows: (step: string) => rowsOf(ledgerPath, step) };
}
const working = (after?: (args: SpawnWorkerArgs) => void) => async (args: SpawnWorkerArgs): Promise<WorkerResult> => {
  args.onSelectionAssignment?.(ASSIGNMENT);
  for (const event of CALLS) args.streamObserver?.(event);
  after?.(args);
  return workerResult({});
};

test("W1-T20472 criterion 1: a repair worker's tool call is one worker.activity row under the repair's own ids", async (t) => {
  let late: SpawnWorkerArgs["streamObserver"];
  const round = repair(t, working((args) => { late = args.streamObserver; }));
  await round.run();
  const rows = round.rows("worker.activity");
  const calls = rows.filter((row) => row.event_kind === "tool-executing");
  assert.deepEqual(calls.map((row) => [row.run_id, row.task_id, row.tool_name, row.tool_signature, row.tool_reason, row.selection_assignment_id]),
    [[RUN, TASK, "Bash", "Bash:git status", "I read the failing test first.", ASSIGNMENT.id]]);
  assert.deepEqual(rows.map(bare), buildRows(round.dir), "the fields and the limits are a build's");
  assert.equal(rows.at(-1)?.tool_duration_ms, 3_500);

  // Repairs can share a run id, so their states would teach the quiet bound pauses that no worker had.
  assert.deepEqual(round.rows("worker.state"), []);
  assert.equal(existsSync(join(round.dir, "state", "runs", `${RUN}.tail`)), false, "the receipt keeps the tail");

  late!({ kind: "tool-executing", tsMs: 9_000, toolName: "Read" });
  assert.equal(round.rows("worker.activity").length, rows.length, "nothing is recorded once the round's spawn has settled");
});

test("W1-T20472 criterion 2: an abandoned repair worker still leaves its last activity", async (t) => {
  let observer: SpawnWorkerArgs["streamObserver"];
  const round = repair(t, (args) => {
    observer = args.streamObserver;
    observer?.({ kind: "tool-executing", tsMs: 4_321, toolName: "Bash" });
    return new Promise<WorkerResult>(() => {});
  }, {}, { spawnWallClockBoundMs: 25, reclaimWorker: async () => {} });
  await round.run();
  const [abandoned] = round.rows("fix.spawn_abandoned");
  assert.deepEqual([abandoned?.run_id, abandoned?.branch, abandoned?.last_activity_ms], [RUN, BRANCH, 4_321]);
  observer!({ kind: "message", tsMs: 6_000 });
  assert.deepEqual(round.rows("fix.spawn_activity_after_abandon").map((row) => row.last_activity_ms), [6_000]);
});

test("W1-T20472 criterion 3: a repair finishes when its sensor throws", async (t) => {
  let thrown = 0;
  const broken = repair(t, working(), { fixWorkerActivityObserver: () => () => { thrown++; throw new Error("disk is full"); } });
  const healthy = repair(t, working());
  assert.equal((await broken.run()).outcome, (await healthy.run()).outcome);
  assert.equal(thrown, 1, "a sensor that threw is not asked again");
  assert.deepEqual(broken.rows("worker.activity"), []);
  assert.ok(broken.said.some((line) => line.includes("not recorded: disk is full")), "the round says why");

  const unbuilt = repair(t, working(), { fixWorkerActivityObserver: () => { throw new Error("no sensor"); } });
  assert.equal((await unbuilt.run()).outcome, (await healthy.run()).outcome);
  assert.ok(unbuilt.said.some((line) => line.includes("not recorded: no sensor")));
});
