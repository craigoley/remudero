import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { startPostedPassLane, type LightPassScope } from "#src/lib/daemon.js";
import type { RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
// The namespace form, so this suite still loads, and reddens on behaviour, against a source without the new entry.
import * as sweep from "#test/helpers/sweep-test.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

const NOW = Date.parse("2026-12-26T17:20:00Z");
const LOW: RiskJudgeVerdict = { verdict: "low", confidence: 0.98, reasons: ["a contained change"] };
const HIGH: RiskJudgeVerdict = { verdict: "high", confidence: 0.95, reasons: ["widens a merge gate"] };
const headOf = (n: number): string => String(n).padEnd(40, "a");
const urlOf = (n: number): string => `https://github.com/craigoley/remudero/pull/${n}`;
const turns = async (n = 50): Promise<void> => { for (let i = 0; i < n; i++) await flush(); };

const greenPr = (n: number): OpenPrView => ({
  prNumber: n, prUrl: urlOf(n), taskId: `W1-T${n}`, reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0,
  lastActivityAt: "2026-12-26T17:00:00Z", headSha: headOf(n), autoMergeArmed: false,
});

/** What a run that opened its pull request and handed it over leaves in the ledger, with the review that passed it. */
const handedOff = (n: number): Array<Record<string, unknown>> => [
  { ts: "2026-12-26T16:50:00.000Z", run_id: `RUN-${n}`, task_id: `W1-T${n}`, step: "verdict", verdict: "handed_off", pr_url: urlOf(n),
    reason: "pr_open_yield", head_sha: headOf(n) },
  { ts: "2026-12-26T17:10:00.000Z", run_id: `REVIEW-${n}`, task_id: `W1-T${n}`, step: "review.posted", pr_url: urlOf(n), head_sha: headOf(n),
    capped: false, plan_only: false },
];

/** A sweep whose judge is the real one with only the model call held back, reaching its judgments through the pool it keeps for its ledger. */
function world(t: TestContext, numbers: number[], ledgerPath?: string) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}risk-go-ahead-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = numbers.flatMap(handedOff);
  const armed: number[] = [];
  const answers = new Map<number, { rule: (verdict: RiskJudgeVerdict) => void; fail: (error: Error) => void }>();
  const deps: SweepDeps = {
    arm: (pr) => { armed.push(pr.prNumber); }, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    ledgerPath: ledgerPath ?? join(dir, "ledger.ndjson"), runId: "SWEEP-GO-AHEAD", now: () => NOW, readLedger: () => lines,
    log: (step, extra = {}) => { lines.push({ ts: "2026-12-26T17:20:00.000Z", run_id: "SWEEP-GO-AHEAD", step, ...extra }); },
    judgeHandedOffHead: sweep.riskJudgeHandedOffHead((pr) => ({
      input: { change: { description: pr.prUrl }, gatesState: {}, planContext: { taskId: pr.taskId } },
      orchestrator: {
        judge: () => new Promise<RiskJudgeVerdict>((rule, fail) => { answers.set(pr.prNumber, { rule, fail }); }),
        escalate: () => "https://github.com/craigoley/remudero/issues/1",
        log: (step, extra) => { lines.push({ ts: "2026-12-26T17:20:30.000Z", run_id: "SWEEP-GO-AHEAD", step, ...extra }); },
      },
    })),
  };
  return { deps, armed, answers, prs: numbers.map(greenPr) };
}

function watchGoAheads(ledgerPath: string, onPass: (headSha: string) => void): () => void {
  const watch = (sweep as Record<string, unknown>).watchRiskGoAheads;
  assert.equal(typeof watch, "function", "the sweep reports the heads its risk judge lets go");
  return (watch as (ledgerPath: string, onPass: (headSha: string) => void) => () => void)(ledgerPath, onPass);
}

test("W1-T19205 criterion 1: a pull request the risk judge lets go is merged by a pass of its own while another pass still runs", async (t) => {
  const w = world(t, [101, 102]);
  const lane = startPostedPassLane({
    watchPostedPasses: (onPass) => watchGoAheads(w.deps.ledgerPath, onPass),
    sweepLight: async (scope) => { await runSweep(w.prs.filter((pr) => pr.headSha === scope?.postedHead), w.deps); },
  }, () => undefined, () => {});
  const first = await runSweep(w.prs, w.deps);
  assert.deepEqual(first.actions.map((action) => action.acted), [false, false], "both wait for the judge");
  w.answers.get(101)!.rule(LOW);
  await turns();
  await lane.settled();
  assert.deepEqual(w.armed, [101], "no later pass was needed, and the pull request still being judged was left alone");
  lane.stop();
  w.answers.get(102)!.rule(LOW);
  await turns();
  assert.deepEqual(w.armed, [101], "a stopped lane hears of no more go-aheads");
});

test("W1-T19205 criterion 2: a stop, a failed judge, a closed pull request and another fleet's ledger start no merge pass", async (t) => {
  const w = world(t, [201, 202]);
  const closing = world(t, [203], w.deps.ledgerPath);
  const other = world(t, [204]);
  const heard: string[] = [];
  const unwatch = watchGoAheads(w.deps.ledgerPath, (headSha) => { heard.push(headSha); });
  t.after(unwatch);
  await runSweep(closing.prs, closing.deps);
  await runSweep([], closing.deps); // 203 has closed
  closing.answers.get(203)!.rule(LOW);
  await runSweep(other.prs, other.deps); // the cap of two counts every ledger, so each world is asked in turn
  other.answers.get(204)!.rule(LOW);
  await turns();
  await runSweep(w.prs, w.deps);
  w.answers.get(201)!.rule(HIGH);
  w.answers.get(202)!.fail(new Error("judge process exited 1"));
  await turns();
  assert.deepEqual(heard, []);
  await runSweep(w.prs, w.deps); // 202 is asked again
  w.answers.get(202)!.rule(LOW);
  await turns();
  assert.deepEqual(heard, [headOf(202)], "the control: the same watch hears a go-ahead");
});

test("W1-T19205 criterion 3: the daemon gives its merge lane the go-aheads of its own sweep", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}risk-go-ahead-daemon-`));
  mkdirSync(join(root, "state"));
  writeFileSync(join(root, "state", "ledger.ndjson"), "");
  const plan = join(root, "tasks.yaml");
  writeFileSync(plan, "[]\n");
  const before = { SIGINT: process.listeners("SIGINT"), SIGTERM: process.listeners("SIGTERM") };
  t.after(async () => {
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      for (const listener of process.listeners(signal)) if (!before[signal].includes(listener)) process.removeListener(signal, listener);
    }
    await flush();
    rmSync(root, { recursive: true, force: true });
  });
  const w = world(t, [301, 302], join(root, "state", "ledger.ndjson"));
  const merged: Array<LightPassScope["postedHead"]> = [];
  const code = await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT,
    startGithubAppRefresh: () => ({ armed: false }), applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    buildSweepHook: () => async () => {}, buildSweepLightHook: () => async () => {},
    runDaemon: async (_plan, real) => {
      const lane = startPostedPassLane({ watchPostedPasses: real.watchPostedPasses, sweepLight: async (scope) => { merged.push(scope?.postedHead); } },
        () => undefined, () => {});
      await runSweep(w.prs, w.deps);
      w.answers.get(301)!.rule(LOW);
      await turns();
      await lane.settled();
      lane.stop();
      w.answers.get(302)!.rule(LOW);
      await turns();
      return { attempted: [], merged: [], stopReason: "stopped" as const, costUsd: 0, ticks: 0 };
    },
  });
  assert.equal(code, 0);
  assert.deepEqual(merged, [headOf(301)]);
});
