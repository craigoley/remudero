/**
 * The second safety judge was asked for as "opus" on Codex and on cash. Codex has no model of that name and cash may not run it, so
 * nothing ever started, each stop held its pull request, and only a log line said so (first seen 2026-12-27). The tests before this
 * one faked the whole start. These go through the real router and the real adapters; only the model's process and its HTTP reply
 * are faked.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { escalateAsync } from "#src/lib/escalate.js";
import { loadMounts, mountsPath, subscriptionOnlyModel } from "#src/lib/mounts.js";
import type { Plan } from "#src/lib/plan.js";
import { newRiskStopCheckLane, RISK_STOP_RETRY_MS } from "#src/lib/risk-stop-check.js";
import { modelCompany, secondOpinionCalls, type StandingRiskStop } from "#src/lib/risk-stop-second-opinion.js";
import { ProviderCapacityBlockedError, spawnCodexWorker, spawnOpenWeightWorker } from "#src/lib/worker-provider.js";
import { spawnWorker, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { standingRiskStopSettler } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const AT = Date.parse("2026-12-27T05:00:00Z");
const HEAD = "1".padEnd(40, "a");
const NOT_REAL = `STOP_CHECK ${JSON.stringify({ answers: [{ finding: 1, real: false, why: "the caller stops it" }] })}`;
const STOP: StandingRiskStop = { prNumber: 1, prUrl: "https://github.com/craigoley/remudero/pull/1", key: "craigoley/remudero#1", headSha: HEAD,
  findings: ["the retry never ends"], taskId: "W1-T500", stoppedBy: "claude-haiku-5-5", dropAsked: false };

/** A Codex child that answers `text`, or says that the turn failed. */
function codexChild(text: string | undefined) {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout, stderr: new PassThrough() });
  setImmediate(() => {
    const events = [{ type: "thread.started", thread_id: "t" }, { type: "turn.started" }, ...(text === undefined
      ? [{ type: "turn.failed", error: { message: "usage limit reached" } }]
      : [{ type: "item.completed", item: { type: "agent_message", text } }, { type: "turn.completed", usage: { input_tokens: 3, output_tokens: 2 } }])];
    stdout.end(events.map((event) => `${JSON.stringify(event)}\n`).join(""));
    setImmediate(() => child.emit("exit", text === undefined ? 1 : 0));
  });
  return child;
}

function settler(t: TestContext, enabled: readonly ("claude" | "codex" | "cash")[], over: { codex?: string; spawn?: typeof spawnWorker; escalate?: () => Promise<string> } = {}) {
  const root = ownedFixtureDir(t, "second-judge-start-").dir;
  const config = { root, installRoot: REPO_ROOT, claudeBin: "/unused/claude", dailyCapUsd: 25,
    workerProviders: { enabled: [...enabled], codexBin: "/bin/sh", codexHome: join(root, "codex-home"), cashEndpoint: "https://cash.example.test/" } } as unknown as Config;
  const seen = { codex: [] as string[], cash: [] as string[], rows: [] as Row[], alerts: [] as Row[] };
  const lane = newRiskStopCheckLane();
  const real = (args: SpawnWorkerArgs): Promise<WorkerResult> => spawnWorker({ ...args, config, egress: { mode: "off" },
    containment: { spawn: (({ args: argv }: { args: string[] }) => {
      seen.codex.push(argv[argv.indexOf("--model") + 1]!);
      return { process: codexChild(over.codex), pid: 31_337 };
    }) as never, teardown: () => {} },
    providerRouting: { now: () => AT, writeStatus: () => {}, spawnCodex: spawnCodexWorker,
      spawnOpenWeight: (cash, workerConfig, selection) => spawnOpenWeightWorker({ ...cash, env: { RMD_OPENWEIGHT_API_KEY: "test-only-key" }, clock: fixedClock(AT),
        fetchImpl: async () => {
          seen.cash.push(selection!.model!);
          return new Response(JSON.stringify({ id: "c", model: selection!.model, choices: [{ message: { content: NOT_REAL }, finish_reason: "stop" }],
            usage: { prompt_tokens: 20, completion_tokens: 5 } }), { status: 200 });
        } }, workerConfig, selection) } });
  const settle = async (at = AT): Promise<void> => {
    standingRiskStopSettler(config, { tasks: [], byId: new Map() } as unknown as Plan, join(root, "state", "ledger.ndjson"), "SWEEP-1",
      (step, extra) => { seen.rows.push({ step, ...extra }); }, {
        lane, clock: fixedClock(at), spawn: over.spawn ?? (real as typeof spawnWorker), github: async () => [{ filename: "src/a.ts", additions: 1, deletions: 0, patch: "@@ -1 +1 @@\n+retry();" }],
        ports: { main: { commit: async () => HEAD, read: async () => new Map() } },
        escalate: (async (issue: Row) => {
          seen.alerts.push(issue);
          return over.escalate === undefined ? "https://x.test/1" : over.escalate();
        }) as unknown as typeof escalateAsync,
      })(STOP, { readNotes: () => [], appendNote: () => true, close: async () => ({ closed: true }) });
    await lane.flight;
  };
  const lifted = (): unknown[] => seen.rows.filter((row) => row.step === "risk_judge.decision").map((row) => [row.action, row.decided_by]);
  const model = (): unknown => seen.rows.find((row) => row.step === "risk_judge.stop_checked")?.judge_model;
  return { ...seen, settle, lifted, model };
}

test("the second judge starts on Codex with the model table's own first model", async (t) => {
  const s = settler(t, ["claude", "codex", "cash"], { codex: NOT_REAL });
  await s.settle();
  const table = loadMounts(mountsPath(REPO_ROOT));
  const first = table.capabilities!.codex.frontier!.high![0];
  assert.deepEqual([s.codex, s.cash, s.model(), s.lifted()], [[first], [], first, [["proceed", "second_opinion"]]]);
});

test("the second judge starts on cash when Codex cannot serve it, on a model that cash may run", async (t) => {
  const table = loadMounts(mountsPath(REPO_ROOT)).capabilities!;
  // Not enabled here, and enabled but out of its limit: both go on to cash.
  for (const enabled of [["claude", "cash"], ["claude", "codex", "cash"]] as const) {
    const s = settler(t, enabled);
    await s.settle();
    assert.equal(s.cash.length, 1);
    assert.deepEqual([subscriptionOnlyModel(table, s.cash[0]), modelCompany(s.cash[0]!)], [false, "openai"]);
    assert.deepEqual([s.model(), s.lifted()], [s.cash[0], [["proceed", "second_opinion"]]]);
    assert.equal(s.codex.length, enabled.length === 2 ? 0 : table.codex.frontier!.high!.length, "each Codex model of the row is tried first");
  }
});

test("a second judge that cannot be started is reported once, after the second try", async (t) => {
  const s = settler(t, ["claude"], {});
  await s.settle();
  assert.deepEqual(s.alerts, [], "one try may be a passing fault");
  for (const later of [2, 4, 6]) await s.settle(AT + later * RISK_STOP_RETRY_MS);
  assert.equal(s.alerts.length, 1);
  assert.match(String((s.alerts as Row[])[0]!.detail), /codex [^;]*is not enabled[\s\S]*cash [^;]*is not enabled[\s\S]*craigoley\/remudero#1/);
  assert.deepEqual(s.lifted(), [], "the stop still holds");

  let filed = 0;
  const unfiled = settler(t, ["claude"], { escalate: async () => { if (++filed === 1) throw new Error("GitHub is down"); return "https://x.test/1"; } });
  for (const later of [0, 2, 4, 6]) await unfiled.settle(AT + later * RISK_STOP_RETRY_MS);
  assert.equal(filed, 2, "a report that was not filed is filed on the next try");
});

test("a second judge that only waits for room is not reported", async (t) => {
  for (const reply of [async () => { throw new ProviderCapacityBlockedError([]); }, async () => ({ notStarted: "daemon retired", text: "" }), async () => ({ isError: true, stderr: "usage limit reached", text: "" })]) {
    const s = settler(t, ["claude", "codex", "cash"], { spawn: reply as unknown as typeof spawnWorker });
    for (const later of [0, 2, 4]) await s.settle(AT + later * RISK_STOP_RETRY_MS);
    assert.deepEqual([s.alerts, s.lifted()], [[], []]);
  }
});

test("a table that names no model for the mount leaves no start to try", () => {
  const mount = { model: "opus", effort: "high" };
  assert.deepEqual(secondOpinionCalls("claude-haiku-5-5", mount, undefined), []);
  const table = { ladder: { frontier: 1 }, claude: { opus: "frontier" }, codex: { frontier: { low: ["gpt-6.2-sol"] } } };
  assert.deepEqual(secondOpinionCalls("claude-haiku-5-5", mount, table), []);
});
