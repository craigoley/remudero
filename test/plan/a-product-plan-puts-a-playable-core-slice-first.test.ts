import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { stringify } from "yaml";
import { planArchitectPrompt } from "#src/lib/plan-architect.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import {
  productCasePlanText, productPlanOrigin, ProductPlanOperationService, verifyProductPlanEvidence, type ProductPlanVerification,
} from "#src/lib/product-plan-operation.js";
import { ghShim, type GhShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const actor = "clerk:alice";
const head = "a".repeat(40);
const reviewed = "b".repeat(40);
const merge = "c".repeat(40);
const reviewer = "remudero-fleet[bot]";
const slug = "repos/example/arena";
const proposal = "https://github.com/example/arena/pull/7";
const repository = { provider: "github", id: 42, owner: "example", name: "arena", defaultBranch: "main",
  visibility: "public", verifiedAt: "2026-10-26T00:00:00.000Z" } as const;
const brief = {
  idea: "A small arena game.\r\nWin by reaching the flag; lose when time runs out. 🎮",
  constraints: ["Keep the exact wording: \"one match\".\nNo account required."],
  resourceEnvelope: { budgetUsd: 20, maxConcurrentBuilds: 1, existingSetupOnly: true },
};

type Task = { id: string; depends_on?: string[]; design: string };
const shardOf = (task: Task) => `plan/tasks.d/${task.id}-x.yaml`;

/** The shared `gh` shim, run directly as the `text` port: the default transport paces every call. */
function scriptedReads(t: TestContext) {
  const shim = ghShim();
  t.after(() => rmSync(shim.dir, { recursive: true, force: true }));
  const text = async (args: string[]) => (await promisify(execFile)(join(shim.dir, "gh"), args)).stdout;
  return { shim, text };
}

/** The plan pull request's reads: each task is one shard that the pull request adds. */
function servePlanPull(shim: GhShim, tasks: Task[]) {
  const route = (when: string, body: unknown) => shim.addRoute({ when, stdout: typeof body === "string" ? body : JSON.stringify(body) });
  // The shim takes the newest matching route, so `pulls/7` goes in before its own sub-routes.
  route(`${slug}/pulls/7`, { number: 7, merged_at: repository.verifiedAt, merge_commit_sha: merge,
    base: { ref: "main", repo: { id: repository.id } }, head: { sha: reviewed } });
  route(`${slug}/pulls/7/files`, tasks.map((task) => ({ filename: shardOf(task), status: "added" })));
  route(`${slug}/pulls/7/reviews`, []);
  route(`${slug}/commits/${reviewed}/status`, { statuses: [{ context: "remudero-review", state: "success",
    creator: { login: reviewer, type: "Bot" } }] });
  route(`${slug}/contents/plan/tasks.d?ref=${head}`, tasks.map((task) => ({ name: `${task.id}-x.yaml` })));
  for (const task of tasks) {
    for (const ref of [head, reviewed, merge]) route(`${slug}/contents/${shardOf(task)}?ref=${ref}`, stringify([task]));
  }
}

/** A product with one plan handed to the planner; `opens` makes that run's plan pull request visible in the ledger. */
async function planned(t: TestContext, options: { existing?: boolean } = {}) {
  const { shim, text } = scriptedReads(t);
  shim.addRoute({ when: `${slug}/contents/plan/tasks.d?ref=${head}`, stdout: JSON.stringify(options.existing ? [{ name: "ARENA-T1-first.yaml" }] : []) });
  const root = ownedFixtureDir(t, "product-plan-core-slice").dir;
  const store = new ProductIntentStore({ root });
  const saved = store.write(actor, { version: "product-intent-v1", requestId: "seed-product-00001", expectedRevision: 0, brief });
  assert.ok(saved.ok);
  const id = saved.value.receipt.productId;
  assert.ok(store.transition(actor, { version: "product-intent-v1", requestId: "bind-product-00001", id,
    expectedRevision: 1, expectedObjectiveRevision: 1, repository }).ok);
  const calls: Array<{ operationId: string; brief: string; mode: "create" | "clarify" }> = [];
  let opens = false;
  const service = new ProductPlanOperationService({
    root, store, ledgerPath: join(root, "ledger.ndjson"),
    provider: { read: async () => ({ state: "found", repository }) },
    target: { runnerRegistered: () => true, inspect: async () => ({ enrolled: true, head, readmeOnly: false }) },
    checkout: () => join(root, "target"), bootstrapConfirmed: () => true,
    runnerConfig: async () => ({ state: "present", head, path: ".remudero/mounts.yaml", digest: "0".repeat(64) }),
    text,
    readLedgerLines: async () => {
      const call = calls[0];
      if (!opens || !call) return { ok: true, rawLines: [] };
      const ts = new Date().toISOString();
      const task_id = `product-plan:${call.operationId}`;
      const run = { ts, run_id: "PLAN-create-1", task_id: `PLAN-${call.mode}`, lane: "plan" };
      return { ok: true, rawLines: [
        { ts, task_id, step: "ratify.cli_started", pid: process.pid },
        { ...run, step: "plan.start", mode: call.mode, brief: call.brief },
        { ...run, step: "pr.opened", pr_url: proposal },
      ].map((row) => JSON.stringify(row)) };
    },
    gateway: { productPlan: async (call) => { calls.push(call); return { outcome: "queued" }; } },
  });
  const command = { requestId: "plan-product-00001", productId: id, expectedRevision: 2, expectedObjectiveRevision: 1 };
  const first = await service.execute(actor, command);
  assert.ok(first.ok, JSON.stringify(first));
  assert.equal(calls.length, 1);
  const product = () => { const read = store.read(actor, id); assert.ok(read.ok); return read.value; };
  const { planEvidenceId } = first.value.observation;
  const design = (line = "") => `${line}\n${productCasePlanText(brief)}\n\nTask origin: ${productPlanOrigin(id, planEvidenceId)}`;
  const verify = (tasks: Task[], over: Partial<ProductPlanVerification> = {}) => {
    servePlanPull(shim, tasks);
    return verifyProductPlanEvidence({
      product: product(), planEvidenceId, taskId: tasks[0]!.id, purpose: "record", pullRequest: 7, targetHead: head,
      trustedReviewer: reviewer, text, task: { origin: productPlanOrigin(id, planEvidenceId), budgetUsd: 10 }, ...over,
    });
  };
  const propose = async () => {
    opens = true;
    const result = await service.execute(actor, command);
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(result.value.observation.state, "proposed");
    return product().stageEvidence.find((item) => item.id.endsWith(":proposed"))!.references.map((item) => item.label);
  };
  return { sent: calls[0]!.brief, mode: calls[0]!.mode, shim, product, design, verify, propose };
}

test("W1-T14599: the planner brief asks for a playable core slice first", async (t) => {
  for (const existing of [false, true]) {
    const { sent, mode } = await planned(t, { existing });
    assert.equal(mode, existing ? "clarify" : "create");
    assert.ok(planArchitectPrompt(mode, sent, "core-slice-test").includes(sent), "the native planner consumes the hand-off's brief");
    assert.match(sent, /first dependency-free task a playable vertical slice of the approved brief's core experience/);
    assert.match(sent, /for a game: one match that can be won or lost/);
    assert.match(sent, /In every task's design, write one line that starts `Core slice:` and states which part of that experience/);
  }
});

test("W1-T14599: a plan with no core slice first is refused with a reason", async (t) => {
  const f = await planned(t);
  const reason = 'first free task ARENA-T2 names no core slice; add a "Core slice:" line to its design';
  // T10 sorts before T2 as text, and T1 waits on T2: the first free task is T2.
  const plan = (line?: string): Task[] => [
    { id: "ARENA-T10", design: f.design("Core slice: a scoreboard") },
    { id: "ARENA-T1", depends_on: ["ARENA-T2"], design: f.design("Core slice: a timer") },
    { id: "ARENA-T2", depends_on: [], design: f.design(line) },
  ];
  for (const line of [undefined, "Core slice:   "]) {
    assert.deepEqual(await f.verify(plan(line)), { ok: false, code: "plan_not_approved", reason });
  }
  const named = await f.verify(plan("Core slice: one match that can be won or lost"));
  assert.ok(named.ok, JSON.stringify(named));
  // An admission does not judge a recorded plan again.
  const admitted = await f.verify(plan(), { purpose: "admit" });
  assert.ok(admitted.ok, JSON.stringify(admitted));
});

test("W1-T14599: the open proposal carries the refusal reason on the product", async (t) => {
  const refused = await planned(t);
  servePlanPull(refused.shim, [{ id: "ARENA-T1", design: "Build a menu." }]);
  const labels = ["Plan proposal", 'Plan refused: first free task ARENA-T1 names no core slice; add a "Core slice:" line to its design'];
  assert.deepEqual(await refused.propose(), labels);
  assert.deepEqual(await refused.propose(), labels, "a replay keeps the one recorded review");

  const accepted = await planned(t);
  servePlanPull(accepted.shim, [{ id: "ARENA-T1", design: "Core slice: one match." }]);
  assert.deepEqual(await accepted.propose(), ["Plan proposal"]);

  const unread = await planned(t);
  unread.shim.addRoute({ when: `${slug}/pulls/7`, stdout: "not-json" });
  assert.deepEqual(await unread.propose(), ["Plan proposal", "Core slice not checked: the plan proposal was unreadable"]);
});

test("W1-T14599: the approved brief text is unchanged", async (t) => {
  const { sent, product } = await planned(t);
  assert.match(sent, /Core experience first:/);
  const expected = "Approved product brief:\n" + JSON.stringify({ constraints: brief.constraints, idea: brief.idea,
    resourceEnvelope: { budgetUsd: 20, existingSetupOnly: true, maxConcurrentBuilds: 1 } }, null, 2);
  const carried = /(?:^|\n)(Approved product brief:\n\{\n(?: {2}[^\n]*\n)+\})(?=\n|$)/.exec(sent)?.[1];
  assert.deepEqual(Buffer.from(carried!), Buffer.from(expected));
  assert.deepEqual(product().brief, brief);
});
