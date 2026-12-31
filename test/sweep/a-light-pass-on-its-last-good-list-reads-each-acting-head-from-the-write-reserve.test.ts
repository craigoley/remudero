import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Worker } from "node:worker_threads";

import { systemClock } from "#src/lib/clock.js";
import {
  createInstallationBudget, createInstallationBudgetState, installationBudgetForThread,
} from "#src/lib/github-installation-budget.js";
import {
  configureGithubInstallationBudget, createGhCallPacer, DEFAULT_GH_PACE_FLOOR_FRACTION,
  GhPaceFloorStandDownError, ghJson, ghJsonAsync, withActTimeHeadReads,
} from "#src/lib/github-transport.js";
import { headReadOrStandDown } from "#src/lib/light-pass-open-pr-list.js";
import { checkRunsRestArgs, openPrsRestArgs } from "#src/lib/open-prs-rest.js";
import type { Plan } from "#src/lib/plan.js";
import type { OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { buildSweepLightHook, ghLiveStateAsync } from "#test/helpers/run-task-test.js";

const LIMIT = 15000;
const RESERVE_REMAINING = 1494;
const FLOOR = LIMIT * DEFAULT_GH_PACE_FLOOR_FRACTION;
const PLAN: Plan = { tasks: [], byId: new Map() };
const IDLE = { reviewOnly: false, scope: "idle" } as const;
const HEAD = "a".repeat(40);
let fixtureNumber = 0;
// A pass returns before its background refill reads the list again. Left to its own read, that refill spends the next
// fixture's budget or meets no `gh` stub, so each pass names the list its refill is served.
const refillViews = new AsyncLocalStorage<OpenPrView[]>();

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "act-time-reserve");
  const repo = `act-time-reserve-${++fixtureNumber}`;
  const prUrl = `https://github.com/o/${repo}/pull/1`;
  const endpoint = `repos/o/${repo}/pulls/1`;
  const reset = Math.floor(Date.now() / 1000) + 3600;
  const state = createInstallationBudgetState();
  const budget = createInstallationBudget({ clock: systemClock, consumers: 4, sharedState: state, maxWaitMs: 0 });
  const reading = (remaining: number) => ({ remaining, limit: LIMIT, reset, resource: "core" });
  const response = (body: unknown, remaining = RESERVE_REMAINING) =>
    `HTTP/2.0 200 OK\r\nx-ratelimit-remaining: ${remaining}\r\nx-ratelimit-limit: ${LIMIT}\r\nx-ratelimit-reset: ${reset}\r\nx-ratelimit-resource: core\r\n\r\n${JSON.stringify(body)}`;
  const touched = new Date(Date.now() - 86_400_000).toISOString();
  const pull = {
    number: 1, html_url: prUrl, state: "open", draft: false, title: "feat: reserve",
    body: "Remudero-Task: W1-T12888", updated_at: touched, created_at: touched,
    head: { sha: HEAD, ref: "run-W1-T12888-1", repo: { full_name: `o/${repo}` } }, mergeable_state: "clean",
  };
  const shim = ghShim([
    { when: "rate_limit", stdout: response({}) },
    { when: "state=open", stdout: response([pull], 12000) },
    { when: "/pulls/1/files", stdout: response([{ filename: "src/subject.ts" }], 12000) },
    { when: "check-runs", stdout: response({ check_runs: [{ id: 1, name: "ci-gate", status: "completed", conclusion: "success" }] }, 12000) },
    { when: "protection", stdout: JSON.stringify({ checks: [{ context: "ci-gate" }] }) },
    { when: "--jq .private", stdout: "true" },
    { when: "/status", stdout: response({ statuses: [] }, 12000) },
    { when: endpoint, stdout: response(pull) },
    { when: "", stdout: response([], 12000) },
  ], { parent: root });
  const env = {
    PATH: `${shim.dir}:${process.env.PATH}`, RMD_GH_CACHE_HOME: join(root, "gh-cache"),
    RMD_GH_TRANSPORT_FLOOR: "advisory", RMD_GH_SHARED_READ_GAP_MS: "0",
  };
  const previous = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  configureGithubInstallationBudget(budget);
  t.after(() => {
    configureGithubInstallationBudget(undefined);
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const pr: OpenPrView = {
    prNumber: 1, prUrl, taskId: "W1-T12888", headSha: HEAD, headRefName: pull.head.ref,
    lastActivityAt: touched, checksState: "green", reviewState: "none", unmetCriteria: [], priorStrikes: 0,
    autoMergeArmed: false, mergeState: "clean", changedFiles: ["src/subject.ts"],
  };
  const rows: Array<Record<string, unknown>> = [];
  const logs: Array<Record<string, unknown>> = [];
  const posted: string[] = [];
  const effects: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "T12888", readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, readLedgerUnion: () => ({ complete: true, lines: rows }),
    readActiveWorkerCount: () => 0, arm: () => assert.fail("unexpected arm"),
    postReview: (candidate) => { posted.push(candidate.headSha); },
    close: () => assert.fail("unexpected close"), dispatchFix: () => assert.fail("unexpected fix"),
    escalate: () => assert.fail("unexpected escalation"),
    readLiveState: (candidate, fresh) => ghLiveStateAsync(candidate.prUrl, fresh),
    rereadPrAtAct: async (candidate) => candidate, readMainTip: async () => "main-1",
  };
  const ports = {
    effects: () => effects,
    readCompare: async () => ({ ahead_by: 0, files: [] }),
    pacer: createGhCallPacer({ minGapMs: 0, rateLimitGapMs: 0, sleep: async () => {} }),
  };
  const hook = (served?: () => Promise<OpenPrView[]> | undefined) => {
    const pass = buildSweepLightHook("o", repo, { root } as never, effects.ledgerPath, "T12888", PLAN,
      (step, extra) => { logs.push({ step, ...extra }); }, undefined, () => false, () => PLAN,
      undefined, undefined, { ...ports,
        openPrViews: (_scope?: unknown, read?: "pass" | "refill") =>
          read === "refill" ? Promise.resolve(refillViews.getStore() ?? []) : served?.() });
    return (scope: typeof IDLE, refill: OpenPrView[] = []) => refillViews.run(refill, () => pass(scope));
  };
  return { budget, reading, response, shim, repo, endpoint, pull, pr, effects, rows, logs, posted, hook };
}

type Fixture = ReturnType<typeof fixture>;

async function prime(f: Fixture, hook: ReturnType<Fixture["hook"]>) {
  f.effects.continueReviewAdmissions = () => false;
  await hook(IDLE, [f.pr]);
  delete f.effects.continueReviewAdmissions;
  assert.deepEqual(f.posted, []);
  assert.equal(f.logs.some((row) => row.step === "sweep_light.views_fallback"), false);
}

function assertReview(f: Fixture) {
  assert.deepEqual(f.rows.filter((row) => row.step === "sweep.action_failed"), []);
  assert.deepEqual(f.posted, [HEAD], JSON.stringify({ rows: f.rows, logs: f.logs, calls: f.shim.calls() }));
  assert.ok(f.rows.some((row) => row.step === "sweep.review_admitted" && row.pr_number === 1));
  assert.ok(f.logs.some((row) => row.step === "sweep_light.views_fallback"));
}

test("W1-T12888 criterion 1: an eligible head on the last good list is read at the reserve and admitted", async (t) => {
  const f = fixture(t);
  let served = true;
  const hook = f.hook(() => served ? Promise.resolve([f.pr]) : undefined);
  await prime(f, hook);
  served = false;
  f.budget.record(f.reading(RESERVE_REMAINING));
  await hook(IDLE);
  assertReview(f);
});

test("W1-T12888 criterion 2: moved and unreadable heads on the last good list stand down", async (t) => {
  for (const outcome of ["moved", "http error", "missing sha", "floor"]) {
    await t.test(outcome, async (subtest) => {
      const f = fixture(subtest);
      let served = true;
      const hook = f.hook(() => served ? Promise.resolve([f.pr]) : undefined);
      await prime(f, hook);
      served = false;
      const before = f.shim.calls().length;
      const moved = "b".repeat(40);
      if (outcome === "moved") {
        f.shim.addRoute({ when: f.endpoint, stdout: f.response({ ...f.pull, head: { sha: moved } }) });
      } else if (outcome === "http error") {
        f.shim.addRoute({ when: f.endpoint, stderr: "gh: HTTP 500", exit: 1 });
      } else if (outcome === "missing sha") {
        f.shim.addRoute({ when: f.endpoint, stdout: f.response({ ...f.pull, head: {} }) });
      }
      f.budget.record(f.reading(outcome === "floor" ? FLOOR : RESERVE_REMAINING));
      await hook(IDLE);
      assert.deepEqual(f.posted, []);
      const rows = f.rows.filter((row) => row.pr_number === 1);
      if (outcome === "moved") {
        assert.ok(rows.some((row) => row.step === "sweep.head_moved" && row.live_head_sha === moved), JSON.stringify(rows));
      } else {
        assert.ok(rows.some((row) => row.step === "sweep.action_failed" && /unreadable/.test(String(row.error))), JSON.stringify(rows));
      }
      assert.equal(f.shim.calls().slice(before).filter((call) => call.includes(f.endpoint)).length, outcome === "floor" ? 0 : 1);
    });
  }
});

test("W1-T12888 criterion 3: ordinary list, tick, head and worker reads still stand down at the reserve", async (t) => {
  const f = fixture(t);
  f.budget.record(f.reading(RESERVE_REMAINING));
  const args = ["api", f.endpoint];
  const repoEndpoint = f.endpoint.split("/pulls/")[0];
  const scoped = withActTimeHeadReads(() => ghJsonAsync(args, undefined, undefined, { fresh: true }));
  await assert.rejects(ghJsonAsync(args, undefined, undefined, { fresh: true }), GhPaceFloorStandDownError);
  await assert.rejects(ghJsonAsync(openPrsRestArgs("o", f.repo)), GhPaceFloorStandDownError);
  await assert.rejects(ghJsonAsync(checkRunsRestArgs("o", f.repo, HEAD)), GhPaceFloorStandDownError);
  await assert.rejects(withActTimeHeadReads(() => ghJsonAsync(["api", `${repoEndpoint}/issues`])), GhPaceFloorStandDownError);
  await scoped;
  assert.deepEqual(f.shim.calls(), [`${args.join(" ")} -i`]);

  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    (async () => {
      const { register } = await import(workerData.tsx);
      register();
      const { ghJsonAsync, GhPaceFloorStandDownError } = await import(workerData.transport);
      try {
        await ghJsonAsync(workerData.args);
        parentPort.postMessage("read completed");
      } catch (error) {
        parentPort.postMessage(error instanceof GhPaceFloorStandDownError ? "stood down" : String(error));
      }
    })().catch(error => { throw error; });
  `, {
    eval: true,
    workerData: {
      args, tsx: import.meta.resolve("tsx/esm/api"),
      transport: import.meta.resolve("#src/lib/github-transport.js").replace(/\.js$/, ".ts"),
      input: { githubInstallationBudget: f.budget.threadInput() },
    },
  });
  try {
    assert.deepEqual(await once(worker, "message"), ["stood down"]);
  } finally {
    await worker.terminate();
  }
});

test("W1-T20315 criterion 1: a reclamation head read uses the act-time reserve scope", async (t) => {
  const f = fixture(t);
  f.budget.record(f.reading(RESERVE_REMAINING));
  await assert.rejects(ghJsonAsync(["api", f.endpoint], undefined, undefined, { fresh: true }), GhPaceFloorStandDownError);

  const read = headReadOrStandDown(f.effects.readLiveState);
  const live = await read(f.pr);
  assert.equal(live.ok, true);
  assert.equal(live.headSha, HEAD);
  assert.deepEqual(f.shim.calls(), [`api ${f.endpoint} -i`]);
});

test("W1-T20315 criterion 2: guarded reads force revalidation and stand down on unreadable heads", async (t) => {
  const f = fixture(t);
  f.budget.record(f.reading(RESERVE_REMAINING));
  f.shim.addRoute({ when: f.endpoint, stdout: f.response({ ...f.pull, head: {} }) });
  const read = headReadOrStandDown((pr, fresh) => {
    assert.equal(fresh, true);
    return ghLiveStateAsync(pr.prUrl, fresh);
  });

  await assert.rejects(async () => read(f.pr), /unreadable.*standing down/);
  await assert.rejects(async () => read(f.pr, true), /unreadable.*standing down/);
  const headCall = `api ${f.endpoint} -i`;
  assert.deepEqual(f.shim.calls(), [headCall, headCall]);
});

test("W1-T12888 criterion 4: reserve claims count on the shared budget and stop at the pacer floor", async (t) => {
  const f = fixture(t);
  const input = f.budget.threadInput();
  assert.ok(input);
  const peer = installationBudgetForThread(input, systemClock);
  f.budget.record(f.reading(FLOOR + 1));
  // An incomplete rate-limit response leaves the outstanding claim charged to the last reading.
  const args = ["api", f.endpoint];
  withActTimeHeadReads(() => ghJson(args, undefined, () => "{}"));
  const refused = peer.claimReserveRead(DEFAULT_GH_PACE_FLOOR_FRACTION);
  assert.ok(!refused.ok);
  assert.equal(refused.reason, "reserve");
  assert.equal(refused.reads, 1);
  f.shim.addRoute({ when: f.endpoint, stdout: f.response(f.pull, FLOOR) });
  f.budget.record(f.reading(FLOOR + 1));
  await withActTimeHeadReads(() => ghJsonAsync(args));
  assert.throws(() => withActTimeHeadReads(() => ghJson(args)), GhPaceFloorStandDownError);
  assert.equal(f.shim.calls().length, 1);
});

test("W1-T12888 criterion 5: the real list reader falls back at the reserve and the hook admits the review", async (t) => {
  const f = fixture(t);
  const hook = f.hook();
  await prime(f, hook);
  const isListRead = (call: string) => call.includes("pulls?state=open");
  assert.ok(f.shim.calls().some(isListRead));
  const before = f.shim.calls().length;
  await ghJsonAsync(["api", "rate_limit", "-i"]);
  assert.equal(f.budget.admit().ok, false);
  await hook(IDLE);
  assertReview(f);
  const secondPass = f.shim.calls().slice(before);
  assert.equal(secondPass.some(isListRead), false);
  assert.ok(secondPass.some((call) => call.includes(f.endpoint)));
});
