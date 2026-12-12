// W1-T14834 — the selector-shadow, flow, gate and opportunity-intake gardeners dedupe a finding against the ops
// catalog as well as the public plan. Live case: the flow gardener filed `flow-regression:open-repair-wait` four
// times (W1-T14583 11-24, W1-T15460 12-01, W1-T15998 12-04, W1-T16474 12-10), each landing in the ops catalog,
// which its public-plan read never saw; only its own seven-day state held the origin between filings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { runFlowGardener, type FlowGardenSources } from "#src/lib/flow-gardener.js";
import { gateGardenSpec, loadGateProbes, type GateDefuseSources } from "#src/lib/gate-gardener.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { openOpportunityIntakePorts, runOpportunityIntake } from "#src/lib/opportunity-intake.js";
import { planDestinationPath } from "#src/lib/plan-destination.js";
import type { Task } from "#src/lib/plan.js";
import {
  SELECTOR_SHADOW_MISS_TEST_PATH, SELECTOR_SHADOW_SHARDS, runSelectorShadowGardener, type SelectorShadowRun,
} from "#src/lib/selector-shadow-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
type Read = () => OpsCatalogSnapshot | undefined;

const COUNTS = { treeEntries: 0, shards: 0, bytes: 0, passes: 1, fetchedObjects: [], cachedObjects: 0 };
const opsTask = (id: string, origin: string, status = "queued", repo = "remudero"): Task => ({
  id, title: `ops record ${id}`, repo, depends_on: [], type: "implement", verify: "human", risk: "low",
  status, attempts: 0, origin,
} as Task);
/** A merged ops record that was also retired: neither its status nor its retirement releases its origin. */
const retired = (task: Task): Task => ({ ...task, retirement: "retired" });
/** An ops catalog read that succeeded, holding `tasks`. */
const okSnapshot = (...tasks: Task[]): OpsCatalogSnapshot =>
  ({ outcome: "ok", counts: COUNTS, plan: { tasks, byId: new Map(tasks.map((t) => [t.id, t])) } });
/** An ops catalog read that failed; it carries no plan, as the reader's refusals do. */
const UNREADABLE: OpsCatalogSnapshot = { outcome: "unreadable", refusalStage: "repository_identity", counts: COUNTS };
/** The catalogs an unheld finding is filed against, and the unreadable ones that must behave as no ops catalog. */
const UNHELD: Array<[string, Read]> = [["no snapshot", () => undefined], ["an unreadable snapshot", () => UNREADABLE],
  ["an ops catalog holding other origins", () => okSnapshot(opsTask("W1-T88001", "an-unrelated-origin"))]];

function tmp(t: TestContext, kind: string): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t14834-${kind}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// --- the selector-shadow gardener ------------------------------------------------------------------

const SHADOW_FILE = "test/cold-status-reads-return-within-the-client-budget.test.ts";
const SHADOW_ORIGIN = `selector-shadow-miss:${SHADOW_FILE}`;

function missedRun(): SelectorShadowRun {
  const record = { fullRun: false, floorSize: 1, narrowSize: 0, failures: [{ file: SHADOW_FILE, floor: "selected", narrow: "missed" }] };
  const log = Array.from({ length: SELECTOR_SHADOW_SHARDS }, (_, shard) =>
    `coverage-shard (${shard + 1}/8)\tAFFECTED-SUITES-SHADOW: ${JSON.stringify(shard === 0 ? record : { ...record, failures: [] })}\n` +
    `coverage-shard (${shard + 1}/8)\tSELECTOR-SHADOW-JOB: conclusion=${shard === 0 ? "failure" : "success"}`,
  ).join("\n");
  return { id: 1, headSha: "1".padStart(40, "0"), prNumber: 7, log };
}

async function selectorShadowPass(t: TestContext, read: Read | undefined) {
  const root = tmp(t, "shadow");
  for (const owner of ["src/lib/affected-suites.ts", SELECTOR_SHADOW_MISS_TEST_PATH]) {
    mkdirSync(join(root, owner, ".."), { recursive: true });
    writeFileSync(join(root, owner), "// fixture\n");
  }
  mkdirSync(join(root, "state"), { recursive: true });
  const landed: string[] = [];
  const rows: Array<[string, Row | undefined]> = [];
  const deps = {
    stateDir: join(root, "state"), repoRoot: root, log: (step: string, extra?: Row) => void rows.push([step, extra]),
    openWorkspace: () => ({ root, branch: "selector-shadow-garden-test", dispose: () => {},
      land: (o: { title: string }) => (landed.push(o.title), "https://github.com/acme/remudero/pull/101") }),
  };
  await runSelectorShadowGardener(deps, () => [missedRun()], () => ["src/lib/status.ts"], () => "W1-T88101", () => [],
    undefined, undefined, read === undefined ? {} : { opsSnapshot: read });
  return { landed, evidence: rows.filter(([step]) => step === "selector-shadow.miss_evidence").map(([, extra]) => extra?.task_id) };
}

test("W1-T14834 criterion 1: the selector-shadow gardener files nothing for a miss only the ops catalog holds", async (t) => {
  const held = await selectorShadowPass(t, () => okSnapshot(opsTask("W1-T88100", SHADOW_ORIGIN)));
  assert.deepEqual(held.landed, [], "the ops record is the miss's home, so no second task is filed");
  assert.deepEqual(held.evidence, ["W1-T88100"], "the miss is recorded as evidence on the ops record");
  const merged = await selectorShadowPass(t, () => okSnapshot(retired(opsTask("W1-T88100", SHADOW_ORIGIN, "merged"))));
  assert.deepEqual(merged.landed, [], "catalog membership holds the origin even after the ops record is merged");
  assert.deepEqual(merged.evidence, ["W1-T88100"]);
});

test("W1-T14834 criterion 2: the selector-shadow gardener files an unheld miss exactly as before", async (t) => {
  const baseline = await selectorShadowPass(t, undefined);
  assert.equal(baseline.landed.length, 1, "positive control: with the default ops read (no destination) the miss files");
  for (const [name, read] of UNHELD) {
    const pass = await selectorShadowPass(t, read);
    assert.deepEqual(pass.landed, baseline.landed, name);
    assert.deepEqual(pass.evidence, [], name);
  }
});

// --- the flow gardener -----------------------------------------------------------------------------

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const FLOW_NOW = Date.parse("2026-10-06T12:00:00.000Z");
const FLOW_ORIGIN = "flow-regression:plan:ready_to_merged:full";
const prUrl = (n: number) => `https://github.com/acme/remudero/pull/${n}`;
const at = (ms: number) => new Date(ms).toISOString();

/** The rows one merged plan-only PR leaves, as the live ledger writes them. */
function planPrRows(n: number, mergedMs: number, ttm: number, ready: number): Row[] {
  const task = `W1-T${n}`;
  const opened = mergedMs - ttm * MIN;
  const readyMs = mergedMs - ready * MIN;
  const key = `input:${n}:0`;
  return [
    { ts: at(opened), run_id: `${task}-1`, task_id: task, step: "pr.opened", pr_url: prUrl(n), head_sha: `${n}head`, plan_only: true },
    { ts: at(opened + MIN), run_id: "DAEMON-1", task_id: task, step: "sweep.review_eligible", pr_number: n, pr_url: prUrl(n), head_sha: `${n}head`, review_key: key },
    { ts: at(opened + 3 * MIN), run_id: "DAEMON-1", task_id: task, step: "sweep.review_admitted", pr_number: n, pr_url: prUrl(n), head_sha: `${n}head`, review_key: key },
    { ts: at(readyMs), run_id: `review-PR${n}-1`, task_id: task, step: "review.posted", state: "success", pr_url: prUrl(n), head_sha: `${n}head` },
    { ts: at(readyMs + 1000), run_id: `review-PR${n}-1`, task_id: task, step: "automerge.armed", pr_number: n, pr_url: prUrl(n), head_sha: `${n}head` },
    { ts: at(mergedMs + MIN), run_id: "DAEMON-1", task_id: "SWEEP", step: "pr.terminal", pr_number: n, pr_url: prUrl(n), state: "merged", merged_at: at(mergedMs) },
  ];
}

/** Six baseline plan PRs (ready-to-merged 10 min) and four current ones whose stage has doubled. */
function slowPlanCorpus(): Row[] {
  const rows: Row[] = [];
  for (let i = 0; i < 6; i++) rows.push(...planPrRows(8000 + i, FLOW_NOW - (2 + (i % 5)) * DAY, 30, 10));
  [20, 25, 30, 40].forEach((ready, i) => rows.push(...planPrRows(9100 + i, FLOW_NOW - (i + 1) * HOUR, 45, ready)));
  return rows;
}

async function flowPass(read: FlowGardenSources["opsSnapshot"], setup?: (stateDir: string) => void) {
  const repo = gitRepo({ kind: "w1-t14834-flow" });
  const root = repo.dir;
  try {
    mkdirSync(join(root, "state"), { recursive: true });
    setup?.(join(root, "state"));
    for (const owner of ["src/lib/sweep.ts", ".github/workflows/ci.yml"]) {
      mkdirSync(join(root, owner, ".."), { recursive: true });
      writeFileSync(join(root, owner), "// fixture\n");
    }
    const landed: string[] = [];
    const events: Array<{ step: string; extra: Row }> = [];
    const deps = {
      stateDir: join(root, "state"), repoRoot: root, clock: fixedClock(FLOW_NOW),
      openWorkspace: () => ({ root, branch: "flow-garden-1", dispose: () => {},
        land: (o: { title: string }) => (landed.push(o.title), prUrl(9900 + landed.length)) }),
      log: (step: string, extra: Row = {}) => { events.push({ step, extra }); },
    };
    const sources: FlowGardenSources = {
      readLedger: () => ({ ok: true, rows: slowPlanCorpus(), unread: [] }),
      readCi: async () => ({ minutes: 20, doneMs: FLOW_NOW - 30 * DAY }),
      planTasks: () => [],
      isLanded: () => false,
      mintTaskId: () => "W1-T88201",
      ...(read === undefined ? {} : { opsSnapshot: read }),
    };
    const report = await runFlowGardener(deps, sources);
    const open = events.filter((e) => e.step === "flow.regression_open").map((e) => e.extra.task_id);
    return { landed, filed: report.filed, open };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T14834 criterion 1: the flow gardener files nothing for a regression only the ops catalog holds", async () => {
  const held = await flowPass(() => okSnapshot(opsTask("W1-T88200", FLOW_ORIGIN)));
  assert.deepEqual(held.landed, [], "the ops record holds the regression open");
  assert.deepEqual(held.open, ["W1-T88200"]);
  const awaited = await flowPass(async () => okSnapshot(opsTask("W1-T88200", FLOW_ORIGIN)));
  assert.deepEqual(awaited.landed, [], "an awaited ops read holds it the same way");
  const merged = await flowPass(() => okSnapshot(retired(opsTask("W1-T88200", FLOW_ORIGIN, "merged"))));
  assert.deepEqual(merged.landed, [], "catalog membership holds the origin even after the ops record is merged");
  assert.deepEqual(merged.open, ["W1-T88200"]);
});

test("W1-T14834 criterion 2: the flow gardener files an unheld regression exactly as before", async () => {
  const baseline = await flowPass(undefined);
  assert.equal(baseline.landed.length, 1, "positive control: with the default ops read (no destination) the regression files");
  for (const [name, read] of UNHELD) {
    const pass = await flowPass(read);
    assert.deepEqual(pass.landed, baseline.landed, name);
    assert.deepEqual(pass.filed, baseline.filed, name);
    assert.deepEqual(pass.open, [], name);
  }
  // The default read over a destination file it cannot parse is an unreadable catalog: filed as before.
  const unparsable = await flowPass(undefined, (stateDir) => writeFileSync(planDestinationPath(stateDir), "{not json"));
  assert.deepEqual(unparsable.landed, baseline.landed);
});

// --- the gate gardener -----------------------------------------------------------------------------

const GATE_NOW = Date.parse("2026-10-04T00:00:00Z");
const GATE_FILE = "test/fixture.test.ts";
const DEFUSE_ORIGIN = `expiring-fixture:${GATE_FILE}`;
const census = { gate: "census", recognizer: "src/lib/ci-parity.ts", symbol: "censusCandidateWalks",
  ownFiles: ["scripts/census-precheck-parity-baseline.json", "src/lib/rule-suites.ts"], gateRegex: /tree-walk/ };
const censusPair = { pr: 10787, gate: "census", redSha: "red", greenSha: "green", state: "repaired" as const, repairFiles: ["test/example.test.ts"] };
const dodge = '-const token = "tree-walk";\n+const token = ["tree", "walk"].join("-");';
const FALSE_POSITIVE_ORIGIN = "gate-false-positive:census";

/** The gate gardener's inventory over a fixture whose one fixture stamp crosses the stale threshold, and one
 *  genuine census repair: each yields one filing unless something already holds its origin. */
async function gateInventory(t: TestContext, opsSnapshot: OpsCatalogSnapshot | undefined, awaited = false) {
  const repo = gitRepo({ kind: "w1-t14834-gate" });
  t.after(() => rmSync(repo.dir, { recursive: true, force: true }));
  const put = (path: string, text: string) => {
    mkdirSync(join(repo.dir, path, ".."), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put(GATE_FILE, `const row = {\n  lastActivityAt: "${new Date(GATE_NOW - 16 * DAY).toISOString()}",\n};\n`);
  put("scripts/source-size-baseline.json", "{}\n");
  put("scripts/comment-load-baseline.json", "{}\n");
  put("scripts/learnings-budget-baseline.json", '{"measuredChars":0,"measuredActiveEntries":0}\n');
  put(".github/workflows/ci-gate.yml", "jobs:\n  ci-gate:\n    env:\n      REQUIRED: '[]'\n      ADVISORY: '[]'\n");
  put("plan/tasks.yaml", "[]\n");
  put("test/expiring-fixture-census.test.ts", "export {};\n");
  repo.git("add", ".");
  repo.git("commit", "-qm", "seed the gate fixture");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const off of ["tighten", "refresh", "demote", "compress", "headroom"]) put(`state/GATE_OFF-${off}`, "");
  const deps = {
    repoRoot: repo.dir, stateDir: join(repo.dir, "state"), clock: fixedClock(GATE_NOW), seed: 1, log: () => {},
    openWorkspace: () => { throw new Error("inventory must not open a workspace"); },
  };
  const sources: GateDefuseSources = {
    thresholdDays: 30, runSuite: (_file, shiftDays) => shiftDays < 1, repairRules: [census],
    repairObservations: () => [{ pair: censusPair, repairDiff: dodge }],
    // The awaited pass reads open PRs over its exec seam (defuse) and its gh JSON seam (false positive): none open.
    ...(awaited ? { ghJson: async () => [], execFile: (cmd: string, args: string[], options: { cwd: string; encoding: "utf8" }) =>
      cmd === "git" ? execFileSync(cmd, args, options) : "[]" } : { openOrigins: () => [] }),
    ...(opsSnapshot === undefined ? {} : { opsSnapshot }),
  };
  const spec = gateGardenSpec(deps, await loadGateProbes(REPO_ROOT), sources);
  const inv = awaited ? await spec.inventoryAsync!() : spec.inventory();
  return inv.candidates.map((a) => a.target).sort();
}

test("W1-T14834 criterion 1: the gate gardener files nothing for a defuse or false positive only the ops catalog holds", async (t) => {
  const both = okSnapshot(opsTask("W1-T88300", DEFUSE_ORIGIN), opsTask("W1-T88301", FALSE_POSITIVE_ORIGIN));
  assert.deepEqual(await gateInventory(t, both), [], "both filings are held by ops records");
  assert.deepEqual(await gateInventory(t, both, true), [], "the daemon's awaited pass holds them the same way");
  assert.deepEqual(await gateInventory(t, okSnapshot(opsTask("W1-T88300", DEFUSE_ORIGIN))), [FALSE_POSITIVE_ORIGIN]);
  const merged = okSnapshot(retired(opsTask("W1-T88300", DEFUSE_ORIGIN, "merged")), retired(opsTask("W1-T88301", FALSE_POSITIVE_ORIGIN, "merged")));
  assert.deepEqual(await gateInventory(t, merged), [], "catalog membership holds both origins after their ops records are merged");
  assert.deepEqual(await gateInventory(t, merged, true), []);
});

test("W1-T14834 criterion 2: the gate gardener files unheld findings exactly as before", async (t) => {
  const baseline = await gateInventory(t, undefined);
  assert.deepEqual(baseline, [DEFUSE_ORIGIN, FALSE_POSITIVE_ORIGIN], "positive control: with no ops catalog both file");
  assert.deepEqual(await gateInventory(t, undefined, true), baseline, "the awaited pass's default ops read (no destination) files both");
  for (const [name, read] of UNHELD) {
    assert.deepEqual(await gateInventory(t, read()), baseline, name);
  }
});

// --- opportunity intake ----------------------------------------------------------------------------

const INTAKE_CLOCK = fixedClock(Date.parse("2026-10-02T12:00:00Z"));
const DEBT = `**(j) THE STANDING DEBT LINE — EACH ENTRY WITH ITS AGE IN CYCLES (R51-5's arm).**
**(1)** repair the mapping reader — **AGE: 3 cycles**.
**One entry is open, with a combined dwell of 3 cycles** (**P71**).
`;

/** One intake pass over the daemon's awaited ports, on a checkout whose standing debt yields `standing-debt:1`. */
async function intakePass(t: TestContext, read: Read | undefined) {
  const root = tmp(t, "intake");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "plan"));
  mkdirSync(join(root, ".git", "objects"), { recursive: true });
  mkdirSync(join(root, ".git", "refs", "heads"), { recursive: true });
  writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
  writeFileSync(join(root, ".git", "config"), '[remote "origin"]\nurl = https://github.com/acme/app.git\n');
  writeFileSync(join(root, "MASTER-PLAN.md"), DEBT);
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  writeFileSync(join(root, "plan", "policy.yaml"), "{}\n");
  const landings: string[] = [];
  const garden = {
    repoRoot: root, stateDir, clock: INTAKE_CLOCK, log: () => {},
    openWorkspace: async () => ({ root, dispose: async () => {},
      land: async (o: { title: string }) => (landings.push(o.title), "https://github.com/acme/app/pull/42") }),
  };
  const ports = await openOpportunityIntakePorts(garden, {
    readPulls: () => [[]], readCodeql: () => ({ ok: true, alerts: [] }), readFriction: () => ({ records: [] }),
    riskJudge: async () => ({ verdict: "low", confidence: 1, reasons: ["bounded reader repair"] }),
    ...(read === undefined ? {} : { opsSnapshot: read() }),
  });
  const result = await runOpportunityIntake(ports);
  return { landings, status: result.status, deduped: result.deduped };
}

test("W1-T14834 criterion 1: opportunity intake files nothing for a candidate only the ops catalog holds", async (t) => {
  const held = await intakePass(t, () => okSnapshot(opsTask("W1-T88400", "standing-debt:1", "queued", "app")));
  assert.deepEqual(held.landings, [], "the ops record already carries the candidate's source");
  assert.deepEqual(held.deduped, ["standing-debt:1"]);
  assert.equal(held.status, "empty");
  const merged = await intakePass(t, () => okSnapshot(opsTask("W1-T88400", "standing-debt:1", "merged", "app")));
  assert.deepEqual(merged.landings, [], "catalog membership holds the candidate after the ops record is merged");
  assert.deepEqual(merged.deduped, ["standing-debt:1"]);
});

test("W1-T14834 criterion 2: opportunity intake files an unheld candidate exactly as before", async (t) => {
  const baseline = await intakePass(t, undefined);
  assert.equal(baseline.landings.length, 1, "positive control: with the default ops read (no destination) the candidate files");
  assert.equal(baseline.status, "promoted");
  for (const [name, read] of UNHELD) {
    const pass = await intakePass(t, read);
    assert.deepEqual(pass, baseline, name);
  }
});
