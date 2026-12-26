// Operator 2026-11-01: "We need something that manages this running as a part of rmd on any repo its managing to keep
// things tidy." The issue-revalidation garden was self-only (registeredGardenEnabled returned isSelf for every garden,
// and the daemon built every garden over self.owner/self.repo), so a consumer repository's stale issues were never
// named. Now it runs on every managed target over THAT repository, never above shadow, with its pacing record and
// verdict history keyed by the repository. Every other garden stays self-only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { FLOW_REPORT_FILE, FLOW_STATE_FILE, flowPassDue } from "#src/lib/flow-gardener.js";
import {
  flowGardenPass, GARDEN_REPO_FLAG, issueRevalidationPolicyForTarget, registeredGardenEnabled, registeredGardenTargetArgs, REGISTERED_GARDEN_NAMES,
} from "#src/lib/garden-registry.js";
import {
  ISSUE_REVALIDATION_VERDICT_STEP, productionIssueRevalidationPorts, runIssueRevalidationGarden, type IssueRevalidationPolicy,
} from "#src/lib/issue-revalidation-garden.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir, type FixtureScope } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// The daemon and garden-child wiring tests (they import run-task.ts) live in
// test/a-gardener-pass-never-runs-on-the-daemon-loop.test.ts.
const NOW = Date.parse("2026-11-01T12:00:00.000Z");
const clock = fixedClock(NOW);
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString();
const ACT: IssueRevalidationPolicy = { mode: "act", maxClosesPerPass: 5 };
const consumer = { owner: "acme", repo: "consumer", isSelf: false };

test("a managed repo runs the issue and flow gardens in shadow: both are enabled off self and name the target", () => {
  for (const name of REGISTERED_GARDEN_NAMES) {
    assert.equal(registeredGardenEnabled(name, false, {}), ["flow", "issue-revalidation", "ci-friction"].includes(name), name);
    if (name !== "inbox") assert.equal(registeredGardenEnabled(name, true, {}), true, `${name} still runs on self`);
  }
  assert.deepEqual(registeredGardenTargetArgs("issue-revalidation", consumer), [GARDEN_REPO_FLAG, "acme/consumer"]);
  assert.deepEqual(registeredGardenTargetArgs("issue-revalidation", { ...consumer, isSelf: true }), [], "a self pass's argv is unchanged");
  assert.deepEqual(registeredGardenTargetArgs("flow", consumer), ["--repo", "acme/consumer"]);
  assert.deepEqual(registeredGardenTargetArgs("flow", { ...consumer, isSelf: true }), [], "a self pass's argv is unchanged");
  assert.deepEqual(registeredGardenTargetArgs("plan", consumer), []);
  // No per-target block exists in policy.yaml: a non-self target is never above shadow, and off stays off.
  assert.equal(issueRevalidationPolicyForTarget(ACT, false).mode, "shadow");
  assert.equal(issueRevalidationPolicyForTarget(ACT, false).maxClosesPerPass, 5);
  assert.equal(issueRevalidationPolicyForTarget({ ...ACT, mode: "off" }, false).mode, "off");
  assert.equal(issueRevalidationPolicyForTarget(ACT, true).mode, "act", "the self repo keeps policy.yaml's mode");
});

test("a managed repo runs the issue garden in shadow: it reads the target's issues, ledgers verdicts and closes nothing", async (t) => {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}managed-garden-state-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const url = (repo: string, n: number) => `https://github.com/acme/${repo}/issues/${n}`;
  const reads: string[][] = [], writes: string[] = [], rows: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const listing = JSON.stringify([{ number: 7, html_url: url("consumer", 7), title: "stale", body: "**Task:** PR-3\n**Class:** BLOCKED\n",
    labels: [], created_at: at(-200), updated_at: at(-100) }]);
  const ports = productionIssueRevalidationPorts({
    owner: "acme", repo: "consumer", stateDir, repoRoot: REPO_ROOT, log: (step, extra = {}) => void rows.push({ step, extra }), clock,
    managedTarget: true, policy: () => issueRevalidationPolicyForTarget(ACT, false),
    hasReferent: () => true,
    referentVerdicts: async () => new Map([[7, { verdict: "resolved" as const, reason: "merged", citation: "PR #3 merged" }]]),
    judgeText: async () => { throw new Error("no judge for a referent issue"); },
    readText: async (args) => { reads.push(args); return args[1]!.includes("/comments") ? "[]" : listing; },
    issues: { closeWithComment: async (u) => void writes.push(`close ${u}`), comment: async (u) => void writes.push(`comment ${u}`) },
    // Both repositories' verdicts share one ledger: only this target's, named by its issue_url, are its history.
    readLedgerRows: () => [
      { ts: at(-2), step: ISSUE_REVALIDATION_VERDICT_STEP, issue_number: 7, issue_url: url("remudero", 7), verdict: "still-true" },
      { ts: at(-3), step: ISSUE_REVALIDATION_VERDICT_STEP, issue_number: 7, issue_url: url("consumer", 7), verdict: "unknown" },
      { ts: at(-1), step: ISSUE_REVALIDATION_VERDICT_STEP, issue_number: 8, verdict: "still-true" },
    ],
  });
  const prior = ports.priorVerdicts();
  assert.deepEqual([...prior.keys()], [7], "an unkeyed row is never a managed target's history");
  assert.equal(prior.get(7)?.verdict, "unknown", "the self repo's issue #7 is not the consumer's #7");
  const summary = await runIssueRevalidationGarden(ports);
  assert.equal(summary.mode, "shadow");
  assert.deepEqual(reads[0], ["api", "repos/acme/consumer/issues?state=open&per_page=100", "--paginate"]);
  assert.deepEqual(writes, [], "shadow writes nothing to the target's GitHub");
  const verdict = rows.find((r) => r.step === ISSUE_REVALIDATION_VERDICT_STEP)!.extra;
  assert.equal(verdict.issue_url, url("consumer", 7));
  assert.equal(verdict.verdict, "resolved");
  assert.equal(verdict.acted, false);
});

// W1-T15974: the flow garden joins issue-revalidation as a per-target garden. The daemon and child wiring (which import
// run-task.ts) are proven in test/a-gardener-pass-never-runs-on-the-daemon-loop.test.ts.
const flowNow = Date.parse("2026-11-23T12:00:00Z");
const flowAt = (minutesAgo: number) => new Date(flowNow - minutesAgo * 60_000).toISOString();

function flowFixture(t: FixtureScope) {
  const { dir: root } = ownedFixtureDir(t, "managed-flow-shadow");
  const stateDir = join(root, "state");
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const readJson = async (args: string[]) => {
    if (args[1] !== "graphql") return { workflow_runs: [] };
    const empty = { issueCount: 0, pageInfo: { hasNextPage: false }, nodes: [] };
    const nodes = [{ number: 7, createdAt: flowAt(180), updatedAt: flowAt(20), headRefOid: "open-head", headRefName: "operator-fix",
      mergeable: "MERGEABLE", commits: { nodes: [{ commit: { oid: "open-head", statusCheckRollup: { state: "FAILURE" } } }] } }];
    return { data: { repository: { pullRequests: { totalCount: 1, pageInfo: { hasNextPage: false }, nodes } }, created: empty, closed: empty } };
  };
  return { root, stateDir, events, readJson, clock: fixedClock(flowNow),
    log: (step: string, extra: Record<string, unknown> = {}) => { events.push({ step, fields: extra }); } };
}

test("a managed repo runs the issue and flow gardens in shadow: the flow pass files nothing and keys its state by repository", async (t) => {
  const h = flowFixture(t);
  writeLedger([], { dir: h.stateDir });
  let mints = 0, workspaces = 0;
  const pass = flowGardenPass({ stateDir: h.stateDir, repoRoot: h.root, clock: h.clock, log: h.log,
    openWorkspace: () => { workspaces++; throw new Error("shadow opened a workspace"); } },
  "acme", "consumer", () => { mints++; throw new Error("shadow minted a task id"); }, { shadow: true, readJson: h.readJson });
  const keyed = join(h.stateDir, "flow-gardener", encodeURIComponent("acme/consumer"));

  assert.equal(pass.due(), true);
  await pass();
  assert.deepEqual([mints, workspaces], [0, 0]);
  assert.equal(h.events.filter((e) => e.step === "flow.regression_filed").length, 0);
  assert.ok(h.events.some((e) => e.step === "flow.would_file"), "the candidate is ledgered, not filed");
  assert.ok(h.events.every((e) => e.fields.repository === "acme/consumer"), "every row names the repository");
  assert.equal(existsSync(join(keyed, FLOW_STATE_FILE)), true, "the state file is keyed by the repository");
  assert.equal(existsSync(join(keyed, FLOW_REPORT_FILE)), true, "the report file is keyed by the repository");
  assert.equal(existsSync(join(h.stateDir, FLOW_STATE_FILE)), false, "the self state file is untouched");
  assert.equal(existsSync(join(h.stateDir, FLOW_REPORT_FILE)), false, "the self report file is untouched");
  assert.equal(pass.due(), false);
  assert.equal(flowPassDue(h.stateDir, h.clock, "acme/consumer"), false);
  assert.equal(flowPassDue(h.stateDir, h.clock, "acme/other"), true, "another repository's probe is its own");
  assert.equal(flowPassDue(h.stateDir, h.clock), true, "the self probe is its own");
});

test("a managed repo runs the issue and flow gardens in shadow: the self flow pass keeps its argv, files and filing", async (t) => {
  const h = flowFixture(t);
  writeLedger([], { dir: h.stateDir });
  mkdirSync(join(h.root, "plan"));
  writeFileSync(join(h.root, "plan", "tasks.yaml"), "[]\n");
  mkdirSync(join(h.root, "src", "lib"), { recursive: true });
  writeFileSync(join(h.root, "src", "lib", "sweep.ts"), "// fixture\n");
  const filed: string[] = [], mints: string[] = [];
  const pass = flowGardenPass({ stateDir: h.stateDir, repoRoot: h.root, clock: h.clock, log: h.log,
    openWorkspace: () => ({ root: h.root, branch: "flow-garden-1",
      land: ({ paths }) => { filed.push(...paths); return "https://github.com/acme/remudero/pull/900"; }, dispose: () => {} }),
  }, "acme", "remudero", (branch) => { mints.push(branch); return "W1-T9801"; }, { readJson: h.readJson });

  assert.deepEqual(registeredGardenTargetArgs("flow", { owner: "acme", repo: "remudero", isSelf: true, planPath: "plan/tasks.yaml" }), []);
  await pass();
  assert.deepEqual(mints, ["flow-garden-1"]);
  assert.equal(filed.length, 1, "the self pass still files its repair");
  assert.ok(h.events.some((e) => e.step === "flow.regression_filed"));
  assert.ok(h.events.every((e) => !Object.hasOwn(e.fields, "repository")), "self rows carry no repository");
  assert.match(readFileSync(join(h.stateDir, FLOW_REPORT_FILE), "utf8"), /#7 \| red/);
  assert.equal(existsSync(join(h.stateDir, FLOW_STATE_FILE)), true);
  assert.equal(existsSync(join(h.stateDir, "flow-gardener")), false, "no repository-keyed directory on self");
});

test("a managed repo runs the issue and flow gardens in shadow: every other garden stays self-only", () => {
  // ci-friction is per-target since W1-T13689 (its own managed-shadow test pins it); every garden beyond these three is self-only.
  const perTarget = new Set(["flow", "issue-revalidation", "ci-friction"]);
  for (const name of REGISTERED_GARDEN_NAMES) {
    if (perTarget.has(name)) continue;
    assert.equal(registeredGardenEnabled(name, false, {}), false, `${name} is disabled off self`);
    assert.deepEqual(registeredGardenTargetArgs(name, { ...consumer, planPath: "plan/tasks.yaml" }), [], `${name} gets no target arguments`);
  }
});
