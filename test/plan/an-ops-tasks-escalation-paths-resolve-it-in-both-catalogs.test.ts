import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { renderIssueBody, type Escalation, type IssueGateway } from "#src/lib/escalate.js";
import { catalogReferentPlan } from "#src/lib/escalation-referent.js";
import { pendingKicks } from "#src/lib/fleet-control.js";
import { classifyIssue } from "#src/lib/issue-revalidation-garden.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { loadPlanFromYaml, type Plan } from "#src/lib/plan.js";
import type { GitHub } from "#src/lib/status.js";
import { runEscalationReconcile } from "#src/lib/sweep.js";
import { buildEscalationReconcileCandidates, createTickReadProducer, type EscalationIntake } from "#src/lib/tick-read-worker.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { withGhShim } from "#test/helpers/gh-shim.js";

const owner = "fixture-owner", repo = "remudero";
const codeRepository = `https://github.com/${owner}/${repo}`;
const publicId = "W1-T1", opsId = "W1-T2", rekickId = "W1-T3";
const taskYaml = (id: string, pr?: number) =>
  `- {id: ${id}, title: Fixture ${id}, repo: ${repo}, type: implement, status: queued, files: [src/fixture.ts]${pr === undefined ? "" : `, pr: ${pr}`}}\n`;
const publicPlan = loadPlanFromYaml(taskYaml(publicId, 41), "public.yaml");
const opsYaml = taskYaml(opsId, 42);
const opsPlan = loadPlanFromYaml(opsYaml, "ops.yaml");
const snapshot = (plan: Plan): OpsCatalogSnapshot => ({
  outcome: "ok", plan,
  counts: { treeEntries: 2, shards: 0, bytes: Buffer.byteLength(opsYaml), passes: 1, fetchedObjects: [4], cachedObjects: 0 },
});

const escalation = (taskId: string): Escalation => ({
  class: "BLOCKED", taskId, summary: "Build stalled", detail: "The build has stopped.",
  options: [{ label: "Retry", detail: "Retry the task once." }], recommendation: "Retry",
});
const openedAt = new Date().toISOString();
const issue = (taskId: string, number: number) => ({
  number, url: `${codeRepository}/issues/${number}`, title: "Build stalled", body: renderIssueBody(escalation(taskId)),
  state: "open", labels: ["needs-human"], createdAt: openedAt, updatedAt: openedAt,
});
const publicIssue = issue(publicId, 1), opsIssue = issue(opsId, 2);
const github: GitHub = {
  prByRef: number => number === 41 || number === 42 ? { number, state: "MERGED", url: `${codeRepository}/pull/${number}` } : null,
  findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined,
};
const needsHumanIssues = (...rows: ReturnType<typeof issue>[]): IssueGateway => ({
  create: () => assert.fail("reconciliation must never open an issue"),
  listOpen: label => label === "needs-human" ? rows : [],
});

function fixture(t: TestContext) {
  const root = makeTempDir("t14830-escalation");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stateDir = join(root, "state"), ledgerPath = join(stateDir, LEDGER_FILENAME);
  mkdirSync(stateDir);
  mkdirSync(join(root, "plan"));
  writeFileSync(join(root, "plan", "tasks.yaml"), taskYaml(publicId, 41));
  return { root, stateDir, ledgerPath };
}

function reconcile(plan: Plan, ledgerPath: string, ...issues: ReturnType<typeof issue>[]) {
  let intake: EscalationIntake | undefined;
  const candidates = buildEscalationReconcileCandidates(owner, repo, plan, ledgerPath, undefined, {
    issues: needsHumanIssues(...issues), github, evidenceRootFor: () => undefined, onIntake: value => { intake = value; },
  });
  return { candidates, intake };
}

test("W1-T14830 criterion 1: an ops-only task's issue becomes a candidate and retires on implementation merge", async t => {
  const { ledgerPath } = fixture(t);
  const before = reconcile(publicPlan, ledgerPath, opsIssue);
  assert.deepEqual(before.candidates, []);
  assert.equal(before.intake?.droppedNoReferent, 1);

  const plan = catalogReferentPlan(publicPlan, snapshot(opsPlan));
  assert.equal(plan.byId.get(opsId), opsPlan.byId.get(opsId));
  const { candidates, intake } = reconcile(plan, ledgerPath, opsIssue);
  assert.equal(intake?.droppedNoReferent, 0);
  assert.deepEqual(candidates.map(c => [c.taskId, c.issueNumber, c.derived.prNumber, c.derived.merged]), [[opsId, 2, 42, true]]);
  const closed: string[] = [];
  const summary = await runEscalationReconcile(candidates, {
    ledgerPath, runId: "test-reconcile", closeIssue: url => { closed.push(url); }, appendLine: () => {},
  });
  assert.equal(summary.closed, 1);
  assert.deepEqual(closed, [opsIssue.url]);
});

test("W1-T14830 criterion 2: public candidates stay identical and an unreadable snapshot returns the public plan", t => {
  const { ledgerPath } = fixture(t);
  const before = reconcile(publicPlan, ledgerPath, publicIssue);
  assert.equal(before.candidates.length, 1);
  assert.deepEqual(reconcile(catalogReferentPlan(publicPlan, snapshot(opsPlan)), ledgerPath, publicIssue), before);

  const duplicate = loadPlanFromYaml(taskYaml(publicId, 99) + opsYaml, "duplicate-ops.yaml");
  const composed = catalogReferentPlan(publicPlan, snapshot(duplicate));
  assert.equal(composed.byId.get(publicId), publicPlan.byId.get(publicId));
  assert.equal(composed.byId.get(opsId), duplicate.byId.get(opsId));
  assert.deepEqual(reconcile(composed, ledgerPath, publicIssue), before);

  const unreadable: OpsCatalogSnapshot = { outcome: "unreadable", counts: snapshot(opsPlan).counts };
  assert.equal(catalogReferentPlan(publicPlan, unreadable), publicPlan);
  assert.equal(catalogReferentPlan(publicPlan, undefined), publicPlan);
});

test("production escalation reads use the configured ops catalog for reconcile, revalidation and rekick", async t => {
  const { buildEscalationTriageRuntime, issueRevalidationRunTaskPorts } = await import("#src/" + "run-task.js");
  const { root, stateDir, ledgerPath } = fixture(t);
  const destination = "fixture-private/ops";
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: destination, kinds: [] }));
  const prefix = `api repos/${destination}`;
  const commit = "1".repeat(40), rootTree = "2".repeat(40), planTree = "3".repeat(40);
  const text = opsYaml + taskYaml(rekickId);
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(text)}\0${text}`).digest("hex");
  const routes = [
    [`${prefix}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${prefix}/git/commits/${commit}`, { sha: commit, tree: { sha: rootTree } }],
    [`${prefix}/git/trees/${rootTree}`, { sha: rootTree, truncated: false, tree: [{ path: "plan", type: "tree", mode: "040000", sha: planTree }] }],
    [`${prefix}/git/trees/${planTree}`, { sha: planTree, truncated: false, tree: [{ path: "tasks.yaml", type: "blob", mode: "100644", sha: blob }] }],
    [`${prefix}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }],
    [prefix, { id: 42, full_name: destination, default_branch: "main" }],
  ].map(([when, value]) => ({ when: String(when), stdout: JSON.stringify(value) }));

  await withGhShim(routes, async shim => {
    const config = { root } as Parameters<typeof createTickReadProducer>[0]["config"];
    const rows = [publicIssue];
    const issues = { ...needsHumanIssues(), listOpen: (label: string) => label === "needs-human" ? rows : [] };
    const read = createTickReadProducer({ owner, repo, config, ledgerPath, checkoutRoot: root }, {
      fetch: () => [], github, issues, evidenceRootFor: () => undefined,
    });
    const publicOnly = await read({ plan: publicPlan });
    assert.deepEqual(publicOnly.escalationCandidates.map(c => c.taskId), [publicId]);
    assert.equal(shim.calls().some(call => call.startsWith(prefix)), false);

    rows.push(opsIssue);
    const facts = await read({ plan: publicPlan });
    assert.deepEqual(facts.escalationCandidates.map(c => c.taskId), [publicId, opsId], shim.calls().join("\n"));
    assert.deepEqual(facts.escalationCandidates[0], publicOnly.escalationCandidates[0]);
    assert.equal(facts.escalationIntake?.droppedNoReferent, 0);
    assert.deepEqual(facts.plan, publicPlan);

    const revalidation = issueRevalidationRunTaskPorts({ owner, repo, repoRoot: root, stateDir, log: () => {} }, {
      reconcile: { github, evidenceRootFor: () => undefined },
    });
    assert.equal(classifyIssue(opsIssue, revalidation.hasReferent), "escalation");
    await revalidation.refreshReferentPlan();
    assert.equal(classifyIssue(opsIssue, revalidation.hasReferent), "referent");
    assert.equal((await revalidation.referentVerdicts([opsIssue])).get(opsIssue.number)?.verdict, "resolved");

    const triage = buildEscalationTriageRuntime({ owner, repo, root, config }, {
      readPolicy: () => ({ escalationTriage: { mode: "act", maxAutoResolvesPerPass: 1 } }),
    })({ ledgerPath, issues, runId: "test-rekick" });
    assert.match(await triage.execute!.rekick_once!(escalation(rekickId)), /one dispatch requested/);
    assert.deepEqual(pendingKicks(root).map(({ taskId, origin, repo }) => ({ taskId, origin, repo })), [
      { taskId: rekickId, origin: "escalation-triage", repo },
    ]);
    assert.ok(shim.calls().some(call => call.startsWith(`${prefix}/git/ref/heads/main`)));
  });
});
