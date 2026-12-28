// W1-T17123: a lane refill waits only for the merged list, and refills that start together share one read of it.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";
import { buildSweepLightHook } from "#test/helpers/run-task-test.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { daemonCommand as daemonImplementation } from "#src/cli/commands/daemon.js";
import type { DaemonDeps, DaemonSummary, LightPassScope } from "#src/lib/daemon.js";
import { lastClosedWakePath, sweepWakeMarkerPath } from "#src/lib/github-event-wake.js";
import { createGhCallPacer } from "#src/lib/github-transport.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { defaultCreditStorePath, loadCreditStore } from "#src/lib/status.js";
import type { SweepDeps } from "#src/lib/sweep.js";
import { createTickReadProducer } from "#src/lib/tick-read-worker.js";

type Deps = NonNullable<Parameters<typeof daemonImplementation>[1]>;
type Row = Record<string, unknown> & { step: string };
type Request = { plan: Plan; purpose?: string };
const BOOT: LightPassScope = { reviewOnly: true, scope: "boot" };
const PLAN = ["A", "B"].map((id) => `- id: ${id}\n  title: ${id}\n  repo: r\n  type: implement\n  files: [src/${id}.ts]\n  depends_on: []\n  status: queued\n`).join("");
/** Every read that only a sweep, a review or a repair needs. */
const SWEEP_ONLY = [/\/check-runs/, /\/status$/, /\/compare\//, /\/actions\/runs/, /\/issues\?/, /\/pulls\/\d+$/];

/** The producer the read worker hosts, over a GitHub that holds open PR 1 of task A and merged PR 3 of task B. */
function producer(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-refill-read-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const planPath = join(root, "tasks.yaml");
  const ledgerPath = join(root, "ledger.ndjson");
  writeFileSync(planPath, PLAN);
  writeFileSync(ledgerPath, "");
  const calls: string[] = [];
  const pull = (number: number, task: string, merged: boolean) => ({ number, html_url: `https://github.com/o/r/pull/${number}`,
    state: merged ? "closed" : "open", merged_at: merged ? new Date().toISOString() : null, title: `feat: ${task}`,
    body: `Remudero-Task: ${task}`, head: { ref: `run-${task}-${number}`, sha: `sha${number}` },
    created_at: new Date(Date.now() - 60_000).toISOString(), updated_at: new Date().toISOString(), draft: false });
  const answers: Array<[RegExp, () => unknown]> = [
    [/\/pulls\?.*state=open/, () => [pull(1, "A", false)]], [/\/pulls\?.*state=closed/, () => [pull(3, "B", true)]],
    [/\/issues\?/, () => []], [/\/check-runs/, () => ({ check_runs: [] })], [/\/status$/, () => ({ statuses: [] })],
    [/\/files/, () => [{ filename: "src/B.ts" }]], [/\/actions\/runs/, () => ({ workflow_runs: [] })],
    [/\/compare\//, () => ({ ahead_by: 1 })], [/\/pulls\/\d+$/, () => ({ ...pull(1, "A", false), mergeable_state: "clean" })],
  ];
  const issuesRead: string[] = [];
  const produce = createTickReadProducer({ owner: "o", repo: "r", config: { root, claudeBin: process.execPath }, ledgerPath, checkoutRoot: root }, {
    fetch: (args) => {
      const path = args.find((arg) => arg.startsWith("repos/")) ?? "";
      calls.push(path);
      const answer = answers.find(([match]) => match.test(path));
      assert.ok(answer, `unexpected read ${args.join(" ")}`);
      return answer[1]();
    },
    changedFilesFetch: async () => ["src/B.ts"], commitTrailerIndex: () => new Map(), evidenceRootFor: () => undefined,
    issues: { create: () => assert.fail("a read wrote an issue"), listOpen: () => { issuesRead.push("open issues"); return []; } },
    viewsDeps: { requiredContexts: () => ["ci-gate"], readRequiredContextsAsync: async () => ({ kind: "contexts", contexts: ["ci-gate"] }),
      readCiGateRequired: () => [], fetchCiFailureEvidence: () => [] },
    pacer: createGhCallPacer({ now: () => 0, sleep: async () => {}, sleepSync: () => {} }),
  });
  const sweepReads = () => [...calls.filter((path) => SWEEP_ONLY.some((only) => only.test(path))), ...issuesRead];
  return { plan: loadPlan(planPath), produce: produce as (request: Request) => ReturnType<typeof produce>, sweepReads };
}

/** The daemon command over a read plane that answers when the test says so. */
function daemon(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-refill-daemon-"));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const planPath = join(root, "tasks.yaml");
  mkdirSync(join(root, "state"));
  writeFileSync(planPath, PLAN);
  const transport = ghShim([{ when: "", stdout: "[]" }], { kind: "refill-read" });
  const env = { PATH: `${transport.dir}:${process.env.PATH ?? ""}`, RMD_GH_CACHE_HOME: join(root, "gh-cache"), RMD_GH_TRANSPORT_FLOOR: "advisory", RMD_GH_SHARED_READ_GAP_MS: "0" };
  const before = Object.keys(env).map((key) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of before) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    rmSync(transport.dir, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const clock = { ms: Date.now() };
  const requests: Request[] = [];
  const answers: Array<(n: number) => Promise<unknown>> = [];
  const generation = (n: number, merged: string[] = [], creditUpdates: unknown[] = []) => ({ generation: n, source: "worker", readStartedAtMs: clock.ms, settledAtMs: clock.ms,
    facts: { plan: undefined, projection: ["A", "B"].map((id) => [id, { merged: merged.includes(id), ...(merged.includes(id) ? {} : { prState: "OPEN", prNumber: n }) }]),
      openBranches: [], creditUpdates, openPrViews: [] } });
  const effects = { ledgerPath, runId: "refill-read", readLedger: () => [], readActiveWorkerCount: () => 0, arm: () => assert.fail("arm"),
    close: () => assert.fail("close"), postReview: () => assert.fail("review"), dispatchFix: () => assert.fail("fix"), escalate: () => assert.fail("escalate") } as SweepDeps;
  const stopped: DaemonSummary = { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
  const deps: Deps = {
    config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, now: () => clock.ms,
    startGithubAppRefresh: () => ({ armed: false }), applyMemoryPolicy: () => ({ heap_growing_percent: 10 }),
    daemonBoot: async () => ({ env_clean: true, billing_mode: "subscription", node_path: process.execPath, node_version: process.version }),
    checkPause: () => undefined, checkStop: () => undefined, readRunChildMode: () => "off",
    bootClaimReserver: { mintAnchor: () => "fixture", attempt: () => "unreachable", holder: () => undefined, drop: () => false, list: () => [] },
    buildSweepHook: () => async () => {},
    buildSweepLightHook: (...args: Parameters<typeof buildSweepLightHook>) => {
      args[0] = "o"; args[1] = basename(root); args[11] = undefined;
      args[12] = { ...args[12], effects: () => effects, clock: { now: () => clock.ms } };
      return buildSweepLightHook(...args);
    },
    wireSweepWake: () => ({ sleep: async () => "timeout", acknowledge: () => {}, close: () => {} }),
    startGitCredentialSocket: async () => undefined, startMemoryCensus: () => () => {},
    startReadPlane: (() => ({ stop: async () => {}, read: async (request: Request) => {
      requests.push(request);
      const n = requests.length;
      return answers[n - 1]?.(n) ?? generation(n);
    } })) as never,
  };
  const rows = (step: string) => readFileSync(ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Row).filter((row) => row.step === step);
  return { clock, requests, answers, generation, ledgerPath,
    purposes: () => requests.map((request) => request.purpose),
    viewsSources: () => rows("sweep_light.pre_review_timing").map((row) => row.views_source),
    refillReads: () => rows("dispatch.refill_read").map((row) => row.joined_read_failed ? `failed:${row.joined_read_failed}` : `${row.decision}:${row.reason}`),
    status: () => JSON.parse(readFileSync(join(root, "state", "status.json"), "utf8")).tasks,
    /** What serve writes when GitHub delivers a closed pull request. */
    pullRequestClosed: (deliveryId: string) => writeFileSync(lastClosedWakePath(sweepWakeMarkerPath(root)),
      JSON.stringify({ deliveryId, event: "pull_request", action: "closed", receivedAtIso: new Date(clock.ms).toISOString() })),
    run: async (loop: (plan: Plan, ports: DaemonDeps) => Promise<void>) => assert.equal(await daemonCommand(["--allow-self-target", "--plan", planPath],
      { ...deps, runDaemon: async (plan, ports) => { await loop(plan, ports); return stopped; } }), 0) };
}
/** Two tick reads five minutes apart, so the refill knows the interval it may reuse a snapshot for, then a merge. */
async function twoTicksThenAMerge(d: ReturnType<typeof daemon>, plan: Plan, ports: DaemonDeps): Promise<void> {
  await ports.refreshMergedAsync!(plan);
  d.clock.ms += 300_000;
  await ports.refreshMergedAsync!(plan);
  d.clock.ms += 1_000;
  d.pullRequestClosed("merge-1");
  d.clock.ms += 1;
}
/** An answer the test releases; the generation is stamped when it settles. */
function held() {
  let settle!: (value: unknown) => void;
  let fail!: (error: Error) => void;
  const promise = new Promise<unknown>((resolve, reject) => { settle = resolve; fail = reject; });
  return { promise, settle, fail };
}

test("W1-T17123 criterion 1: a refill's read stops once the merged list is derived", async (t) => {
  const f = producer(t);
  const facts = await f.produce({ plan: f.plan, purpose: "lane-refill" });
  const merged = new Map(facts.projection);
  assert.equal(merged.get("B")?.merged, true, "the merged list is whole");
  assert.equal(merged.get("A")?.prState, "OPEN", "and so is the open pull request each task holds");
  assert.deepEqual(f.sweepReads(), [], "it read nothing that only a sweep needs");
  assert.deepEqual(Object.keys(facts.readStageMs).filter((stage) => /views|escalation|behind|ci_failure|credit_/.test(stage)), []);
  await f.produce({ plan: f.plan });
  assert.ok(f.sweepReads().length > 0, "CONTROL: the tick's own read still makes those reads");

  const d = daemon(t);
  await d.run(async (plan, ports) => {
    await ports.refreshMergedAsync!(plan);
    d.clock.ms += 1_000;
    d.pullRequestClosed("merge-1");
    await ports.refreshMergedForRefill!(plan);
  });
  assert.deepEqual(d.purposes(), [undefined, "lane-refill"], "the daemon's refill asks for that read, its tick for the whole one");
});

test("W1-T17123 criterion 2: refills that start together wait for one read", async (t) => {
  const d = daemon(t);
  const answer = held();
  d.answers[2] = () => answer.promise;
  await d.run(async (plan, ports) => {
    await twoTicksThenAMerge(d, plan, ports);
    const refills: Array<Promise<(id: string) => boolean>> = [];
    for (let lane = 0; lane < 6; lane++) {
      refills.push(ports.refreshMergedForRefill!(plan) as Promise<(id: string) => boolean>);
      d.clock.ms += 5_000;
    }
    await new Promise((resolve) => setImmediate(resolve));
    answer.settle(d.generation(2, ["B"]));
    for (const isMerged of await Promise.all(refills)) assert.deepEqual([isMerged("A"), isMerged("B")], [false, true]);
    assert.equal(d.requests.length, 3, "six refills made one read beside the two ticks");
    assert.deepEqual(d.refillReads(), ["read:merge-wake", ...Array(5).fill("join:merge-wake")]);
    d.clock.ms += 1;
    d.pullRequestClosed("merge-2");
    await ports.refreshMergedForRefill!(plan);
    assert.equal(d.requests.length, 4, "a settled read is not joined");
  });
});

test("W1-T17123 criterion 3: a merge after the read was asked for, or a failed read, is read again", async (t) => {
  for (const laterMs of [0, 2_000]) {
    const d = daemon(t);
    const [first, second] = [held(), held()];
    d.answers[2] = () => first.promise;
    d.answers[3] = () => second.promise;
    await d.run(async (plan, ports) => {
      await twoTicksThenAMerge(d, plan, ports);
      const before = ports.refreshMergedForRefill!(plan);
      d.clock.ms += laterMs;
      d.pullRequestClosed("merge-2");
      d.clock.ms += 1;
      const after = ports.refreshMergedForRefill!(plan);
      const joiner = ports.refreshMergedForRefill!(plan);
      await new Promise((resolve) => setImmediate(resolve));
      first.settle(d.generation(2, []));
      second.settle(d.generation(3, ["B"]));
      assert.equal((await before)("B"), false);
      assert.equal((await after)("B"), true, `a merge ${laterMs} ms after the first read was asked for is seen`);
      assert.equal((await joiner)("B"), true, "and the next refill joins the newer read, not the older");
      assert.equal(d.requests.length, 4);
    });
  }
  const d = daemon(t);
  const answer = held();
  d.answers[2] = () => answer.promise;
  d.answers[3] = async (n) => d.generation(n, ["B"]);
  await d.run(async (plan, ports) => {
    await twoTicksThenAMerge(d, plan, ports);
    const starter = Promise.resolve(ports.refreshMergedForRefill!(plan)).then(() => "read", (error: Error) => error.message);
    const joiner = ports.refreshMergedForRefill!(plan);
    answer.fail(new Error("fixture read failure"));
    assert.equal(await starter, "fixture read failure", "the refill that asked still learns its read failed");
    assert.equal((await joiner)("B"), true, "the one that joined read for itself");
    assert.deepEqual(d.refillReads(), ["read:merge-wake", "join:merge-wake", "failed:fixture read failure"]);
  });
});

test("W1-T17123 criterion 4: a refill's read writes the merged list and its credit and leaves the tick's read in place", async (t) => {
  const f = producer(t);
  const facts = await f.produce({ plan: f.plan, purpose: "lane-refill" });
  const credit = facts.creditUpdates.find((update) => update.id === "B");
  assert.ok(credit?.after, "the read carries the credit it derived");
  assert.deepEqual((await f.produce({ plan: f.plan, purpose: "catalog-reselection" })).creditUpdates, [], "a speculative read still carries none");

  const d = daemon(t);
  const answer = held();
  d.answers[1] = () => answer.promise;
  await d.run(async (plan, ports) => {
    await ports.refreshMergedAsync!(plan);
    await ports.sweepLight!(BOOT);
    d.clock.ms += 1_000;
    d.pullRequestClosed("merge-1");
    const refill = ports.refreshMergedForRefill!(plan);
    await ports.sweepLight!(BOOT);
    // A refill's read carries no pull request views. The marker makes a sweep that is served it fall back to its own read.
    const refilled = d.generation(2, ["B"], [credit]);
    answer.settle({ ...refilled, facts: { ...refilled.facts, openPrError: "a refill reads no views" } });
    assert.equal((await refill)("B"), true);
    await ports.sweepLight!(BOOT);
    assert.deepEqual(d.viewsSources(), ["tick_read", "tick_read", "tick_read"], "a sweep is served the tick's read before, during and after it");
    assert.equal(d.status().B.merged, true, "status.json holds the refill's merged list");
    assert.deepEqual(loadCreditStore(defaultCreditStorePath(d.ledgerPath)).B, credit.after, "and the credit is stored");
    assert.deepEqual([ports.isOpenPr!("A"), ports.isOpenPr!("B")], [2, undefined], "dispatch decides from the refill's read");

    await ports.refreshMergedAsync!({ ...plan }, "catalog-reselection");
    assert.equal(ports.isOpenPr!("B"), 3);
    assert.equal(ports.restorePublicDispatchProjection!()?.("B"), true, "a revoked catalogue goes back to the refill's list, not the older tick's");
    assert.equal(ports.isOpenPr!("B"), undefined);
  });
});
