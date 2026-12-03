import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { recordBranchUpdate } from "#src/lib/branch-update.js";
import { fixedClock } from "#src/lib/clock.js";
import { FLOW_REPORT_FILE, FLOW_STATE_FILE, FLOW_WOULD_FILE_STEP, type FlowStageStat } from "#src/lib/flow-gardener.js";
import { flowGardenPass, MANAGED_FLOW_GARDEN_ENV, registeredGardenEnabled, registeredGardenTargetArgs } from "#src/lib/garden-registry.js";
import { applyOperatorMergeHold } from "#src/lib/operator-merge-hold.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";

const now = Date.parse("2026-11-23T12:00:00Z");
const minute = 60_000;
const at = (minutesAgo: number) => new Date(now - minutesAgo * minute).toISOString();
const managed = { owner: "acme", repo: "consumer", isSelf: false };

function merged(repo: string, number: number, head: string) {
  const pr_url = `https://github.com/acme/${repo}/pull/${number}`;
  return [
    { step: "pr.opened", ts: at(210), pr_url, head_sha: head },
    { step: "pr.terminal", ts: at(30), pr_url, pr_number: number, state: "merged", merged_at: at(30) },
  ];
}

function fixture(t: FixtureScope, additionalOpen: Record<string, unknown>[] = []) {
  const { dir: root } = ownedFixtureDir(t, "managed-flow");
  const stateDir = join(root, "state");
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const reads: string[][] = [];
  const readJson = async (args: string[]) => {
    reads.push(args);
    if (args[1] !== "graphql") {
      return { workflow_runs: [{ status: "completed", conclusion: "success", run_started_at: at(60), updated_at: at(55) }] };
    }
    const pageInfo = { hasNextPage: false };
    const empty = { issueCount: 0, pageInfo, nodes: [] };
    const nodes = [{ number: 7, createdAt: at(180), updatedAt: at(20), headRefOid: "open-head", headRefName: "operator-fix",
      mergeable: "MERGEABLE", commits: { nodes: [{ commit: { oid: "open-head", statusCheckRollup: { state: "FAILURE" } } }] } }, ...additionalOpen];
    return { data: { repository: { pullRequests: { totalCount: nodes.length, pageInfo, nodes } }, created: empty, closed: empty } };
  };
  const fields = (step: string) => events.filter((e) => e.step === step).map((e) => e.fields);
  const log = (step: string, extra: Record<string, unknown> = {}) => { events.push({ step, fields: extra }); };
  return { root, stateDir, events, fields, reads, readJson, log, clock: fixedClock(now) };
}

test("W1-T13592 criterion 1: flow is enabled for a managed target and its pass receives the target argv", () => {
  const optedIn = { [MANAGED_FLOW_GARDEN_ENV]: "shadow" };
  assert.equal(registeredGardenEnabled("flow", false, optedIn), true);
  assert.equal(registeredGardenEnabled("flow", true, optedIn), true, "self still runs flow");
  // Without the shadow opt-in a managed target's inventory stays issue-revalidation alone; any other value is not an opt-in.
  assert.equal(registeredGardenEnabled("flow", false, {}), false);
  assert.equal(registeredGardenEnabled("flow", false, { [MANAGED_FLOW_GARDEN_ENV]: "act" }), false);
  assert.equal(registeredGardenEnabled("issue-revalidation", false, {}), true);
  assert.equal(registeredGardenEnabled("plan", false, optedIn), false, "the opt-in names flow only");
  assert.deepEqual(registeredGardenTargetArgs("flow", managed), ["--repo", "acme/consumer"]);
});

test("W1-T13592 criterion 2: the managed pass scopes evidence, tags rows, and records candidates without filing", async (t) => {
  const h = fixture(t);
  const other = merged("other", 101, "other-head");
  writeLedger([
    ...other, ...merged("consumer", 101, "consumer-101"), ...merged("consumer", 102, "consumer-102"), ...merged("consumer", 103, "consumer-103"),
    { step: "fix.done", ts: at(10), task_id: "PR-7", repair_pr_url: "https://github.com/acme/other/pull/7", head_sha: "open-head" },
  ], { dir: h.stateDir });
  let workspaces = 0;
  let mints = 0;
  const deps = { stateDir: h.stateDir, repoRoot: h.root, clock: h.clock, log: h.log,
    openWorkspace: () => { workspaces++; throw new Error("shadow opened a workspace"); } };
  const mint = () => { mints++; throw new Error("shadow minted a task id"); };
  const consumer = flowGardenPass(deps, managed.owner, managed.repo, mint, { shadow: true, readJson: h.readJson });
  const otherPass = flowGardenPass(deps, managed.owner, "other", mint, { shadow: true, readJson: h.readJson });

  assert.equal(consumer.due(), true);
  await consumer();
  assert.equal(consumer.due(), false);
  assert.equal(otherPass.due(), true);
  assert.equal(h.fields("flow.report")[0]?.prs_current, 3);
  assert.equal(h.fields("flow.open_queue_shadow")[0]?.status, "OBSERVED");
  assert.deepEqual(h.fields("flow.would_file").map(({ key, mode }) => [key, mode]), [
    ["code:time_to_merge:all", "shadow"], ["open-repair-wait", "shadow"],
  ]);
  assert.deepEqual(h.reads.filter((args) => args[1] !== "graphql").map((args) => args[1]), [101, 102, 103].map(
    (pr) => `repos/acme/consumer/actions/workflows/ci.yml/runs?head_sha=consumer-${pr}&per_page=20`,
  ));
  assert.match(h.reads.find((args) => args[1] === "graphql")![3]!, /repository\(owner:"acme",name:"consumer"\)/);
  assert.ok(h.events.every(({ fields }) => fields.repository === "acme/consumer"));

  await consumer();
  await otherPass();
  assert.equal(otherPass.due(), false);
  assert.equal(h.fields("flow.report").length, 2);
  assert.equal(h.fields("flow.report")[1]?.prs_current, 1);
  assert.equal(h.fields("flow.report")[1]?.repository, "acme/other");
  assert.equal(h.fields("flow.would_file").length, 2, "the other repo's repair receipt applies only to its PR");
  assert.equal(h.fields("flow.regression_filed").length, 0);
  assert.deepEqual([workspaces, mints], [0, 0]);
  assert.equal(existsSync(join(h.stateDir, FLOW_STATE_FILE)), false);
  assert.equal(existsSync(join(h.stateDir, FLOW_REPORT_FILE)), false);
});

test("managed flow counts branch updates and plan repairs and honours the instance's standing holds", async (t) => {
  const h = fixture(t, [8, 9].map((number) => ({ number, createdAt: at(180), updatedAt: at(20),
    headRefOid: `head-${number}`, headRefName: "operator-fix", mergeable: "MERGEABLE",
    commits: { nodes: [{ commit: { oid: `head-${number}`, statusCheckRollup: { state: "SUCCESS" } } }] } })));
  const mergedUrl = "https://github.com/acme/consumer/pull/101";
  const ledger = writeLedger([
    { step: "daemon.target", ts: at(20_001), run_id: "DAEMON-1", gateway: "acme/other", repo: "other" },
    { step: "daemon.target", ts: at(20_000), run_id: "DAEMON-2", gateway: "acme/consumer", repo: "consumer" },
    ...merged("consumer", 101, "before"),
    { step: "review.posted", ts: at(200), pr_url: mergedUrl, head_sha: "before", state: "success", review_contract_digest: "same" },
    { step: "review.posted", ts: at(80), pr_url: mergedUrl, head_sha: "after", state: "success", review_contract_digest: "same" },
    ...[8, 9].map((n) => ({ step: "review.posted", ts: at(30), pr_url: `https://github.com/acme/consumer/pull/${n}`,
      task_id: `PR-${n}`, head_sha: `head-${n}`, state: "success" })),
    { step: "fix.dispatch", ts: at(165), run_id: "DAEMON-1", task_id: "PR-7", pr_number: 7, head_sha: "other-head", mode: "plan-conflict" },
    { step: "fix.dispatch", ts: at(25), run_id: "DAEMON-2", task_id: "PR-7", pr_number: 7, head_sha: "prior-head", mode: "plan-conflict" },
    { step: "fix.done", ts: at(10), run_id: "DAEMON-2", task_id: "PR-7", pr_number: 7, head_sha: "prior-head", mode: "plan-conflict", subtype: "success" },
  ], { dir: h.stateDir });
  recordBranchUpdate({ repo: "ACME/consumer", prNumber: 101, via: "sweep:refresh", expectedHeadSha: "before", outcome: "updated" },
    (row) => ledger.append([{ ...row, ts: at(140) }]));
  applyOperatorMergeHold(ledger.path, { action: "engage", prNumber: 8, by: "operator", reason: "hold for review", authority: "interactive-cli" },
    { readLedger: (path) => readLedgerLines(path), appendLedger: (_path, row) => ledger.append([{ ...row, ts: at(15_000) }]) });

  await flowGardenPass({ stateDir: h.stateDir, repoRoot: h.root, clock: h.clock, log: h.log,
    openWorkspace: () => assert.fail("shadow opened a workspace"),
  }, managed.owner, managed.repo, () => assert.fail("shadow minted a task id"), { shadow: true, readJson: h.readJson })();

  const stages = h.fields("flow.report")[0]?.stages as FlowStageStat[];
  assert.deepEqual(stages.find((stage) => stage.key === "code:idle_reviews:via:sweep:refresh")?.current, { n: 1, p50: 1, p90: 1 });
  const queue = h.fields("flow.open_queue_shadow")[0]?.cohort as Record<string, unknown>;
  assert.equal(queue.ready_to_direct_merge, 1, "the held PR is excluded while the other green PR stays ready");
  assert.deepEqual(h.fields("flow.open_repair_ages")[0]?.prs, [{ pr: 7, kind: "red", task_id: null, open_age_ms: 180 * minute,
    first_round_delay_ms: 155 * minute, since_latest_round_ms: 10 * minute, wait_ms: 10 * minute, over_bound: false }]);
  assert.deepEqual(h.fields(FLOW_WOULD_FILE_STEP), []);
});

test("a managed flow retry skips a candidate that the previous pass already ledgered", async (t) => {
  const h = fixture(t);
  const ledger = writeLedger([], { dir: h.stateDir });
  let interrupt = true;
  const pass = flowGardenPass({ stateDir: h.stateDir, repoRoot: h.root, clock: h.clock,
    openWorkspace: () => assert.fail("shadow opened a workspace"),
    log: (step, fields) => {
      h.log(step, fields);
      if (step !== FLOW_WOULD_FILE_STEP) return;
      ledger.append([{ ts: at(0), step, ...fields }]);
      if (interrupt) throw new Error("interrupted after the ledger write");
    },
  }, managed.owner, managed.repo, () => assert.fail("shadow minted a task id"), { shadow: true, readJson: h.readJson });

  await pass();
  assert.equal(pass.due(), true);
  assert.equal(h.fields("flow.gardener_failed")[0]?.repository, "acme/consumer");
  interrupt = false;
  await pass();
  assert.equal(pass.due(), false);
  assert.equal(h.fields(FLOW_WOULD_FILE_STEP).length, 1);
});

test("W1-T13592 criterion 3: the self pass keeps its argv, ledger rows, state files and repair filing", async (t) => {
  const h = fixture(t);
  writeLedger([], { dir: h.stateDir });
  mkdirSync(join(h.root, "plan"));
  writeFileSync(join(h.root, "plan", "tasks.yaml"), "[]\n");
  mkdirSync(join(h.root, "src", "lib"), { recursive: true });
  writeFileSync(join(h.root, "src", "lib", "sweep.ts"), "// fixture\n");
  const filed: string[] = [];
  const mints: string[] = [];
  const pass = flowGardenPass({ stateDir: h.stateDir, repoRoot: h.root, clock: h.clock, log: h.log,
    openWorkspace: () => ({ root: h.root, branch: "flow-garden-1",
      land: ({ paths }) => { filed.push(...paths); return "https://github.com/acme/remudero/pull/900"; }, dispose: () => {} }),
  }, "acme", "remudero", (branch) => { mints.push(branch); return "W1-T9801"; }, { readJson: h.readJson });

  assert.deepEqual(registeredGardenTargetArgs("flow", { owner: "acme", repo: "remudero", isSelf: true, planPath: "plan/tasks.yaml" }), []);
  await pass();
  assert.deepEqual(h.events.map(({ step }) => step), ["flow.open_queue_shadow", "flow.open_repair_ages", "flow.report", "flow.regression_filed"]);
  assert.ok(h.events.every(({ fields }) => !Object.hasOwn(fields, "repository")));
  assert.deepEqual(h.fields("flow.regression_filed"), [
    { key: "open-repair-wait", task_id: "W1-T9801", filing_pr: "https://github.com/acme/remudero/pull/900", slowest: [7] },
  ]);
  assert.deepEqual(mints, ["flow-garden-1"]);
  assert.deepEqual(filed, [join("plan", "tasks.d", "W1-T9801-open-red-and-conflicting-prs-get-a-fix-round-within-the-bound.yaml")]);
  assert.match(readFileSync(join(h.root, filed[0]!), "utf8"), /origin: "flow-regression:open-repair-wait"/);
  assert.match(readFileSync(join(h.stateDir, FLOW_REPORT_FILE), "utf8"), /#7 \| red/);
  assert.equal(JSON.parse(readFileSync(join(h.stateDir, FLOW_STATE_FILE), "utf8")).lastReportDay, at(0).slice(0, 10));
  assert.equal(pass.due(), false);
});
