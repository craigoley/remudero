import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { duplexPair } from "node:stream";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { AnalyticsViewData } from "#src/lib/analytics-view.js";
import { createBoardSnapshotCache } from "#src/lib/board-snapshot-cache.js";
import { systemClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { ledgerLivePath } from "#src/lib/ledger-union.js";
import type { Plan } from "#src/lib/plan.js";
import { createReadModelWorker, runReadModelWorker, readModelSwitchesPath, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { readRepositoryFlowHistory, repositoryFlowHistoryPath } from "#src/lib/repository-flow-history.js";
import { createService } from "#src/lib/service.js";
import { runSweepLightPass, type SweepDeps } from "#src/lib/sweep.js";
import { buildReadModelViewRoutes } from "#src/lib/views.js";
import { buildSweepEffects } from "#src/run-task.js";
import { SPEC, violations } from "#test/helpers/openapi-strict.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

test("W1-T8707: default quality collection survives restore and named source failure", async t => {
  const { dir: root } = readModelFixtureDir(t, "repository-quality-wiring");
  const stateDir = join(root, "instance", "state");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  const repository = "fixture/repo";
  const ledgerPath = ledgerLivePath(stateDir);
  const now = systemClock.now();
  const at = new Date(now).toISOString();
  const board = createBoardSnapshotCache(root, "fixture", "repo");
  assert.equal(board.commitOpen!([], now), true);
  assert.equal(board.commitClosed([]), true);
  writeFileSync(ledgerPath, JSON.stringify({ ts: at, step: "daemon.tick" }) + "\n");
  const effects: Partial<SweepDeps> = buildSweepEffects({ owner: "fixture", repo: "repo", ledgerPath, runId: "SWEEP-quality",
    plan: { tasks: [], byId: new Map() } as unknown as Plan, log: () => {}, productionProgressJudge: true,
    config: { root, claudeBin: "/bin/true" } as Config });
  await runSweepLightPass([], { recordFlowBacklog: effects.recordFlowBacklog, ledgerPath, runId: "SWEEP-quality",
    listReadStartedAtMs: now, arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {} });
  const checksPath = repositoryFlowHistoryPath(stateDir, repository, "checks");
  mkdirSync(dirname(checksPath), { recursive: true });
  writeFileSync(checksPath, JSON.stringify({ version: 99, repository, rows: [] }));
  writeFileSync(readModelSwitchesPath(stateDir), JSON.stringify({ views: { analytics: "serve" } }));

  const instances = [{ name: "core", ledgerDir: stateDir, boardRoot: root, repo: repository }];
  const posted: ReadModelWorkerMessage[] = [];
  let onMessage: ((m: { type?: string }) => void) | undefined;
  onReadModelClose(t, () => onMessage?.({ type: "stop" }));
  runReadModelWorker({ on: (_event, run) => onMessage = run,
    postMessage: message => posted.push(message as ReadModelWorkerMessage), close() {} }, {
    kind: "remudero-read-model", stateDir, instances, tickMs: 20, signal: new SharedArrayBuffer(8),
    slowLane: { intervalMs: 60_000, dailyProgress: { stateDir, instances: [] } },
  });
  const latest = () => posted.findLast(message => message.type === "body" && message.entry.view === "analytics" &&
    (message.entry.body.data as AnalyticsViewData).instances[0]?.repositoryFlow !== undefined);
  const until = systemClock.now() + 20_000;
  while (!latest() && systemClock.now() < until) await delay(20);
  onMessage?.({ type: "stop" });
  const entry = latest();
  assert.ok(entry?.type === "body", JSON.stringify(posted.filter(message => message.type === "log")));
  const flow = (entry.entry.body.data as AnalyticsViewData).instances[0]!.repositoryFlow!;
  assert.equal(flow.sources.openObservedAt, at);
  assert.equal(flow.windows[0]!.repairLatency!.reason, "invalid_source");
  assert.equal(flow.windows[0]!.backlog!.days.at(-1)!.sample!.open, 0);
  assert.equal(flow.windows[0]!.efficiency!.deliveredPrs, 0);

  const historyPath = repositoryFlowHistoryPath(stateDir, repository, "backlog");
  rmSync(historyPath);
  const restarted = createReadModelWorker({ stateDir, instances });
  const server = createService({ tokens: { read: "r", write: "w" }, routes: buildReadModelViewRoutes({
    legacy: [], readModelViews: ["analytics"], readModel: restarted,
  }) });
  onReadModelClose(t, () => { server.closeAllConnections(); });
  for (let i = 0; i < 2; i++) {
    const [client, accepted] = duplexPair();
    server.emit("connection", accepted);
    onReadModelClose(t, () => { client.destroy(); accepted.destroy(); });
    const body = await new Promise<{ data: AnalyticsViewData }>((resolve, reject) => {
      const req = request({ createConnection: () => client, path: "/v1/views/analytics",
        headers: { authorization: "Bearer r" } }, res => {
        const chunks: Buffer[] = [];
        res.on("data", chunk => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          try {
            assert.equal(res.statusCode, 200);
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (error) { reject(error); }
        });
        res.on("error", reject);
      });
      req.on("error", reject);
      req.end();
    });
    assert.deepEqual(violations(body, SPEC.components.schemas.AnalyticsView!), []);
    assert.deepEqual(body.data.instances[0]!.repositoryFlow, flow);
    assert.equal(body.data.coverage.counted, 1);
  }
});

test("the existing sweep check reader retains only complete exact-head observations", async t => {
  const { dir: root } = readModelFixtureDir(t, "repository-quality-checks");
  const ledgerPath = ledgerLivePath(root);
  const now = systemClock.now() - 5_000;
  const iso = (ms: number) => new Date(now + ms).toISOString();
  const prUrl = "https://github.com/fixture/repo/pull/1";
  const oldHead = "a".repeat(40), newHead = "b".repeat(40);
  let head = oldHead, complete = true, observed = now + 200;
  const effects: Partial<SweepDeps> = buildSweepEffects({ owner: "fixture", repo: "repo", ledgerPath, runId: "SWEEP-quality",
    plan: { tasks: [], byId: new Map() } as unknown as Plan, log: () => {}, productionProgressJudge: true,
    config: { root, claudeBin: "/bin/true" } as Config, nowMsImpl: () => observed,
    readJsonImpl: async ([, endpoint]) => {
      if (endpoint === "repos/fixture/repo/pulls/1") return { number: 1, state: "open", head: { sha: head }, base: { ref: "main" } };
      if (endpoint.endsWith("/protection/required_status_checks")) return { contexts: ["test"], checks: [] };
      if (endpoint.includes("/rules/branches/")) return [[]];
      if (endpoint.includes("/statuses?")) return [[]];
      if (endpoint.includes("/check-runs?")) return [{ total_count: complete ? 1 : 2, check_runs: [
        { id: 1, head_sha: head, name: "test", status: "completed", conclusion: head === oldHead ? "failure" : "success",
          completed_at: head === oldHead ? iso(100) : iso(300) },
      ] }];
      assert.fail(`unexpected REST read ${endpoint}`);
    },
  });
  const observe = () => effects.readRequiredCheckCompletions!({ prNumber: 1, prUrl, headSha: head, reviewState: "none",
    checksState: "red", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false, lastActivityAt: iso(0) }, true);
  const read = () => readRepositoryFlowHistory(root, "fixture/repo").checks;
  assert.deepEqual(await observe(), [{ name: "test", completedAt: iso(100) }]);
  const failed = read();
  assert.ok(failed.ok);
  assert.equal(failed.value.rows[0]!.required.failed, 1);
  head = newHead;
  complete = false;
  observed = now + 400;
  assert.deepEqual(await observe(), [{ name: "test", completedAt: iso(300) }], "the existing hold reader still sees the completion");
  const partial = read();
  assert.ok(partial.ok);
  assert.equal(partial.value.rows.at(-1)!.greenAt, null, "partial pages cannot certify recovery");
  complete = true;
  observed = now + 500;
  await observe();
  const recovered = read();
  assert.ok(recovered.ok);
  assert.equal(recovered.value.rows.at(-1)!.head, newHead);
  assert.equal(recovered.value.rows.at(-1)!.greenAt, iso(300));
});
