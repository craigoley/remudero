// W1-T15721: a refused (notStarted) risk-judge start is not a malformed judge answer. Both production judges throw
// WorkerNotStartedError, so the record stays unjudged and unavailable, nothing is ruled, and the attempt is ledgered
// not-started.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { RELEASE_LEDGER_STEP } from "#src/lib/plan.js";
import type { RiskJudgeInput } from "#src/lib/risk-judge.js";
import { WorkerNotStartedError, type WorkerResult } from "#src/lib/worker.js";
import type { ShardUnderJudgement, VerifyHumanVerdict } from "#src/lib/verify-human-judge.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { productionMachineFilingJudgePorts, productionVerifyHumanRelease } from "#test/helpers/run-task-test.js";

function notStartedResult(): WorkerResult {
  return { notStarted: "admission-abandoned", subtype: "admission_abandoned", sessionId: "", costUsd: 0, numTurns: 0, text: "",
    blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet",
    effort: "medium", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false } as unknown as WorkerResult;
}
function startedResult(text: string): WorkerResult {
  return { ...notStartedResult(), notStarted: undefined, subtype: "success", sessionId: "started", costUsd: 0.01, numTurns: 1, text,
    blocks: [text], provider: "claude" } as WorkerResult;
}

const INPUT: RiskJudgeInput = { change: { description: "fixture change" }, gatesState: {}, planContext: { taskId: "W1-T99002" } };
const LOW_VERDICT = "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.95\nRISK_REASON: a docs-only record";

function filingFixture(t: TestContext, spawn: (args: { onSelectionAssignment?: (a: never) => void }) => Promise<WorkerResult>) {
  const root = ownedFixtureDir(t, "t15721-filing").dir;
  mkdirSync(join(root, ".remudero"), { recursive: true });
  writeFileSync(join(root, ".remudero", "mounts.yaml"), readFileSync(join(REPO_ROOT, ".remudero", "mounts.yaml")));
  const rows: Array<Record<string, unknown>> = [];
  let spawns = 0;
  const ports = productionMachineFilingJudgePorts({ repoRoot: root, stateDir: join(root, "state"), worktreesRoot: join(root, "wt"),
    owner: "fixture", repo: "repo", mainFailures: () => [], log: (step, extra) => { rows.push({ step, ...extra }); },
    spawn: (async (args: never) => { spawns++; return spawn(args); }) as never });
  return { ports, rows, spawns: () => spawns };
}
const spend = (rows: ReadonlyArray<Record<string, unknown>>) => rows.filter((r) => r.step === "machine_judge.attempt_spend");

test("W1-T15721 criterion 1: a withheld filing judge start throws WorkerNotStartedError and writes no ruling", async (t) => {
  const f = filingFixture(t, async () => notStartedResult());
  await assert.rejects(f.ports.riskJudge(INPUT), (e: unknown) => e instanceof WorkerNotStartedError && e.notStarted === "admission-abandoned");
  assert.equal(f.spawns(), 1, "a refused start is not retried as an unparseable answer");
  assert.equal(f.rows.some((r) => r.step === "risk_judge.decision"), false, "no ruling row");
});

test("W1-T15721 criterion 2: a withheld release judge start leaves the parked record unreleased", async (t) => {
  const dir = ownedFixtureDir(t, "t15721-release").dir;
  const ledgerPath = join(dir, "ledger.ndjson");
  const shard: ShardUnderJudgement = { id: "W1-T9101", title: "wire the ratchet", rationale: "", acceptance: ["refuses growth | unit test: refuses growth"],
    ageDays: 9, depsAllMerged: true, citedInSrc: false };
  const task = { id: shard.id, title: shard.title, repo: "remudero", type: "implement", verify: "human", status: "queued", depends_on: [],
    files: ["src/lib/some-gate.ts"], acceptance: [{ claim: "refuses growth", proof: "unit test: refuses growth" }] } as never;
  const plan = { tasks: [task], byId: new Map([[shard.id, task]]) } as never;
  let spawns = 0;
  const spawn = (async () => { spawns++; return notStartedResult(); }) as never;
  const hook = productionVerifyHumanRelease(plan, REPO_ROOT, ledgerPath, "RUN-T15721", { spawn });
  const verdict: VerifyHumanVerdict = { decision: "automate", reason: "a bounded gate fix" };
  const out = await hook(shard, verdict);
  assert.equal(out.kind, "unavailable");
  assert.equal(spawns, 1, "a refused start is not retried as an unparseable answer");
  assert.match(out.kind === "unavailable" ? out.reason : "", /never started|admission-abandoned/);
  assert.doesNotMatch(out.kind === "unavailable" ? out.reason : "", /reached no decision|malformed/i);
  const ledger = existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
  assert.equal(ledger.includes(RELEASE_LEDGER_STEP), false, "no release row");
});

test("W1-T15721 criterion 3: a withheld filing judge attempt is ledgered not-started", async (t) => {
  // An assignment was observed before the start was refused: still not-started, never failed.
  const f = filingFixture(t, async (args) => {
    args.onSelectionAssignment?.({ id: "assignment-refused", phase: "pre-execution" } as never);
    return notStartedResult();
  });
  await assert.rejects(f.ports.riskJudge(INPUT), WorkerNotStartedError);
  assert.deepEqual(spend(f.rows).map((r) => r.attempt_state), ["not-started"]);
});

test("W1-T15721 criterion 4: a parsed filing judge verdict passes the refusal guard unchanged", async (t) => {
  const f = filingFixture(t, async () => startedResult(LOW_VERDICT));
  const verdict = await f.ports.riskJudge(INPUT);
  assert.equal(verdict.verdict, "low");
  assert.equal(f.spawns(), 1);
  assert.deepEqual(spend(f.rows).map((r) => r.attempt_state), ["result"]);
});

test("W1-T15721 criterion 5: an unparseable filing judge answer still retries to the bound and writes no ruling", async (t) => {
  const f = filingFixture(t, async () => startedResult("no verdict here"));
  const verdict = await f.ports.riskJudge(INPUT);
  assert.equal(verdict.availability, "unavailable");
  assert.equal(f.spawns(), 3);
  assert.equal(f.rows.some((r) => r.step === "risk_judge.decision"), false, "no ruling row");
});
