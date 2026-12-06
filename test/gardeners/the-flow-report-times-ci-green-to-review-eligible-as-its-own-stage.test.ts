import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import {
  FLOW_REPORT_FILE,
  flowCiGateReader,
  flowPrs,
  flowSamples,
  flowStageStats,
  runFlowGardener,
  type FlowGardenSources,
} from "#src/lib/flow-gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { ghShim } from "#test/helpers/gh-shim.js";

const NOW = Date.parse("2026-11-12T12:00:00Z");
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const STAGE = "ci_green_to_review_eligible";
const stamp = (ms: number) => fixedClock(ms).iso();
const sha = (n: number) => n.toString(16).padStart(40, "0");

type Row = Record<string, unknown>;
type Class = "plan" | "code" | "gardener";

function example(number: number, cls: Class, merged: number, lag: number, eligible = true) {
  const head = sha(number);
  const opened = merged - 120 * MIN;
  const green = opened + 25 * MIN;
  const observed = green + lag * MIN;
  const receipt = (step: string, time: number, extra: Row = {}): Row => ({
    pr_number: number, pr_url: `https://github.com/acme/remudero/pull/${number}`, head_sha: head,
    ts: stamp(time), step, ...extra,
  });
  const eligibility = (time: number, key: string, extra: Row = {}) =>
    receipt("sweep.review_eligible", time, { review_key: key, ...extra });
  const rows = [
    receipt("pr.opened", opened, {
      run_id: cls === "gardener" ? "GARDEN-1" : "RUN-1", task_id: "W1-T5904", plan_only: cls === "plan",
    }),
    ...(!eligible ? [] : [
      // Wrong head, pre-green row, and a repeated exact-head observation after its first eligible row.
      eligibility(green, "old", { head_sha: sha(number + 1000) }),
      eligibility(green - MIN, "early"),
      eligibility(observed + 3 * MIN, "repeat"),
      eligibility(observed, "qualifying"),
      receipt("sweep.review_admitted", observed + 2 * MIN, { review_key: "qualifying", surface: "light" }),
      eligibility(merged - MIN, "stale-after-review", { head_sha: sha(number + 1000) }),
    ]),
    receipt("review.posted", merged - 4 * MIN, { state: "success" }),
    receipt("pr.terminal", merged + MIN, { state: "merged", merged_at: stamp(merged) }),
  ];
  return { green, number, head, rows };
}

const gateEvidence = (item: ReturnType<typeof example>) => ({ headSha: item.head, completedMs: item.green });

function scratch(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}flow-review-gate-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("W1-T11922 criterion 1: the exact-head gate and first qualifying observation form a separate stage per class", () => {
  const history = [2, 3, 4, 5, 7].map((lag, i) => example(10 + i, "code", NOW - (i + 2) * DAY, lag));
  const current = [15, 25, 35].map((lag, i) => example(30 + i, "code", NOW - (i + 1) * MIN, lag));
  const plan = example(40, "plan", NOW - MIN, 0);
  const gardener = example(50, "gardener", NOW - MIN, 7);
  const cohort = [...history, ...current, plan, gardener];
  const gates = new Map(cohort.map((item) => [item.number, gateEvidence(item)]));
  const samples = flowSamples(flowPrs(cohort.flatMap((item) => item.rows)), () => undefined, (pr) => gates.get(pr.number));
  const stats = flowStageStats(samples, NOW).filter((stat) => stat.stage === STAGE);
  const code = stats.find((stat) => stat.cls === "code");

  assert.equal(code?.unit, "minutes");
  assert.deepEqual(code?.current, { n: 3, p50: 25, p90: 35 });
  assert.deepEqual(code?.baseline, { n: 5, p50: 4, p90: 7, source: "rolling" });
  assert.equal(code?.regressed, true);
  assert.deepEqual(stats.find((stat) => stat.cls === "plan")?.current, { n: 1, p50: 0, p90: 0 });
  assert.deepEqual(stats.find((stat) => stat.cls === "gardener")?.current, { n: 1, p50: 7, p90: 7 });
});

test("W1-T11922 criterion 2: missing or out-of-order observations contribute no zero samples", () => {
  const noGate = example(1, "code", NOW - MIN, 3);
  const noEligible = example(2, "code", NOW - MIN, 3, false);
  const beforeGreen = example(3, "code", NOW - MIN, 3);
  const wrongHead = example(4, "code", NOW - MIN, 3);
  const afterMerge = example(5, "code", NOW - MIN, 3);
  for (const [row, index] of beforeGreen.rows.map((row, index) => [row, index] as const)) {
    if (row.step === "sweep.review_eligible") beforeGreen.rows[index] = { ...row, ts: stamp(beforeGreen.green - MIN) };
  }
  wrongHead.rows.forEach((row) => {
    if (row.step === "sweep.review_eligible") row.head_sha = sha(999);
  });
  afterMerge.rows.forEach((row) => {
    if (row.step === "sweep.review_eligible") row.ts = stamp(NOW);
  });
  const cohort = [noGate, noEligible, beforeGreen, wrongHead, afterMerge];
  const completions = new Map(cohort.slice(1).map((item) => [item.number, gateEvidence(item)]));
  const samples = flowSamples(
    flowPrs(cohort.flatMap((item) => item.rows)),
    () => ({ minutes: 20, doneMs: NOW - 5 * MIN }),
    (pr) => completions.get(pr.number),
  );
  assert.equal(samples.filter((sample) => sample.key.includes(STAGE)).length, 0);
  assert.equal(samples.filter((sample) => sample.key === "code:ci_wall_clock:all").length, cohort.length);
});

function passFixture(t: TestContext, rows: Row[], readCiGates?: FlowGardenSources["readCiGates"]) {
  const root = scratch(t);
  const stateDir = join(root, "state");
  for (const path of [stateDir, join(root, "src", "lib")]) mkdirSync(path, { recursive: true });
  writeFileSync(join(root, "src", "lib", "sweep.ts"), "// fixture\n");
  const events: Array<{ step: string; data: Row }> = [];
  const landed: string[] = [];
  const deps = {
    repoRoot: root,
    stateDir,
    clock: fixedClock(NOW),
    openWorkspace: () => ({
      root,
      branch: "flow-garden-1",
      land: ({ paths }: { paths: string[] }) => {
        landed.push(...paths);
        return "https://github.com/acme/remudero/pull/900";
      },
      dispose: () => {},
    }),
    log: (step: string, data: Row = {}) => events.push({ step, data }),
  };
  const sources: FlowGardenSources = {
    readLedger: () => ({ ok: true, rows, unread: [] }),
    readCi: async () => ({ minutes: 20, doneMs: NOW - 30 * DAY }),
    readCiGates,
    planTasks: () => [],
    mintTaskId: () => "W1-T900",
  };
  return { deps, sources, root, stateDir, landed, events };
}

test("W1-T11922 criterion 3: a slowdown files once through the flow gardener and leaves other stages identical", async (t) => {
  const history = [1, 2, 3, 4, 5].map((lag, i) => example(60 + i, "code", NOW - (i + 2) * DAY, lag));
  const current = [15, 20, 25].map((lag, i) => example(70 + i, "code", NOW - (i + 1) * MIN, lag));
  const cohort = [...history, ...current];
  const rows = cohort.flatMap((item) => item.rows);
  const completions = new Map(cohort.map((item) => [item.number, gateEvidence(item)]));
  const prior = passFixture(t, rows);
  const comparison = await runFlowGardener(prior.deps, prior.sources);
  const h = passFixture(t, rows, async (batch) => new Map(batch.map((number) => [number, completions.get(number)!])));
  const next = await runFlowGardener(h.deps, h.sources);

  const key = `code:${STAGE}:all`;
  assert.deepEqual(next.stats.filter((row) => row.stage !== STAGE), comparison.stats);
  assert.deepEqual(next.filed, [key]);
  assert.equal(h.landed.length, 1);
  assert.match(readFileSync(join(h.stateDir, FLOW_REPORT_FILE), "utf8"), /ci_green_to_review_eligible/);
  const filed = loadPlanFromYaml(readFileSync(join(h.root, h.landed[0]!), "utf8"), h.landed[0]!).tasks[0]!;
  assert.equal(filed.origin, `flow-regression:${key}`);
  assert.ok(filed.files?.includes("src/lib/sweep.ts"));

  const dayLater = NOW + DAY;
  const newCurrent = [16, 20, 24].map((lag, i) => example(80 + i, "code", dayLater - (i + 1) * MIN, lag));
  for (const item of newCurrent) completions.set(item.number, gateEvidence(item));
  rows.push(...newCurrent.flatMap((item) => item.rows));
  const refreshed = await runFlowGardener({ ...h.deps, clock: fixedClock(dayLater) }, h.sources);
  assert.deepEqual(refreshed.filed, []);
  assert.equal(h.landed.length, 1);
  assert.deepEqual(h.events.filter((event) => event.step === "flow.regression_open").map((event) => event.data.key), [key]);
});

const connection = (nodes: unknown[], totalCount = nodes.length) => ({ nodes, totalCount });
const gateRun = (completedAt: string, extra: Row = {}) => ({
  name: "ci-gate", status: "COMPLETED", conclusion: "SUCCESS", completedAt, ...extra,
});
const suite = (checkRuns: ReturnType<typeof connection>, slug = "github-actions", event = "pull_request", name = "CI") => ({
  app: { slug }, workflowRun: { event, workflow: { name } }, checkRuns,
});
const gqlPr = (n: number, checkSuites: ReturnType<typeof connection>, head = sha(n), oid = head) => ({
  createdAt: "2026-11-12T09:00:00Z", headRefOid: head, commits: { nodes: [{ commit: { oid, checkSuites } }] },
});

test("the default check reader batches exact heads and ignores unrelated workflows, superseded failures and incomplete histories", async (t) => {
  const green = "2026-11-12T11:00:00Z";
  const later = "2026-11-12T11:02:00Z";
  const untrusted = "2026-11-12T10:12:00Z";
  const passing = suite(connection([gateRun(green)]));
  const repo = {
    pr1: gqlPr(1, connection([
      suite(connection([gateRun(untrusted)]), "another-app"),
      suite(connection([gateRun(untrusted)]), "github-actions", "push"),
      suite(connection([gateRun(untrusted)]), "github-actions", "pull_request", "Unrelated"),
      suite(connection([gateRun(later), gateRun(untrusted, { status: "QUEUED" })])),
      suite(connection([gateRun(untrusted, { conclusion: "FAILURE" }), gateRun(untrusted, { name: "ci" }),
        gateRun("2026-11-12T08:59:59Z"), gateRun(green)]), "github-actions", "pull_request", "CI gate"),
    ])),
    pr2: gqlPr(2, connection([passing]), sha(20)),
    pr3: gqlPr(3, connection([passing]), sha(3), sha(30)),
    pr4: gqlPr(4, connection([], 20)),
    pr5: gqlPr(5, connection([suite(connection([], 20))])),
    pr6: gqlPr(6, connection([])),
    pr7: gqlPr(7, connection([suite(connection([gateRun("undated")]))])),
  };
  const shim = ghShim([{ when: "name:\"remudero\"", stdout: JSON.stringify({ data: { repository: repo } }) }], { kind: "flow-review-gate" });
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const cache = scratch(t);
  const oldPath = process.env.PATH;
  const oldCache = process.env.XDG_CACHE_HOME;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  process.env.XDG_CACHE_HOME = cache;
  t.after(() => {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldCache === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = oldCache;
  });
  const read = flowCiGateReader("acme", "remudero");
  const numbers = Array.from({ length: 7 }, (_, i) => i + 1);
  assert.deepEqual(await read(numbers), new Map([
    [1, { headSha: sha(1), completedMs: Date.parse(green) }],
    [2, { headSha: sha(20), completedMs: Date.parse(green) }],
    [6, { headSha: sha(6), completedMs: null }],
  ]));
  assert.equal(shim.calls().length, 1);
  assert.match(shim.calls()[0]!, /pr1:pullRequest\(number:1\).*pr7:pullRequest\(number:7\)/);
  assert.match(shim.calls()[0]!, /checkSuites\(first:50,filterBy:\{appId:15368\}\).*checkRuns\(first:10,filterBy:\{checkName:"ci-gate",checkType:ALL\}\)/);
});

test("an unreadable check batch preserves the existing report and never records a fabricated sample", async (t) => {
  const pr = example(3, "code", NOW - MIN, 3);
  const read = flowCiGateReader("acme", "remudero", async () => ({ errors: [{ message: "denied" }] }));
  const h = passFixture(t, pr.rows, read);
  const result = await runFlowGardener(h.deps, h.sources);
  assert.equal(result.stats.some((stat) => stat.stage === STAGE), false);
  assert.equal(result.stats.some((stat) => stat.stage === "ci_wall_clock"), true);
  assert.deepEqual(h.events.filter((event) => event.step === "flow.input_unreadable").map((event) => event.data.input), ["ci-gate"]);
});

test("check batches recover independently and a cached check is reused only for its own head", async (t) => {
  const cohort = Array.from({ length: 22 }, (_, i) => example(100 + i, "code", NOW - (i + 1) * MIN, 6));
  const rows = cohort.flatMap((item) => item.rows);
  const completions = new Map(cohort.map((item) => [item.number, gateEvidence(item)]));
  const batches: number[][] = [];
  const h = passFixture(t, rows, async (batch) => {
    batches.push([...batch]);
    if (batches.length === 1) throw new Error("temporarily unreadable");
    return new Map(batch.map((number) => [number, completions.get(number)!]));
  });
  const first = await runFlowGardener(h.deps, h.sources);
  assert.deepEqual(batches.map((batch) => batch.length), [20, 2]);
  assert.equal(first.stats.find((stat) => stat.stage === STAGE)?.current?.n, 2);

  // Simulate a later corrected terminal head while keeping the same two PR numbers in the cache.
  for (const row of rows) {
    if (row.pr_number === 120 && row.head_sha === sha(120)) row.head_sha = sha(420);
  }
  completions.get(120)!.headSha = sha(420);
  const second = await runFlowGardener({ ...h.deps, clock: fixedClock(NOW + 13 * 60 * MIN) }, h.sources);
  assert.deepEqual(batches.map((batch) => batch.length), [20, 2, 20, 1]);
  assert.deepEqual(batches.at(-1), [120]);
  assert.equal(second.stats.find((stat) => stat.stage === STAGE)?.current?.n, cohort.length);
});
