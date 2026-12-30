// W1-T16370, W1-T19364: each measurement-cadence fire replays a few recent failed-review cases with no case row, and files a
// proposal when the paired readout is significant. The replay entry and the ledger are real; its workers are fakes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { FIXTURE_CONFIG_PATH_SEGMENTS, type Config } from "#src/lib/config.js";
import { acquireDrainLock } from "#src/lib/drain-lock.js";
import { FIX_LINEAGE_REPLAY_STEPS, fixLineageInputsSince, fixLineageReplayCommand, fixLineageSample, readFixLineageLedger, type FixLineagePorts } from "#src/lib/fix-lineage-replay.js";
import { clearFixRoutingEvidenceCache, fixArmEvidence, readFixRoutingRows } from "#src/lib/fix-routing-learner.js";
import { updateProposalRegistry, type Proposal } from "#src/lib/inbox.js";
import { appendLedger } from "#src/lib/ledger.js";
import { ledgerLivePath } from "#src/lib/ledger-union.js";
import {
  MEASUREMENT_CADENCE_CHILD_CONFIG_ENV, MEASUREMENT_CADENCE_CHILD_FLAG, measurementCadenceChildMain, noteMeasurementCadencePhase, readMeasurementCadenceCompletions,
  runFixLineageCadence, type MeasurementCadenceRunResult,
} from "#src/lib/measurement-cadence.js";
import { resolveProducerIdentity } from "#src/lib/producer-identity.js";
import { readGoldenReplayLedger } from "#src/lib/replay-harness.js";
import { withTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const NOW = Date.now();
const at = (minutes: number) => new Date(NOW - 3 * 86_400_000 + minutes * 60_000).toISOString();
const criteria = [{ claim: "patched", proof: "unit test: patched", met: false, reason: "no" }];

/** One failed-review case: its builder, its failed review at `reviewed`, and the strike-1 fix that made it a case. */
function failedCase(task: string, reviewed: number, fixed = reviewed + 1): Row[] {
  const pr_url = `https://github.com/example/project/pull/${task.slice(4)}`;
  const head_sha = "f".repeat(40);
  return [
    { step: "implement.done", task_id: task, ts: at(reviewed - 1), provider: "claude", model: "claude-builder" },
    { step: "review.posted", task_id: task, ts: at(reviewed), pr_url, head_sha, state: "failure",
      decision_verdict: { summary: "failed", criteria }, evaluator_provenance: { provider: "claude", routedModel: "claude-reviewer" } },
    { step: "fix.done", task_id: task, ts: at(fixed), repair_pr_url: pr_url, head_sha, strike: 1, provider: "claude",
      served_model: "claude-fix", subtype: "success" },
  ];
}

const seed = (dir: string, rows: readonly Row[]) => {
  for (const row of rows) appendLedger(ledgerLivePath(dir), { run_id: "seed", task_id: "seed", step: "seed", ...row });
};
const read = (dir: string, ...steps: string[]) => readGoldenReplayLedger(dir, steps);
const caseRows = (dir: string) => read(dir, "fix.lineage_replay.case");

/** The cadence over `dir`, running the real replay entry with fake workers. `used` is each provider's window use. */
function cadence(dir: string, used: { claude: number; codex: number } = { claude: 10, codex: 10 }) {
  const argvs: string[][] = [];
  const spawned: string[] = [];
  let runs = 0;
  const ports: FixLineagePorts = {
    readRows: (steps, inputsSinceMs) => readFixLineageLedger(dir, steps, inputsSinceMs),
    writeRow: row => appendLedger(ledgerLivePath(dir), row),
    findings: () => [],
    reservePercent: () => 10,
    capacity: async provider => provider === "claude" || provider === "codex"
      ? { provider, readable: true, windows: [{ name: "weekly", usedPercent: used[provider] }], model: provider } : undefined,
    otherModel: () => "gpt-other",
    transcript: () => undefined,
    prepare: async () => ({ body: "body", branch: "run-W1-T1-1", baselineFiles: [], commitBodies: [],
      task: { id: "W1-T1", title: "t", files: [] } }),
    attempt: async (trial, request, _prepared, judge) => {
      spawned.push(`${trial.taskId}:${request.arm}`);
      await judge(async () => ({ dir: "/sealed", sha: "a".repeat(40) }), {
        provider: request.pin.provider, servedModel: request.pin.model, sessionId: "fresh", isError: false, apiError: false,
        continuation: request.arm === "B" ? { mode: "fresh-handoff", reason: "session-unavailable", from: "claude", to: "claude" } : undefined,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, tokenUsageState: "observed", notionalCostUsd: 0.1,
      });
    },
    shadow: async () => ({ verdict: "pass", criteria: criteria.map(c => ({ ...c, met: true })) }),
    log: () => {},
    runId: () => `run-${runs++}-${argvs.length}`,
  };
  const fire = () => runFixLineageCadence({ stateDir: dir, replay: (argv, onStopped) => { argvs.push(argv); return fixLineageReplayCommand(argv, { ...ports, onStopped }); } });
  return { argvs, spawned, ports, fire };
}

/** A finished case with the given arm verdicts, as an earlier fire left it. */
const finished = (key: string, verdicts: Partial<Record<"A" | "B", "pass" | "fail">>, costs = { A: 0.5, B: 2 }): Row[] => [
  ...(["A", "B"] as const).map(arm => ({ step: "fix.lineage_replay", run_id: `r-${key}`, case_key: key, arm,
    shadow_verdict: verdicts[arm], skipped_reason: null, arm_head_sha: "a".repeat(40), fixer_provider: "claude",
    tokens: { input: arm === "A" ? 100 : 300, output: 0, cacheRead: 0, cacheCreation: 0 }, notional_cost_usd: costs[arm],
    wall_ms: arm === "A" ? 10 : 30 })),
  { step: "fix.lineage_replay.case", run_id: `r-${key}`, case_key: key },
];

function proposals(dir: string): Proposal[] {
  let current: Proposal[] = [];
  updateProposalRegistry(join(dir, "inbox-proposals.json"), rows => { current = rows; return null; });
  return current;
}

test("fix-lineage cadence: a fire replays the recent failed-review cases with no case row, newest first", async () => {
  await withTempDir("t16370", async dir => {
    // W1-T1's review is the oldest although its fix landed last, so it is replayed last; W1-T2 already has its case row.
    seed(dir, [...failedCase("W1-T3", 30), ...failedCase("W1-T2", 20), ...failedCase("W1-T1", 10, 50)]);
    const f = cadence(dir);
    seed(dir, [{ step: "fix.lineage_replay.case", run_id: "earlier",
      case_key: JSON.stringify(["https://github.com/example/project/pull/2", "f".repeat(40), "W1-T2"]) }]);
    assert.deepEqual(await f.fire(), { status: "measured", pendingCases: 2,
      sample: { waitingCases: 0, tooOldCases: 0, startedCases: 2, fullSets: 0, buildNotReadCases: 0 }, mintedProposalIds: [], supersededProposalIds: [] });
    assert.deepEqual(f.spawned, ["W1-T3:A", "W1-T3:B", "W1-T3:D", "W1-T1:A", "W1-T1:B", "W1-T1:D"]);
    assert.deepEqual((await caseRows(dir)).slice(1).map(row => row.task_id), ["W1-T3", "W1-T1"]);
  });
});

/** A case whose arms an earlier fire settled: `C` is skipped for `cReason`, or graded when it is absent. */
const settledCase = (key: string, cReason?: string): Row[] => [
  ...(["A", "B", "C", "D"] as const).map(arm => {
    const skipped_reason = arm === "C" ? cReason ?? null : null;
    return { step: "fix.lineage_replay", run_id: `r-${key}`, case_key: key, arm, skipped_reason,
      arm_attempted: skipped_reason === null, shadow_verdict: skipped_reason === null ? "pass" : null };
  }),
  { step: "fix.lineage_replay.case", run_id: `r-${key}`, case_key: key },
];

test("W1-T19364 criterion 1: a run takes three recent cases, partly run ones first and then the newest", async () => {
  await withTempDir("t19364", async dir => {
    const old = failedCase("W1-T9", -8 * 24 * 60);
    seed(dir, [...old, ...[1, 2, 3, 4, 5].flatMap(n => failedCase(`W1-T${n}`, n * 10))]);
    // The oldest recent case already paid for arm A.
    const key = JSON.stringify(["https://github.com/example/project/pull/1", "f".repeat(40), "W1-T1"]);
    seed(dir, [{ step: "fix.lineage_replay", run_id: "earlier", case_key: key, arm: "A", skipped_reason: null, arm_attempted: true,
      headroom_short: false, shadow_verdict: "pass" }]);
    const f = cadence(dir);
    const first = await f.fire();
    assert.deepEqual((await caseRows(dir)).map(row => row.task_id), ["W1-T1", "W1-T5", "W1-T4"]);
    assert.deepEqual(f.spawned.slice(0, 2), ["W1-T1:B", "W1-T1:D"], "the arm already paid for is kept");
    assert.deepEqual([first.pendingCases, first.sample], [5, { waitingCases: 2, tooOldCases: 1, startedCases: 3, fullSets: 0, buildNotReadCases: 0 }]);
    const second = await f.fire();
    assert.deepEqual((await caseRows(dir)).slice(3).map(row => row.task_id), ["W1-T3", "W1-T2"]);
    assert.deepEqual(second.sample, { waitingCases: 0, tooOldCases: 1, startedCases: 5, fullSets: 0, buildNotReadCases: 0 });
    assert.equal((await f.fire()).pendingCases, 0, "a case older than the window is never replayed");
    assert.equal(f.argvs.length, 2);
  });
});

test("W1-T19364: a case that needs no worker takes no place in the run", async () => {
  await withTempDir("t19364", async dir => {
    const bare = [6, 7, 8].flatMap(n => failedCase(`W1-T${n}`, n * 10).map(row => row.step === "review.posted" ? { ...row, decision_verdict: null } : row));
    seed(dir, [...failedCase("W1-T1", 10), ...bare]);
    const f = cadence(dir);
    await f.fire();
    assert.deepEqual((await caseRows(dir)).map(row => row.task_id), ["W1-T8", "W1-T7", "W1-T6", "W1-T1"]);
    assert.deepEqual(f.spawned, ["W1-T1:A", "W1-T1:B", "W1-T1:D"]);
  });
});

test("W1-T19364 criterion 2: the replay stops at 120 full sets, and starts no case after 180", async () => {
  await withTempDir("t19364", async dir => {
    // 118 full sets, two of them as full as a Codex build allows, and one that lacks arm C for another reason.
    for (let i = 0; i < 118; i++) seed(dir, settledCase(`k${i}`, i < 2 ? "builder-provider-is-not-claude" : undefined));
    seed(dir, settledCase("short", "builder-transcript-absent"));
    seed(dir, [1, 2, 3].flatMap(n => failedCase(`W1-T${n}`, n * 10)));
    const f = cadence(dir);
    f.ports.transcript = () => "/transcript";
    const session = (row: Row) => row.step === "implement.done" ? { ...row, session_id: "s" } : row;
    const readRows = f.ports.readRows;
    f.ports.readRows = async steps => (await readRows(steps)).map(session);
    f.ports.attempt = async (trial, request, _prepared, judge) => {
      f.spawned.push(`${trial.taskId}:${request.arm}`);
      await judge(async () => ({ dir: "/sealed", sha: "a".repeat(40) }), {
        provider: request.pin.provider, servedModel: request.pin.model, sessionId: "fresh", isError: false, apiError: false,
        continuation: request.arm === "B" ? { mode: "fresh-handoff", reason: "session-unavailable", from: "claude", to: "claude" }
          : request.arm === "C" ? { mode: "resumed", reason: "same-provider", from: "claude", to: "claude" } : undefined,
        tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, tokenUsageState: "observed", notionalCostUsd: 0.1,
      });
    };
    const last = await f.fire();
    assert.deepEqual([...new Set(f.spawned.map(name => name.split(":")[0]))], ["W1-T3", "W1-T2"], "the 120th full set ends the run");
    assert.deepEqual(last.sample, { waitingCases: 1, tooOldCases: 0, startedCases: 121, fullSets: 120, buildNotReadCases: 0 });
    assert.equal((await f.fire()).pendingCases, 0);
    assert.equal(f.argvs.length, 1);
  });
  await withTempDir("t19364", async dir => {
    for (let i = 0; i < 179; i++) seed(dir, settledCase(`k${i}`, "builder-transcript-absent"));
    seed(dir, [1, 2].flatMap(n => failedCase(`W1-T${n}`, n * 10)));
    const f = cadence(dir);
    const last = await f.fire();
    assert.deepEqual([...new Set(f.spawned.map(name => name.split(":")[0]))], ["W1-T2"]);
    assert.deepEqual(last.sample, { waitingCases: 1, tooOldCases: 0, startedCases: 180, fullSets: 0, buildNotReadCases: 0 });
    assert.equal((await f.fire()).pendingCases, 0);
  });
});

test("fix-lineage cadence: a case skipped for headroom is replayed on the next fire", async () => {
  await withTempDir("t16370", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const short = cadence(dir, { claude: 99, codex: 10 });
    assert.equal((await short.fire()).pendingCases, 1);
    assert.deepEqual(short.spawned, [], "claude fixes or reviews every arm");
    assert.deepEqual(await caseRows(dir), []);
    const next = cadence(dir);
    assert.equal((await next.fire()).pendingCases, 1);
    assert.deepEqual(next.spawned, ["W1-T1:A", "W1-T1:B", "W1-T1:D"]);
    assert.equal((await caseRows(dir)).length, 1);
  });
});

test("fix-lineage cadence: a partly run case finishes only its held arms, under the same run id", async () => {
  await withTempDir("t16370", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const short = cadence(dir, { claude: 10, codex: 99 });
    await short.fire();
    assert.deepEqual(short.spawned, ["W1-T1:A", "W1-T1:B"]);
    const next = cadence(dir);
    await next.fire();
    assert.deepEqual(next.spawned, ["W1-T1:D"], "the arms already paid for are not run again");
    const [done] = await caseRows(dir);
    assert.deepEqual(done?.arms_run, ["A", "B", "D"]);
    assert.deepEqual(done?.skipped_arms, { C: "builder-transcript-absent" });
    assert.deepEqual([...new Set((await read(dir, "fix.lineage_replay")).map(row => row.run_id))], [done?.run_id]);
  });
});

test("fix-lineage cadence: a provider's usage refusal holds the case for the next fire", async () => {
  await withTempDir("t16370", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const f = cadence(dir);
    f.ports.attempt = async (_trial, request, _prepared, judge) => judge(null, {
      provider: request.pin.provider, sessionId: "fresh", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      isError: true, apiError: false,
      usageRefusal: { reason: "weekly limit" } as never,
    });
    await f.fire();
    assert.deepEqual(await caseRows(dir), []);
    assert.equal((await read(dir, "fix.lineage_replay")).filter(row => row.headroom_short === true).length, 3);
  });
});

/** What `spawnWorker` returns for a start that a fleet PAUSE refuses. */
const pausedReceipt = { notStarted: "fleet-hold" as const, spawnWithheld: { control: "PAUSE" as const, detail: "PAUSE requested: container recycle" },
  sessionId: "", isError: false, apiError: false, tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };

test("W1-T19443 criterion 1: a repair refused before it began leaves its case free, and the replay stops there", async () => {
  await withTempDir("t19443", async dir => {
    seed(dir, [...failedCase("W1-T1", 10), ...failedCase("W1-T2", 20)]);
    const paused = cadence(dir);
    const attempt = paused.ports.attempt;
    const asked: string[] = [];
    // The hold begins after the first arm of the newest case was paid for.
    paused.ports.attempt = async (trial, request, prepared, judge) => {
      asked.push(`${trial.taskId}:${request.arm}`);
      return request.arm === "A" ? attempt(trial, request, prepared, judge) : judge(null, pausedReceipt);
    };
    const first = await paused.fire();
    assert.deepEqual(asked, ["W1-T2:A", "W1-T2:B"], "no other arm or case is tried against the same hold");
    assert.equal(first.status, "refused");
    assert.match(first.refusedReason ?? "", /no worker may start: /);
    assert.deepEqual([first.pendingCases, first.sample?.waitingCases, first.sample?.startedCases], [2, 2, 1]);
    assert.deepEqual(await caseRows(dir), []);
    const [a, b] = await read(dir, "fix.lineage_replay");
    assert.deepEqual([a?.arm_attempted, a?.not_started, a?.shadow_verdict], [true, null, "pass"]);
    assert.deepEqual([b?.arm_attempted, b?.not_started, b?.skipped_reason, b?.notional_cost_usd], [false,
      "fleet-hold: PAUSE requested: container recycle", "fix-worker-not-started: fleet-hold: PAUSE requested: container recycle", null]);
    const next = cadence(dir);
    const second = await next.fire();
    assert.deepEqual(next.spawned, ["W1-T2:B", "W1-T2:D", "W1-T1:A", "W1-T1:B", "W1-T1:D"], "the paid arm is kept");
    assert.deepEqual([second.status, second.sample?.waitingCases, second.sample?.startedCases], ["measured", 0, 2]);
  });
});

test("W1-T19443 criterion 2: a hold is read before each arm and case, so a held fleet starts and reads nothing", async () => {
  await withTempDir("t19443", async dir => {
    seed(dir, [...failedCase("W1-T1", 10), ...failedCase("W1-T2", 20)]);
    const held = cadence(dir);
    held.ports.startHold = () => "PAUSE requested: container recycle";
    held.ports.prepare = async () => assert.fail("a held fleet reads no pull request");
    const result = await held.fire();
    assert.deepEqual([result.status, held.spawned, await read(dir, "fix.lineage_replay", "fix.lineage_replay.held")], ["refused", [], []]);
    assert.match(result.refusedReason ?? "", /PAUSE requested: container recycle/, "the run's row names the hold");
    // The hold begins while arm A runs: A still gets its verdict, and nothing starts after it.
    const later = cadence(dir);
    later.ports.startHold = () => later.spawned.length > 0 ? "PAUSE requested: container recycle" : undefined;
    assert.match((await later.fire()).refusedReason ?? "", /PAUSE requested: container recycle/);
    assert.deepEqual(later.spawned, ["W1-T2:A"]);
    assert.deepEqual((await read(dir, "fix.lineage_replay")).map(row => [row.arm, row.shadow_verdict]), [["A", "pass"]]);
    assert.deepEqual((await read(dir, "fix.lineage_replay.held")).map(row => row.arms_run), [["A"]]);
    // The same holds for a hand run by date.
    const byHand = cadence(dir);
    byHand.ports.startHold = () => "STOP requested";
    assert.equal(await fixLineageReplayCommand(["--since", "2026-01-01", "--confirm-spend"], byHand.ports), 3);
    assert.deepEqual(byHand.spawned, []);
  });
});

test("W1-T19443 criterion 3: cases used up by refused repairs before the rows said so are free again", async () => {
  await withTempDir("t19443", async dir => {
    const keyOf = (n: number) => JSON.stringify([`https://github.com/example/project/pull/${n}`, "f".repeat(40), `W1-T${n}`]);
    // Rows as core wrote them on 2026-12-27: `reasons` for A, B, C and D, then the case row.
    const old = (n: number, reasons: readonly (string | null)[], usage: string | null): Row[] => [
      ...reasons.map((skipped_reason, i) => ({ step: "fix.lineage_replay", run_id: `r${n}`, case_key: keyOf(n), arm: "ABCD"[i], skipped_reason,
        headroom_short: false, arm_attempted: skipped_reason === null || skipped_reason === "fix-worker-incomplete", token_usage_state: usage,
        shadow_verdict: skipped_reason === null ? "pass" : null })),
      { step: "fix.lineage_replay.case", run_id: `r${n}`, case_key: keyOf(n) }];
    const refused = "fix-worker-incomplete", codexBuilt = "builder-provider-is-not-claude";
    seed(dir, [...[1, 2, 3].flatMap(n => failedCase(`W1-T${n}`, n * 10)), ...old(1, [refused, refused, codexBuilt, refused], null),
      // A worker that ran and failed states its usage, so its case stays finished.
      ...old(2, [refused, null, codexBuilt, null], "observed"),
      ...old(3, [null, null, codexBuilt, "other-lab-fix-model-unavailable"], null)]);
    const before = fixLineageSample(await sampleRead(dir), NOW);
    assert.deepEqual([before.cases.map(trial => trial.taskId), before.startedCases], [["W1-T3", "W1-T1"], 2]);
    const f = cadence(dir);
    const result = await f.fire();
    assert.deepEqual(f.spawned, ["W1-T3:D", "W1-T1:A", "W1-T1:B", "W1-T1:D"], "a settled arm is not run again");
    assert.deepEqual([result.sample?.waitingCases, result.sample?.startedCases, result.sample?.fullSets], [0, 3, 2]);
    assert.equal((await f.fire()).pendingCases, 0, "a case is freed once");
  });
});

test("W1-T19443: a lab with no headroom to name a model holds the case, and one with no model settles the arm", async () => {
  await withTempDir("t19443", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const short = cadence(dir, { claude: 10, codex: 99 });
    short.ports.otherModel = async () => undefined;
    await short.fire();
    assert.deepEqual(await caseRows(dir), []);
    const none = cadence(dir);
    none.ports.otherModel = async () => undefined;
    await none.fire();
    assert.equal(((await caseRows(dir))[0]?.skipped_arms as Row).D, "other-lab-fix-model-unavailable");
    assert.equal((await none.fire()).pendingCases, 0);
  });
});

test("W1-T19493 criterion 2: a repair that can't be saved keeps its usage, and the run stops after that one worker and says why", async () => {
  await withTempDir("t19493", async dir => {
    seed(dir, [...failedCase("W1-T1", 10), ...failedCase("W1-T2", 20)]);
    const f = cadence(dir);
    const attempt = f.ports.attempt;
    f.ports.attempt = (trial, request, prepared, judge) => attempt(trial, request, prepared, (_save, receipt) =>
      judge(async () => { throw new Error("git add failed"); }, receipt));
    const result = await f.fire();
    assert.deepEqual(f.spawned, ["W1-T2:A"], "neither the case's next arm nor the next case is paid for");
    const [row] = await read(dir, "fix.lineage_replay");
    assert.deepEqual([row?.skipped_reason, row?.token_usage_state, row?.notional_cost_usd, (row?.tokens as Row).input],
      ["fix-not-saved: git add failed", "observed", 0.1, 1]);
    assert.deepEqual([result.status, result.refusedReason],
      ["refused", "the replay stopped because a repair could not be saved: git add failed; a later run goes on"]);
    f.ports.attempt = attempt;
    await f.fire();
    assert.equal(f.spawned[1], "W1-T1:A", "the finished case does not come first again");
  });
});

test("W1-T19493 criterion 3: a run stops after a case whose repairs all ended without a verdict", async () => {
  await withTempDir("t19493", async dir => {
    seed(dir, [...failedCase("W1-T1", 10), ...failedCase("W1-T2", 20)]);
    const f = cadence(dir);
    const shadow = f.ports.shadow;
    f.ports.shadow = async () => { throw new Error("no verdict"); };
    assert.equal((await f.fire()).refusedReason, "the replay stopped because no repair of W1-T2 got a verdict; a later run goes on");
    assert.deepEqual(f.spawned, ["W1-T2:A", "W1-T2:B", "W1-T2:D"], "every arm of the case is tried, the next case is not");
    // One verdict in the case is enough to go on.
    let graded = 0;
    f.ports.shadow = async (...args) => { if (graded++ > 0) throw new Error("no verdict"); return shadow(...args); };
    assert.equal((await f.fire()).status, "measured");
  });
});

test("fix-lineage cadence: a case with a case row is never replayed again", async () => {
  await withTempDir("t16370", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const f = cadence(dir);
    await f.fire();
    const spawned = [...f.spawned];
    assert.equal((await f.fire()).pendingCases, 0);
    assert.equal(f.argvs.length, 1, "the entry is not run with nothing pending");
    assert.equal(await fixLineageReplayCommand(["--since", "1970-01-01", "--confirm-spend"], f.ports), 0);
    assert.equal(await fixLineageReplayCommand(["--sample", "--since", "1970-01-01", "--confirm-spend"], f.ports), 2);
    assert.deepEqual(f.spawned, spawned, "a hand run does not replay it either");
    assert.equal((await caseRows(dir)).length, 1);
  });
});

test("fix-lineage cadence: a significant arm pair mints one proposal naming its counts, p-value and costs", async () => {
  await withTempDir("t16370", async dir => {
    // Five discordant pairs give p=0.0625, which files nothing; the sixth gives p=0.03125.
    for (let i = 0; i < 5; i++) seed(dir, finished(`k${i}`, { A: "pass", B: "fail" }));
    seed(dir, finished("same", { A: "pass", B: "pass" }));
    assert.deepEqual((await cadence(dir).fire()).mintedProposalIds, []);
    seed(dir, finished("k5", { A: "pass", B: "fail" }));
    assert.deepEqual((await cadence(dir).fire()).mintedProposalIds, ["fix-lineage:A-over-B"]);
    const [proposal, ...others] = proposals(dir);
    assert.deepEqual(others, []);
    assert.match(proposal!.summary, /A alone passed 6, B alone passed 0, of 7; exact McNemar p=0\.03125/);
    assert.match(proposal!.summary, /arm A median tokens 100, notional USD 0\.5, wall ms 10; arm B median tokens 300, notional USD 2, wall ms 30/);
    // The proposal's ledger row is sent by a declared producer, so every reader that groups by sender can name it.
    const filed = await read(dir, "fix.lineage_replay.proposal");
    assert.deepEqual(filed.map(row => [row.proposal_id, resolveProducerIdentity(String(row.task_id)).displayName]),
      [["fix-lineage:A-over-B", "Measurement Cadence"]]);
    // More cases under the same winner: the one open proposal restates its counts, p-value and medians.
    for (let i = 0; i < 8; i++) seed(dir, finished(`more${i}`, { A: "pass", B: "fail" }, { A: 0.7, B: 3 }));
    const grown = await cadence(dir).fire();
    assert.deepEqual([grown.status, grown.mintedProposalIds, grown.supersededProposalIds], ["measured", [], []]);
    const [restated, ...extra] = proposals(dir);
    assert.deepEqual(extra, []);
    assert.equal(restated!.id, "fix-lineage:A-over-B");
    assert.deepEqual(restated!.evidenceAnchors, proposal!.evidenceAnchors);
    assert.match(restated!.summary, /A alone passed 14, B alone passed 0, of 15; exact McNemar p=0\.0001220703125\. /);
    assert.match(restated!.summary, /arm A median tokens 100, notional USD 0\.7, wall ms 10; arm B median tokens 300, notional USD 3, wall ms 30/);
    assert.equal((await read(dir, "fix.lineage_replay.proposal")).length, 1, "a restated proposal is not a new filing");
  });
});

test("fix-lineage cadence: an open proposal says when its readout is no longer significant", async () => {
  await withTempDir("t16370", async dir => {
    for (let i = 0; i < 6; i++) seed(dir, finished(`k${i}`, { A: "pass", B: "fail" }));
    await cadence(dir).fire();
    assert.doesNotMatch(proposals(dir)[0]!.summary, /no longer below/);
    // B now leads 7 to 6, which is not significant: no direction is filed, and the open one shows the numbers.
    for (let i = 0; i < 7; i++) seed(dir, finished(`r${i}`, { A: "fail", B: "pass" }));
    const faded = await cadence(dir).fire();
    assert.deepEqual([faded.status, faded.mintedProposalIds, faded.supersededProposalIds], ["measured", [], []]);
    assert.deepEqual(proposals(dir).map(p => p.id), ["fix-lineage:A-over-B"]);
    assert.match(proposals(dir)[0]!.summary, /A alone passed 6, B alone passed 7, of 13; exact McNemar p=1, no longer below 0\.05\./);
  });
});

test("fix-lineage cadence: an unchanged readout mints nothing and a reversed one supersedes the proposal", async () => {
  await withTempDir("t16370", async dir => {
    for (let i = 0; i < 6; i++) seed(dir, finished(`k${i}`, { A: "pass", B: "fail" }));
    const f = cadence(dir);
    await f.fire();
    const unchanged = await f.fire();
    assert.deepEqual([unchanged.mintedProposalIds, unchanged.supersededProposalIds], [[], []]);
    assert.equal(proposals(dir).length, 1);
    for (let i = 0; i < 25; i++) seed(dir, finished(`r${i}`, { A: "fail", B: "pass" }));
    const reversed = await f.fire();
    assert.deepEqual(reversed.mintedProposalIds, ["fix-lineage:B-over-A"]);
    assert.deepEqual(reversed.supersededProposalIds, ["fix-lineage:A-over-B"]);
    assert.deepEqual(proposals(dir).map(p => p.id), ["fix-lineage:B-over-A"]);
    assert.match(proposals(dir)[0]!.summary, /Supersedes fix-lineage:A-over-B\./);
    const superseding = proposals(dir);
    await f.fire();
    assert.deepEqual(proposals(dir), superseding, "an unchanged readout leaves the superseding proposal as it was");
    // Retired by the operator: the same direction is not filed again.
    updateProposalRegistry(join(dir, "inbox-proposals.json"), () => []);
    assert.deepEqual(proposals(dir), []);
    assert.deepEqual((await f.fire()).mintedProposalIds, []);
    seed(dir, finished("later", { A: "fail", B: "pass" }));
    assert.deepEqual((await f.fire()).mintedProposalIds, []);
    assert.deepEqual(proposals(dir), [], "new cases under the same winner do not bring a retired proposal back");
  });
});

test("fix-lineage cadence: no fix-lane routing input reads a fix.lineage_replay row", async () => {
  await withTempDir("t16370", async dir => {
    seed(dir, [...failedCase("W1-T1", 10), { step: "fix.dispatch", task_id: "W1-T1", ts: at(10), round_id: "r1", mode: "ci-log" }]);
    const learner = async () => {
      clearFixRoutingEvidenceCache();
      return readFixRoutingRows(dir, NOW);
    };
    const before = await learner();
    await cadence(dir).fire();
    for (let i = 0; i < 6; i++) seed(dir, finished(`k${i}`, { A: "pass", B: "fail" }));
    await cadence(dir).fire();
    assert.equal((await read(dir, "fix.lineage_replay", "fix.lineage_replay.case")).length > 0, true, "rows were written");
    const after = await learner();
    assert.deepEqual(after.filter(row => String(row.step).startsWith("fix.lineage_replay")), []);
    assert.deepEqual(fixArmEvidence(after, NOW), fixArmEvidence(before, NOW));
  });
});

test("fix-lineage cadence: a failed or thrown replay is named on the result and never thrown", async () => {
  await withTempDir("t16370", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const exited = await runFixLineageCadence({ stateDir: dir, replay: () => 2 });
    assert.deepEqual([exited.status, exited.pendingCases], ["refused", 1]);
    assert.match(exited.refusedReason ?? "", /exited 2/);
    const thrown = await runFixLineageCadence({ stateDir: dir, replay: () => { throw new Error("ledger full"); } });
    assert.deepEqual([thrown.status, thrown.refusedReason, thrown.pendingCases], ["refused", "ledger full", 1]);
  });
});

/** A measurement run in `dir` whose report is complete, and the state file the daemon reads its result from. */
function childRun(dir: string) {
  const runId = `MEASUREMENT-CADENCE-CHILD-${Date.now() - 1}`;
  const statePath = join(dir, "measurement-cadence-child.json");
  // The daemon records the start before the child runs; without it the start is read after the report's own time.
  writeFileSync(statePath, JSON.stringify({ runId, pid: process.pid, attempt: 1, startedAt: new Date().toISOString(), status: "running" }));
  const measure = () => measurementCadenceChildMain(statePath, runId, async () => {
    noteMeasurementCadencePhase("spend_per_merged");
    return { knowledge: { status: "measured" } } as unknown as MeasurementCadenceRunResult;
  });
  return { runId, statePath, measure, state: () => JSON.parse(readFileSync(statePath, "utf8")) as { status: string; result?: { knowledge?: unknown } } };
}

test("W1-T19365 criterion 1: the run's result is recorded before the replay starts, and a replay that dies leaves it", async () => {
  const { recordFixLineageReplay } = await import("#src/lib/measurement-cadence.js");
  await withTempDir("t19365", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const run = childRun(dir);
    const seen: unknown[] = [];
    assert.equal(await run.measure(), 0);
    const code = await recordFixLineageReplay(run.runId, () => ({ stateDir: dir, replay: () => {
      seen.push(run.state().status, run.state().result?.knowledge);
      throw new Error("the replay died");
    } }));
    assert.deepEqual(seen, ["done", { status: "measured" }]);
    assert.equal(code, 0);
    assert.equal(run.state().status, "done");
    assert.deepEqual((await readMeasurementCadenceCompletions(dir)).map(completion => completion.runId), [run.runId]);
    assert.equal(await recordFixLineageReplay(run.runId, () => { throw new Error("no config"); }), 0);
  });
});

test("W1-T19365 criterion 2: the replay writes its own row, and a second replay starts nothing while one works", async () => {
  const { recordFixLineageReplay } = await import("#src/lib/measurement-cadence.js");
  await withTempDir("t19365", async dir => {
    seed(dir, failedCase("W1-T1", 10));
    const f = cadence(dir);
    let replays = 0;
    const ports = { stateDir: dir, replay: (argv: string[]) => { replays++; return fixLineageReplayCommand(argv, f.ports); } };
    const working = acquireDrainLock(join(dir, "fix-lineage-replay.lock"));
    assert.equal(await recordFixLineageReplay("second", () => ports), 0);
    assert.deepEqual([replays, f.spawned], [0, []]);
    working.release();
    assert.equal(await recordFixLineageReplay("third", () => ports), 0);
    assert.equal(await recordFixLineageReplay("fourth", () => ports), 0, "the lock is given back");
    const rows = await read(dir, "fix.lineage_replay.run");
    assert.deepEqual(rows.map(row => [row.run_id, row.status, row.pending_cases]), [["second", "refused", 0], ["third", "measured", 1], ["fourth", "measured", 0]]);
    assert.equal(rows[0]!.refused_reason, `another replay is working (pid ${process.pid})`);
    assert.deepEqual(rows[1]!.sample, { waitingCases: 0, tooOldCases: 0, startedCases: 1, fullSets: 0, buildNotReadCases: 0 });
    assert.equal(typeof rows[1]!.duration_ms, "number");
    assert.deepEqual([replays, f.spawned], [1, ["W1-T1:A", "W1-T1:B", "W1-T1:D"]]);
  });
});

/** Points `$HOME` at a config whose root is under `dir`, for the duration of the test. */
function homeConfig(t: TestContext, dir: string): Config {
  const config = { claudeBin: "/bin/true", root: join(dir, "root") } as Config;
  const file = join(dir, ...FIXTURE_CONFIG_PATH_SEGMENTS);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(config));
  const home = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => { process.env.HOME = home; });
  return config;
}

async function waitForReplay<T>(readValue: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 45_000;
  do {
    const value = await readValue();
    if (value !== undefined) return value;
    await delay(25);
  } while (Date.now() < deadline);
  assert.fail("timed out waiting for replay");
}

async function withRunningReplay(t: TestContext, check: (run: ReturnType<typeof childRun>, state: string, interrupt: () => void) => Promise<void>) {
  await withTempDir("t19886", async dir => {
    const config = homeConfig(t, dir);
    const state = join(config.root, "state");
    mkdirSync(state, { recursive: true });
    seed(state, failedCase("W1-T1", 10));
    const run = childRun(state);
    const marker = join(state, "replay-pid");
    const release = join(state, "release-replay");
    const preload = join(dir, "ports.mjs");
    // Keep both entry modes real. Replace only the fleet-dependent measurement hooks and replay input.
    writeFileSync(preload, `
      import { existsSync, writeFileSync } from "node:fs";
      import { registerHooks } from "node:module";
      import { setTimeout as delay } from "node:timers/promises";
      import { noteMeasurementCadencePhase } from ${JSON.stringify(import.meta.resolve("#src/lib/measurement-cadence.js").replace(/\.js$/, ".ts"))};
      registerHooks({ resolve(specifier, context, nextResolve) {
        if (specifier === "./run-task.js") return { url: import.meta.url, shortCircuit: true };
        return nextResolve(specifier, context);
      } });
      export const buildMeasurementCadenceDaemonHooks = () => ({ runMeasurementCadence: async () => {
        noteMeasurementCadencePhase("spend_per_merged");
        return { knowledge: { status: "measured" } };
      } });
      export const fixLineageProductionInput = () => ({ readRows: async () => {
        const signal = AbortSignal.timeout(20_000);
        writeFileSync(${JSON.stringify(marker)}, String(process.pid));
        while (!existsSync(${JSON.stringify(release)})) await delay(25, undefined, { signal });
        return [];
      } });
    `);
    const child = spawn(process.execPath, ["--import", "tsx", "--import", preload,
      join(REPO_ROOT, "src/measurement-cadence-child.ts"), MEASUREMENT_CADENCE_CHILD_FLAG, run.statePath, run.runId], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: dir, GH_APP_ID: "",
        [MEASUREMENT_CADENCE_CHILD_CONFIG_ENV]: JSON.stringify(config) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
    const exited = once(child, "exit");
    let replayPid: number | undefined;
    try {
      replayPid = await waitForReplay(() => {
        assert.ok(child.exitCode === null || child.exitCode === 0, stderr);
        const pid = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : 0;
        return pid > 0 ? pid : undefined;
      });
      assert.notEqual(replayPid, child.pid, "the replay must have its own process");
      const exit = await Promise.race([exited, delay(10_000, [null, "timeout"], { ref: false })]);
      assert.deepEqual(exit, [0, null], `measurement exits while replay is blocked: ${stderr}`);
      assert.equal(run.state().status, "done");
      process.kill(replayPid, 0);
      await check(run, state, () => {
        assert.equal(process.kill(replayPid!, "SIGKILL"), true);
        replayPid = undefined;
      });
      replayPid = undefined;
    } finally {
      if (replayPid !== undefined && replayPid !== child.pid && !existsSync(release)) process.kill(replayPid, "SIGKILL");
      child.kill();
      await exited;
      child.stderr.destroy();
    }
  });
}

test("W1-T19886 criterion 1: measurement child records its fire result while fix-lineage replay is still running", async t => {
  await withRunningReplay(t, async (run, state) => {
    assert.deepEqual(run.state().result?.knowledge, { status: "measured" });
    assert.deepEqual(await read(state, "fix.lineage_replay.run"), []);
    writeFileSync(join(state, "release-replay"), "");
    const replay = await waitForReplay(async () => (await read(state, "fix.lineage_replay.run"))[0]);
    assert.deepEqual([replay.run_id, replay.status, replay.pending_cases], [run.runId, "measured", 1]);
  });
});

test("W1-T19886 criterion 2: an interrupted detached replay leaves the completed measurement report available", async t => {
  await withRunningReplay(t, async (run, state, interrupt) => {
    interrupt();
    assert.deepEqual(run.state().result?.knowledge, { status: "measured" });
    assert.deepEqual((await readMeasurementCadenceCompletions(state)).map(completion => completion.runId), [run.runId]);
    assert.deepEqual(await read(state, "fix.lineage_replay.run"), []);
  });
});

test("fix-lineage cadence: a failed detached replay launch reports its error", async () => {
  const { launchFixLineageReplay } = await import("#src/measurement-cadence-child.js");
  let diagnostic = "";
  await launchFixLineageReplay("run-test", (() => { throw new Error("spawn refused"); }) as typeof spawn, message => {
    diagnostic += message;
  });
  assert.equal(diagnostic, "fix-lineage replay did not start: Error: spawn refused\n");
});

test("fix-lineage cadence: the child's production ports run the replay verb and refuse another root", async t => {
  const { fixLineageCadencePorts } = await import("#src/measurement-cadence-child.js");
  await withTempDir("t16370", async dir => {
    const config = homeConfig(t, dir);
    const state = join(config.root, "state");
    mkdirSync(state, { recursive: true });
    // A review with no recorded criteria: the real verb records the case and starts no worker and no GitHub read.
    const [builder, review, fix] = failedCase("W1-T1", 10);
    seed(state, [builder!, { ...review, decision_verdict: null }, fix!]);
    const elsewhere = { ...config, root: join(dir, "other") };
    mkdirSync(join(elsewhere.root, "state"), { recursive: true });
    seed(join(elsewhere.root, "state"), failedCase("W1-T2", 10));
    const refused = await runFixLineageCadence(fixLineageCadencePorts(elsewhere));
    assert.match(refused.refusedReason ?? "", /not the cadence's root/);
    const result = await runFixLineageCadence(fixLineageCadencePorts(undefined));
    assert.deepEqual([result.status, result.pendingCases], ["measured", 1]);
    const [done] = await caseRows(state);
    assert.deepEqual(done?.skipped_arms, Object.fromEntries(["A", "B", "C", "D"].map(arm => [arm, "failed-review-criteria-unavailable"])));
    // The real verb reads the fleet's own PAUSE file.
    seed(state, failedCase("W1-T4", 30));
    writeFileSync(join(state, "PAUSE"), JSON.stringify({ reason: "container recycle", requestedAt: new Date(NOW).toISOString() }));
    const paused = await runFixLineageCadence(fixLineageCadencePorts(undefined));
    assert.match(paused.refusedReason ?? "", /no worker may start: PAUSE.*container recycle/);
    assert.equal((await caseRows(state)).length, 1);
    // A broken $HOME config under a daemon-named one is named on the result, never thrown past the other measurements.
    writeFileSync(join(dir, ...FIXTURE_CONFIG_PATH_SEGMENTS), "{");
    seed(state, failedCase("W1-T3", 20));
    const broken = await runFixLineageCadence(fixLineageCadencePorts(config));
    assert.deepEqual([broken.status, broken.pendingCases], ["refused", 2]);
  });
});

/** Writes `rows` as the ledger archive cut `daysAgo` days ago, and names its file. */
function archive(dir: string, daysAgo: number, rows: readonly Row[]): string {
  const file = join(dir, `ledger.${new Date(NOW - daysAgo * 86_400_000).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`);
  writeFileSync(file, gzipSync(rows.map(row => `${JSON.stringify({ run_id: "seed", ...row })}\n`).join("")));
  // A whole second, so `garble` can put the same time back.
  utimesSync(file, 1_700_000_000, 1_700_000_000);
  return file;
}
/** Other bytes of the same length and time: a read that opens the file fails, one that does not cannot tell. */
function garble(file: string): void {
  const { size, atime, mtime } = statSync(file);
  writeFileSync(file, Buffer.alloc(size, "x"));
  utimesSync(file, atime, mtime);
}
const sampleRead = (dir: string) => readFixLineageLedger(dir, FIX_LINEAGE_REPLAY_STEPS, fixLineageInputsSince(NOW));
/** Two cases finished before the input window and one started inside it, in three archives, and a waiting case. */
function replayedHistory(dir: string): { early: string; late: string } {
  const day = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
  const early = archive(dir, 14.8, ["old-1", "old-2"].flatMap(key => settledCase(key, "builder-provider-is-not-claude"))
    .map(row => ({ task_id: "seed", ...row, ts: day(14.9), arm_attempted: row.step === "fix.lineage_replay" && row.arm !== "C" })));
  const late = archive(dir, 2.5, [{ step: "fix.lineage_replay", task_id: "seed", ts: day(2.6), run_id: "r-new", case_key: "new", arm: "A",
    arm_attempted: true, skipped_reason: null, shadow_verdict: "pass" }]);
  archive(dir, 2, failedCase("W1-T1", 10));
  return { early, late };
}

test("W1-T19396 criterion 1: archives merged during a read cost the replay no row, and none is read twice", async () => {
  await withTempDir("t19396", async dir => {
    const parts = [[1.9, "W1-T1"], [1.8, "W1-T2"], [1.7, "W1-T3"]].map(([days, task], i) => archive(dir, days as number, failedCase(task as string, i * 10)));
    const reading = sampleRead(dir);
    // The read has listed its files. Compaction now merges the last two into one and takes the originals away.
    const merged = Buffer.concat(parts.slice(1).map(file => gunzipSync(readFileSync(file))));
    writeFileSync(join(dir, `ledger.${new Date(NOW - 1.6 * 86_400_000).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`), gzipSync(merged));
    for (const file of parts.slice(1)) rmSync(file);
    const rows = await reading;
    assert.deepEqual(rows.map(row => `${row.task_id}:${row.step}`), ["W1-T1", "W1-T2", "W1-T3"]
      .flatMap(task => ["implement.done", "review.posted", "fix.done"].map(step => `${task}:${step}`)));
  });
});

test("W1-T19396 criterion 2: the replay's totals equal a full read's, and lost or damaged kept rows are read again", async () => {
  await withTempDir("t19396", async dir => {
    const { early } = replayedHistory(dir);
    const full = fixLineageSample(await read(dir, ...FIX_LINEAGE_REPLAY_STEPS), NOW);
    assert.deepEqual([full.fullSets, full.startedCases, full.recent], [2, 3, 1]);
    assert.deepEqual(fixLineageSample(await sampleRead(dir), NOW), full);
    const kept = join(dir, "cache", "rotation-digests", "fix-lineage-rows");
    const files = readdirSync(kept).map(name => join(kept, name));
    assert.equal(files.length, 3);
    for (const file of files) writeFileSync(file, readFileSync(file, "utf8").replaceAll("old-1", "old-2"));
    assert.deepEqual(fixLineageSample(await sampleRead(dir), NOW), full, "a changed line is not believed");
    rmSync(kept, { recursive: true });
    assert.deepEqual(fixLineageSample(await sampleRead(dir), NOW), full, "missing kept rows are read again");
    // With neither the kept rows nor a readable archive, the read refuses: it never counts from zero.
    rmSync(kept, { recursive: true });
    garble(early);
    await assert.rejects(sampleRead(dir), /unread ledger source\(s\): .*ndjson\.gz/);
  });
});

test("W1-T19396 criterion 3: a run opens no archive older than it needs, and a later read opens none again", async () => {
  await withTempDir("t19396", async dir => {
    const { early, late } = replayedHistory(dir);
    // A fixed day, before the first day the replay reads its own rows from: "90 days ago" passes that day in March 2027.
    garble(archive(dir, (NOW - Date.parse("2026-09-28T00:00:00.000Z")) / 86_400_000, failedCase("W1-T9", 0)));
    const first = await sampleRead(dir);
    for (const file of [early, late]) garble(file);
    assert.deepEqual(await sampleRead(dir), first);
    await assert.rejects(readFixLineageLedger(dir, FIX_LINEAGE_REPLAY_STEPS), /unread ledger source/, "a hand run still reads the whole ledger");
  });
});

test("W1-T19396 criterion 4: a case whose build is older than the read is skipped and counted under its own reason", async () => {
  await withTempDir("t19396", async dir => {
    const [builder, ...rest] = failedCase("W1-T1", 10);
    archive(dir, 20, [{ ...builder!, ts: new Date(NOW - 21 * 86_400_000).toISOString() }]);
    seed(dir, [...rest, ...failedCase("W1-T2", 5)]);
    const f = cadence(dir);
    const result = await f.fire();
    assert.deepEqual(f.spawned, ["W1-T2:A", "W1-T2:B", "W1-T2:D"]);
    assert.deepEqual(result.sample, { waitingCases: 0, tooOldCases: 0, startedCases: 1, fullSets: 0, buildNotReadCases: 1 });
    const [skipped] = await caseRows(dir);
    assert.deepEqual([skipped?.task_id, skipped?.skipped_arms],
      ["W1-T1", Object.fromEntries(["A", "B", "C", "D"].map(arm => [arm, "build-row-not-read"]))]);
  });
});
