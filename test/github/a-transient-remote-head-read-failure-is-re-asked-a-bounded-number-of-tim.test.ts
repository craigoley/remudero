import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { branch, fixture, prUrl, sibling, source, taskId } from "#test/helpers/fix-preflight-round.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

async function round(t: TestContext, mode: "recover" | "moved" | "exhausted" | "hang" | "short-budget" | "denied" | "empty") {
  const fx = fixture(t);
  const origin = fx.repo.git("remote", "get-url", "origin");
  const writer = gitRepo({ scope: t, cloneFrom: fx.repo.dir });
  writer.git("checkout", "-q", branch);
  writer.git("remote", "set-url", "origin", origin);
  // Another operator's ordinary commit conflicts with the worker's repair of this same source.
  writeFileSync(join(writer.dir, source), 'export const stamp: string = "operator";\nexport const revision = 2;\n');
  writer.git("add", "--", source);
  writer.git("commit", "-qm", "fix(ci): concurrent repair");
  const moved = writer.git("rev-parse", "HEAD");
  const transport = join(fx.repo.dir, "state", "transport");
  const requestLog = join(transport, "requests");
  const helper = "state/transport/git-remote-retry-fixture";
  // Git runs this remote helper as a child. It emits the same stderr as an unavailable HTTP remote;
  // the stalled child also exercises the real wrapper's process-group deadline, without a network dependency.
  fx.write(helper, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
const log = ${JSON.stringify(requestLog)};
appendFileSync(log, Date.now() + "\\n");
if (${mode === "hang"} && readFileSync(log, "utf8").trim().split("\\n").length > 1) {
  setInterval(() => {}, 1000);
} else {
  process.stderr.write("fatal: unable to access 'https://remote.invalid/repo.git/': The requested URL returned error: ${mode === "denied" ? 403 : 503}\\n");
  process.exitCode = 128;
}
`);
  chmodSync(join(fx.repo.dir, helper), 0o755);
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushes: string[] = [];
  // No outcome waits for this many milliseconds: a loaded host must not spend the budget on the checkouts before the read.
  const endsBudget = mode === "hang" || mode === "short-budget";
  const budgetMs = endsBudget ? 61_000 : 120_000;
  let budgetSignal: AbortSignal | undefined;
  let budgetSignals = 0;
  let probeAborted: boolean | undefined;
  let retriesAtDeadline: number | undefined;
  const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
  const nativeNow = performance.now.bind(performance);
  const budgetEnd = new AbortController();
  let elapsedMs = 0;
  // The test ends the budget at the point it names: the clock the preflight reads passes the deadline, and the one
  // signal it made for that deadline aborts. The retry wait, the Git wrapper and its process group stay real.
  const endBudget = (): void => {
    elapsedMs = budgetMs;
    budgetEnd.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
  };
  const clockObserver = endsBudget ? t.mock.method(performance, "now", () => nativeNow() + elapsedMs) : undefined;
  const timeoutObserver = endsBudget
    ? t.mock.method(AbortSignal, "timeout", (ms: number) => {
      if (ms !== budgetMs) return nativeTimeout(ms);
      budgetSignals++;
      budgetSignal = budgetEnd.signal;
      budgetSignal.addEventListener("abort", () => {
        retriesAtDeadline = rows.filter(row => row.step === "fix.gate_read_retry").length;
      }, { once: true });
      return budgetSignal;
    }) : undefined;
  const requestCount = (): number => existsSync(requestLog) ? readFileSync(requestLog, "utf8").trim().split("\n").length : 0;
  let secondRead: NodeJS.Timeout | undefined;
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  const previousPath = process.env.PATH;
  let result;
  try {
    process.env.PATH = `${transport}:${previousPath ?? ""}`;
    result = await runFixRung({
      taskId, runId: "retry-head-read", task: { id: taskId, title: "repair the original check", files: [source] },
      prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount,
      settingsFile: join(fx.repo.dir, "settings.json"),
      config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
      budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review, fixPreflightBudgetMs: budgetMs,
      partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
      ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
      deps: {
        spawn: async () => {
          fx.writeSource("stored", 1);
          return { provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false,
            apiError: false, text: "REPORT:\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(ci): repair the original check",
            blocks: [], stderr: "", permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
            qualitySuspect: false, tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
            compactionEvents: [] } satisfies WorkerResult;
        },
        readLiveState: async () => ({ ok: true, state: "OPEN" }), fetchPrBody: async () => `Remudero-Task: ${taskId}`,
        readRemoteBranchHead: async () => fx.remoteHead(), readHeadShaForProvenance: () => fx.remoteHead(),
        push: async (_dir, ref, sha, lease) => {
          fx.repo.git("remote", "set-url", "origin", origin);
          if (mode === "empty") writer.git("push", "-q", "origin", `${fx.start}:refs/heads/${branch}`);
          assert.equal(lease, fx.start);
          fx.repo.git("push", "-q", `--force-with-lease=refs/heads/${ref}:${lease}`, "origin", `${sha}:refs/heads/${ref}`);
          pushes.push(sha!);
        },
        waitForCiGreen: async () => "green", runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
        log: (step, fields) => {
          rows.push({ step, ...fields });
          if (step === "fix.gate_read_error" && fields?.site === "rung.preflight") {
            probeAborted = budgetSignal?.aborted;
          }
          if (step === "fix.preflight_started") {
            if (mode === "empty") writer.git("push", "-q", "origin", "--delete", branch);
            else fx.repo.git("remote", "set-url", "origin", "retry-fixture::origin");
          }
          // The first retry wait has started once this row's caller resumes.
          if (step === "fix.gate_read_retry" && mode === "short-budget") setImmediate(endBudget);
          // The second read hangs once its own process has logged the request.
          if (step === "fix.gate_read_retry" && mode === "hang") secondRead ??= setInterval(() => {
            if (requestCount() < 2) return;
            clearInterval(secondRead);
            endBudget();
          }, 20);
          if (step === "fix.gate_read_retry" && (mode === "recover" || mode === "moved")) {
            if (mode === "moved") writer.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
            fx.repo.git("remote", "set-url", "origin", origin);
          }
        },
        say: () => {}, account: worker => worker,
      },
    }, { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) });
  } finally {
    clearInterval(secondRead);
    clockObserver?.mock.restore();
    timeoutObserver?.mock.restore();
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  }
  const done = rows.find(row => row.step === "fix.done");
  assert.ok(done?.commit_preflight, JSON.stringify(rows));
  assert.equal(fx.repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
  const retries = rows.filter(row => row.step === "fix.gate_read_retry");
  const errors = rows.filter(row => row.step === "fix.gate_read_error" && row.site === "rung.preflight");
  const requestTimes = existsSync(requestLog) ? readFileSync(requestLog, "utf8").trim().split("\n").map(Number) : [];
  return { result, preflight: done.commit_preflight as Record<string, unknown>, retries, errors,
    requests: requestTimes.length, requestTimes, pushes, moved, probeAborted, retriesAtDeadline, budgetSignals,
    budgetMs, remoteHead: fx.remoteHead() };
}

test("W1-T18640 criterion 1: a transient remote-head read failure is re-asked and a moved head is still detected", async t => {
  for (const mode of ["recover", "moved"] as const) {
    const run = await round(t, mode);
    assert.equal(run.requests, 1);
    assert.equal(run.retries.length, 1);
    assert.equal(run.retries[0].attempt, 2);
    assert.match(String(run.retries[0].reason), /503/);
    assert.equal(run.retries[0].read, "remote_head_reapply");
    assert.equal(run.retries[0].site, "rung.preflight");
    assert.equal(run.errors.length, 0);
    assert.equal(Object.hasOwn(run.preflight, "unread_head_reads"), false);
    if (mode === "moved") {
      assert.equal(run.result.outcome, "stood_down");
      assert.deepEqual([run.preflight.outcome, run.preflight.moved_head_sha, run.preflight.suites_ran], ["head-moved", run.moved, 0]);
      assert.equal(run.remoteHead, run.moved);
      assert.deepEqual(run.pushes, []);
    } else {
      assert.equal(run.result.outcome, "fixed");
      assert.equal(run.preflight.outcome, "passed");
      assert.deepEqual(run.pushes, [run.remoteHead]);
    }
  }
});

test("W1-T18640 criterion 2: a remote-head read that keeps failing is still reported unread and the round still continues", async t => {
  const run = await round(t, "exhausted");
  assert.equal(run.requests, 3);
  assert.deepEqual(run.retries.map(row => row.attempt), [2, 3]);
  assert.ok(run.requestTimes[1] - run.requestTimes[0] >= 1900);
  assert.ok(run.requestTimes[2] - run.requestTimes[1] >= 3900);
  assert.equal(run.errors.length, 1);
  assert.equal(run.errors[0].read, "remote_head_reapply");
  assert.match(String(run.errors[0].reason), /503/);
  assert.equal(run.preflight.unread_head_reads, 1);
  assert.deepEqual([run.result.outcome, run.preflight.outcome, run.preflight.suites], ["fixed", "passed", 1]);
  assert.deepEqual(run.pushes, [run.remoteHead]);
});

test("W1-T18640 criterion 3: a remote-head probe that outlives the affected-suite budget ends the preflight at the budget, retries included", { timeout: 120_000 }, async t => {
  for (const mode of ["hang", "short-budget"] as const) {
    const run = await round(t, mode);
    assert.equal(run.requests, mode === "hang" ? 2 : 1);
    assert.deepEqual(run.retries.map(row => row.attempt), [2]);
    assert.equal(run.preflight.outcome, "partial");
    assert.equal(run.preflight.reason, `affected-suite budget exhausted (${run.budgetMs}ms)`);
    assert.equal(run.preflight.first_left_to_ci, sibling);
    assert.equal(run.preflight.suites_ran, 0);
    assert.equal(run.errors.length, 1);
    assert.equal(run.preflight.unread_head_reads, 1);
    assert.equal(run.budgetSignals, 1, "retries share the original deadline");
    assert.equal(run.probeAborted, true, "the shared deadline expired before the probe became unread");
    assert.equal(run.retriesAtDeadline, 1, "the deadline interrupts the second read or the first retry wait");
    // A wait that runs past the deadline throws the budget error on its next read, rather than being cancelled.
    if (mode === "short-budget") assert.equal(run.errors[0].reason, "The operation was aborted");
    else assert.match(String(run.errors[0].reason), /abort|budget|stopped/i);
    assert.equal(run.result.outcome, "fixed");
    assert.deepEqual(run.pushes, [run.remoteHead]);
  }
});

test("a denied or empty remote-head answer is never retried", async t => {
  for (const mode of ["denied", "empty"] as const) {
    const run = await round(t, mode);
    assert.equal(run.requests, mode === "denied" ? 1 : 0);
    assert.deepEqual(run.retries, []);
    assert.equal(run.errors.length, 1);
    assert.match(String(run.errors[0].reason), mode === "denied" ? /403/ : /no readable head/);
    assert.equal(run.preflight.unread_head_reads, 1);
    assert.equal(run.preflight.outcome, "passed");
    assert.equal(run.result.outcome, "fixed");
  }
});
