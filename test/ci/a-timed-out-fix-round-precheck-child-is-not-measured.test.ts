import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { LoopBoundedChildTimeout } from "#src/lib/loop-bounded-child.js";
import { checkFixCensusSnapshot, checkFixCensusSnapshotAsync, spawnCensusChild } from "#src/run-task.js";
import { finishJudgedRun } from "#test/helpers/judged-pool-run.js";

// W1-T10332 (operator ruling 2026-10-21): a census child its own bound kills is "not measured", named by that child,
// and never refuses the round's commit; a child that ran and failed still refuses, naming itself.
const reach = "test/the-affected-suite-reach-ratchet.test.ts";
const passed = { status: 0, signal: null, stdout: "TAP version 13\n1..1\n# tests 1\n# pass 1\n# fail 0\n", stderr: "" };
// spawnSync's own shape for a child killed by its `timeout`: ETIMEDOUT beside the SIGTERM it sent.
const killedByBound = { status: null, signal: "SIGTERM", stdout: "", stderr: "",
  error: Object.assign(new Error("spawnSync node ETIMEDOUT"), { code: "ETIMEDOUT" }) };
const failedSuite = { status: 1, signal: null, stdout: "TAP version 13\n1..1\n# tests 1\n# pass 0\n# fail 1\n", stderr: "" };

type Event = { step: string; data?: Record<string, unknown> };
// A child that writes more than the refusal's 4,000-character tail to stderr, then outlives any budget below.
const noisySleeper = `process.stderr.write("x".repeat(5000)); setTimeout(() => {}, 30_000);`;

test("a census child stopped by its own time bound says so, where an outside SIGTERM stays a bare signal", async () => {
  const bounded = await spawnCensusChild(process.execPath, ["-e", noisySleeper], { encoding: "utf8", timeout: 300 });
  assert.equal(bounded.status, null);
  assert.equal(bounded.signal, "SIGTERM");
  assert.ok(bounded.error instanceof LoopBoundedChildTimeout, "the bound's kill keeps its named error beside the signal, as spawnSync's ETIMEDOUT does");
  assert.equal(bounded.error.budgetMs, 300);
  assert.match(bounded.error.message, /stopped by SIGTERM at its 300ms loop-available budget$/);
  assert.equal(bounded.stderr.length, 5000, "the child's output stays on stderr, not inside the error's text");

  const outside = await spawnCensusChild(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"], { encoding: "utf8", timeout: 30_000 });
  assert.equal(outside.signal, "SIGTERM");
  assert.equal(outside.error, undefined, "a SIGTERM the bound did not send carries no budget error");
});

// The controller's budget inspector runs for real; the precheck and the reach suite get the given results in order.
function runSync(results: unknown[]) {
  const children: string[][] = [];
  const events: Event[] = [];
  const outcome = checkFixCensusSnapshot("/unused-injected-root", "/unused-snapshot", (step, data) => events.push({ step, data }),
    ((file: string, args: string[], options: Parameters<typeof spawnSync>[2]) => {
      if (args.includes("--snapshot-budget")) return spawnSync(file, args, options);
      const result = results[children.length] ?? passed;
      children.push(args);
      if ((result as { status?: unknown }).status === 0) finishJudgedRun(args, options);
      return result;
    }) as unknown as Parameters<typeof checkFixCensusSnapshot>[3]);
  return { outcome: outcome!, children, last: events.at(-1)! };
}

test("W1-T18415: a fix round's census check asks the precheck for its counts alone, and still runs the reach suite", async () => {
  const observed = runSync([passed, passed]);
  assert.equal(observed.last.data?.outcome, "passed");
  assert.equal(observed.children.length, 2);
  assert.ok(observed.children[0]![0]!.endsWith("scripts/census-precheck.mjs"));
  assert.deepEqual(observed.children[0]!.slice(1), ["--counts-only", "--root", "/unused-injected-root"]);
  assert.ok(observed.children[1]!.includes(reach));

  // The daemon's own form starts the same children.
  const awaited: string[][] = [];
  await checkFixCensusSnapshotAsync("/unused-injected-root", "/unused-snapshot", () => {}, async (file, args, options) => {
    if (args.includes("--snapshot-budget")) return spawnCensusChild(file, args, options);
    awaited.push(args);
    finishJudgedRun(args, options);
    return passed as Awaited<ReturnType<typeof spawnCensusChild>>;
  });
  assert.deepEqual(awaited[0], observed.children[0]);
});

test("W1-T10332: a precheck that times out is not measured and names the precheck", async () => {
  const observed = runSync([killedByBound, passed]);
  assert.equal(observed.outcome.refusal, undefined, "the round's commit is not refused on a timeout");
  assert.match(observed.outcome.unmeasured!, /^census-precheck: not measured — scripts\/census-precheck\.mjs timed out at \d+ s \(SIGTERM\); CI and pre-push still measure$/);
  assert.doesNotMatch(observed.outcome.unmeasured!, /grows|the-affected-suite-reach-ratchet/);
  assert.equal(observed.children.length, 2, "a precheck timeout does not stop the reach suite from running");
  assert.ok(observed.children[1]!.includes(reach));
  assert.equal(observed.last.step, "fix.census_check");
  assert.equal(observed.last.data?.outcome, "partially-measured");
  assert.equal(observed.last.data?.timed_out_child, "scripts/census-precheck.mjs");
  assert.equal(observed.last.data?.refusal, undefined);

  // The review's counterexample: a precheck killed by its bound after printing refusal rows is still a timeout.
  const partial = runSync([{ ...killedByBound,
    stdout: "census-precheck: this branch grows 1 census count(s) CI will refuse:\n  comment-load: src/x.ts grows\n" }, passed]);
  assert.equal(partial.outcome.refusal, undefined, "rows a timed-out precheck printed before its kill are not a refusal");
  assert.match(partial.outcome.unmeasured!, /census-precheck: not measured — scripts\/census-precheck\.mjs timed out at \d+ s \(SIGTERM\)/);
  assert.equal(partial.children.length, 2, "the reach suite still runs after a timed-out precheck that printed rows");
  assert.equal(partial.last.data?.outcome, "partially-measured");
  assert.equal(partial.last.data?.timed_out_child, "scripts/census-precheck.mjs");

  const reachTimeout = runSync([passed, killedByBound]);
  assert.equal(reachTimeout.outcome.refusal, undefined);
  assert.match(reachTimeout.outcome.unmeasured!, /^census-precheck: not measured — test\/the-affected-suite-reach-ratchet\.test\.ts timed out at \d+ s/);
  assert.equal(reachTimeout.last.data?.timed_out_child, reach);

  // The daemon's async form, a real child stopped by spawnCensusChild's own loop bound.
  const events: Event[] = [];
  const live = await checkFixCensusSnapshotAsync("/unused-injected-root", "/unused-snapshot", (step, data) => events.push({ step, data }),
    (file, args, options) => args.includes("--snapshot-budget") ? spawnCensusChild(file, args, options)
      : spawnCensusChild(process.execPath, ["-e", noisySleeper], { ...options, timeout: 300 }));
  assert.equal(live?.refusal, undefined, "a timeout is not measured, so it never refuses the commit/push guard");
  assert.match(live!.unmeasured!, /^census-precheck: not measured — scripts\/census-precheck\.mjs timed out at 0\.3 s \(SIGTERM\)/m);
  assert.match(live!.unmeasured!, /^census-precheck: not measured — test\/the-affected-suite-reach-ratchet\.test\.ts timed out at 0\.3 s/m);
  assert.equal(events.at(-1)?.data?.outcome, "partially-measured");
  assert.equal(events.at(-1)?.data?.timed_out_child, `scripts/census-precheck.mjs, ${reach}`);
});

test("W1-T10332: a reach suite that runs and fails still refuses, naming the reach suite and never the precheck", () => {
  // #13121's shape: the precheck was the child killed; the reach suite then ran and really failed.
  const observed = runSync([killedByBound, failedSuite]);
  assert.ok(observed.outcome.refusal, "a reach suite that ran and failed still refuses the commit");
  assert.match(observed.outcome.refusal.text, new RegExp(`census-suite: ${reach.replace(/[.]/g, "\\.")} fails — `));
  assert.match(observed.outcome.refusal.text, /# fail 1/);
  assert.doesNotMatch(observed.outcome.refusal.text, /SIGTERM|ETIMEDOUT|census-precheck\.mjs/, "the refusal names the failing child, not the timed-out one");
  assert.deepEqual(observed.outcome.refusal.censuses, ["census-suite"]);
  assert.equal(observed.last.data?.outcome, "refused");

  // An outside kill or a spawn failure is not the bound's timeout: it keeps today's NOT MEASURED refusal.
  for (const failure of [{ ...passed, status: null, signal: "SIGTERM", stdout: "" },
    { ...passed, status: null, error: new Error("fixture spawn refused"), stdout: "" }]) {
    const refused = runSync([failure]);
    assert.match(refused.outcome.refusal!.text, /^census-precheck: NOT MEASURED — census precheck child: /);
    assert.equal(refused.last.data?.timed_out_child, undefined);
  }
});

test("W1-T17263: a precheck stopped at its time limit leaves the parts it had started on its row, and no verdict reads them", async () => {
  const lines = ['census-stage: {"stage":"counts","atMs":90}', 'census-stage: {"stage":"suites","atMs":4100,"suites":7,"first":"test/a.test.ts"}'];
  const started = [{ stage: "counts", atMs: 90 }, { stage: "suites", atMs: 4100, suites: 7, first: "test/a.test.ts" }];
  const stopped = runSync([{ ...killedByBound, stdout: `${lines.join("\n")}\ncensus-stage: {"stage":"mer` }, passed]);
  assert.deepEqual(stopped.last.data?.stages, started, "the last part is the one it was stopped in; a line cut by the kill is dropped");
  assert.match(stopped.outcome.unmeasured!, /^census-precheck: not measured — scripts\/census-precheck\.mjs timed out at \d+ s/);

  // The daemon's async form, with a real child that prints its parts and then outlives its bound.
  const events: Event[] = [];
  const script = `process.stdout.write(${JSON.stringify(`${lines.join("\n")}\n`)}); setTimeout(() => {}, 30_000);`;
  await checkFixCensusSnapshotAsync("/unused-injected-root", "/unused-snapshot", (step, data) => events.push({ step, data }),
    (file, args, options) => args.includes("--snapshot-budget") ? spawnCensusChild(file, args, options)
      : spawnCensusChild(process.execPath, ["-e", script], { ...options, timeout: 1_000 }));
  assert.deepEqual(events.at(-1)?.data?.stages, started);

  const refusal = "census-precheck: this branch grows 1 census count(s) CI will refuse:\n  comment-load: src/x.ts grows\n";
  const refused = runSync([{ ...failedSuite, stdout: `${lines.join("\n")}\n`, stderr: refusal }]);
  const plain = runSync([{ ...failedSuite, stdout: "", stderr: refusal }]);
  assert.deepEqual(refused.outcome, plain.outcome, "the lines change no verdict and reach no worker");
  assert.equal(plain.last.data?.stages, undefined, "a check that printed no part adds no field");

  const reason = "census-precheck: census suites NOT MEASURED - git-free snapshot reader unavailable for test/a.test.ts";
  const unmeasured = runSync([{ ...failedSuite, status: 2, stdout: `${lines.join("\n")}\n`, stderr: `${reason}\n` }, passed]);
  assert.equal(unmeasured.outcome.unmeasured, reason, "the reason a round carries is the check's own, without the parts");
  assert.deepEqual(unmeasured.last.data?.stages, started);
});
