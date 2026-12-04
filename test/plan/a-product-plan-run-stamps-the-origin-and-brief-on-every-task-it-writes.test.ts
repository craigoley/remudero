import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";
import { applyPlanProposalCommit, applyPlanProposalCommitAsync, decidePlanArchitect, formatPlanVerdictLine } from "#src/lib/plan-architect.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import {
  productCasePlanText, productPlanOrigin, ProductPlanOperationService, verifyProductPlanEvidence,
  type PlanHandoffPort,
} from "#src/lib/product-plan-operation.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const actor = "clerk:alice";
const reviewer = "remudero-fleet[bot]";
const repository = { provider: "github", id: 42, owner: "example", name: "target", defaultBranch: "main",
  visibility: "public", verifiedAt: "2026-10-26T00:00:00.000Z" } as const;
const brief = { idea: "Check line breaks.\nKeep exact approved wording.", constraints: ["First line\nSecond line"],
  resourceEnvelope: { budgetUsd: 20, maxConcurrentBuilds: 1, existingSetupOnly: true } };
const changed = "plan/tasks.d/TARGET-T1-changed.yaml";
const untouched = "plan/tasks.d/TARGET-T2-untouched.yaml";
const added = "plan/tasks.d/TARGET-T3-added.yaml";
const task = { id: "TARGET-T1", title: "Initial title", origin: "architect", budget_usd: 10, design: "Original design." };

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

async function fixture(t: TestContext, planned = true) {
  const root = ownedFixtureDir(t, "product-plan-stamps").dir;
  const tree = join(root, "target");
  mkdirSync(join(tree, dirname(changed)), { recursive: true });
  git(tree, "init", "-q", "-b", "main");
  git(tree, "config", "user.name", "fixture");
  git(tree, "config", "user.email", "fixture@example.invalid");
  git(tree, "config", "commit.gpgsign", "false");
  const original = stringify([task]);
  const untouchedBytes = Buffer.from("# Preserve this comment and CRLF\r\n- id: TARGET-T2\r\n  title: 'Unchanged'\r\n");
  if (planned) {
    writeFileSync(join(tree, changed), original);
    writeFileSync(join(tree, untouched), untouchedBytes);
  } else {
    writeFileSync(join(tree, "plan", "notes.md"), "Planning starts here\n");
  }
  git(tree, "add", "--", "plan");
  git(tree, "commit", "-q", "-m", "seed");
  const targetHead = git(tree, "rev-parse", "HEAD").trim();
  const store = new ProductIntentStore({ root });
  const saved = store.write(actor, { version: "product-intent-v1", requestId: "seed-product-00001", expectedRevision: 0, brief });
  assert.ok(saved.ok);
  const id = saved.value.receipt.productId;
  assert.ok(store.transition(actor, { version: "product-intent-v1", requestId: "bind-product-00001",
    id, expectedRevision: 1, expectedObjectiveRevision: 1, repository }).ok);

  const gateway = ratifyCliGateway(root, join(root, "logs"), {
    ledgerPath: join(root, "ledger.ndjson"),
    // Run the maintained gateway up to its process boundary and capture the arguments the child would receive.
    freshTree: async (action) => action({ path: root, sha: targetHead }),
    spawn: (_file, args) => {
      assert.ok(Array.isArray(args));
      t.mock.property(process, "argv", [...process.argv.slice(0, 2), ...args]);
      throw new Error("fixture stopped at the CLI process boundary");
    },
  });
  const service = new ProductPlanOperationService({
    root, store, gateway: gateway as PlanHandoffPort,
    provider: { read: async () => ({ state: "found", repository }) },
    target: { runnerRegistered: () => true, inspect: async () => ({ enrolled: true, head: targetHead, readmeOnly: false }) },
    checkout: () => tree, bootstrapConfirmed: () => true,
    runnerConfig: async () => ({ state: "present", head: targetHead, path: ".remudero/mounts.yaml", digest: "0".repeat(64) }),
    text: async () => JSON.stringify(planned ? [{ name: "TARGET-T1-changed.yaml" }] : []),
  });
  const result = await service.execute(actor, { requestId: "plan-product-00001", productId: id, expectedRevision: 2, expectedObjectiveRevision: 1 });
  assert.ok(result.ok, JSON.stringify(result));
  const product = store.read(actor, id);
  assert.ok(product.ok);
  const { mode, planEvidenceId } = result.value.observation;
  assert.equal(mode, planned ? "clarify" : "create");
  assert.equal(process.argv[3], `--mode=${mode}`);
  const origin = productPlanOrigin(id, planEvidenceId);
  return { tree, original, untouchedBytes, product: product.value, planEvidenceId, origin };
}

function verify(f: Awaited<ReturnType<typeof fixture>>, shard: string, head: string) {
  const merge = "2".repeat(40);
  const targetHead = "3".repeat(40);
  const slug = "repos/example/target";
  const routes = new Map<string, string>([
    [`${slug}/pulls/7`, JSON.stringify({ number: 7, merged_at: repository.verifiedAt, merge_commit_sha: merge,
      base: { ref: "main", repo: { id: repository.id } }, head: { sha: head } })],
    [`${slug}/pulls/7/files?per_page=100`, JSON.stringify([{ filename: changed }])],
    [`${slug}/pulls/7/reviews?per_page=100`, JSON.stringify([{ state: "COMMENTED", commit_id: head, user: { login: reviewer } }])],
    [`${slug}/commits/${head}/status`, JSON.stringify({ statuses: [{ context: "remudero-review", state: "success",
      creator: { login: reviewer, type: "Bot" } }] })],
    [`${slug}/contents/plan/tasks.d?ref=${targetHead}`, JSON.stringify([{ name: "TARGET-T1-changed.yaml" }])],
    ...[head, merge, targetHead].map((ref): [string, string] => [`${slug}/contents/${changed}?ref=${ref}`, shard]),
  ]);
  return verifyProductPlanEvidence({
    product: f.product, planEvidenceId: f.planEvidenceId, taskId: task.id, purpose: "record", pullRequest: 7, targetHead,
    trustedReviewer: reviewer, text: async ([, route]) => {
      const response = routes.get(route);
      assert.notEqual(response, undefined, route);
      return response!;
    },
  });
}

test("W1-T14494: a clarify run stamps the brief and origin on every task it changed", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.tree, changed), stringify([{ ...task, title: "Clarified title" }]));
  writeFileSync(join(f.tree, added), stringify([{ ...task, id: "TARGET-T3", design: "New design." }]));
  applyPlanProposalCommit(f.tree, "chore(plan): clarify two tasks");
  for (const [path, design] of [[changed, task.design], [added, "New design."]]) {
    const [stored] = parse(git(f.tree, "show", `HEAD:${path}`));
    assert.equal(stored.design, `${design}\n\n${productCasePlanText(brief)}\n\nTask origin: ${f.origin}`);
    assert.equal(stored.origin, task.origin);
  }
  assert.deepEqual(readFileSync(join(f.tree, untouched)), f.untouchedBytes);
});

test("W1-T14494: an unchanged task shard is left byte-identical", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.tree, "plan", "notes.md"), "Planner notes only\n");
  const decision = decidePlanArchitect({ verdict: { kind: "proposed", summary: "record a note" }, changedFiles: ["plan/notes.md"] });
  assert.match(formatPlanVerdictLine("clarify", decision), /no task is admissible/i);
  const clear = decidePlanArchitect({ verdict: { kind: "clear", note: "already clear" }, changedFiles: [] });
  assert.match(formatPlanVerdictLine("clarify", clear), /no task is admissible/i);
  await applyPlanProposalCommitAsync(f.tree, "chore(plan): record a note");
  assert.deepEqual(readFileSync(join(f.tree, untouched)), f.untouchedBytes);
  assert.equal(git(f.tree, "show", `HEAD:${changed}`), f.original);
});

test("W1-T14494: a stamped task passes the unchanged plan verifier", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.tree, changed), stringify([{ ...task, title: "Clarified title" }]));
  await applyPlanProposalCommitAsync(f.tree, "chore(plan): clarify a task");
  const head = git(f.tree, "rev-parse", "HEAD").trim();
  const verdict = await verify(f, git(f.tree, "show", `HEAD:${changed}`), head);
  assert.ok(verdict.ok, JSON.stringify(verdict));
  assert.equal(verdict.value.receipt?.review, "native-status");
  assert.equal(verdict.value.association?.origin, task.origin);
});

test("W1-T14494: the plan verifier still refuses a task without the brief text", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.tree, changed), stringify([{ ...task, title: "Clarified title" }]));
  await applyPlanProposalCommitAsync(f.tree, "chore(plan): clarify a task");
  const stamped = parse(git(f.tree, "show", `HEAD:${changed}`))[0];
  assert.equal(stamped.design,
    `${task.design}\n\n${productCasePlanText(brief)}\n\nTask origin: ${f.origin}`);

  const shard = stringify([{ ...task, design: `Task origin: ${f.origin}` }]);
  assert.deepEqual(await verify(f, shard, "1".repeat(40)), { ok: false, code: "plan_not_approved" });
});

test("a product create run stamps its first task and leaves an already stamped design intact", async (t) => {
  const f = await fixture(t, false);
  writeFileSync(join(f.tree, changed), stringify([{ ...task, design: undefined }]));
  const design = `${productCasePlanText(brief)}\n\nTask origin: ${f.origin}`;
  const alreadyStamped = "# Preserve the planner's formatting\n" + stringify([{ ...task, id: "TARGET-T3", design }]);
  writeFileSync(join(f.tree, added), alreadyStamped);
  await applyPlanProposalCommitAsync(f.tree, "chore(plan): file initial tasks");
  assert.equal(parse(git(f.tree, "show", `HEAD:${changed}`))[0].design, design);
  assert.equal(git(f.tree, "show", `HEAD:${added}`), alreadyStamped);
});

test("a failed product shard stamp restores the index and leaves the proposal uncommitted", async (t) => {
  const f = await fixture(t);
  const before = git(f.tree, "rev-parse", "HEAD");
  const malformed = "- id: TARGET-T3\n  design: [unclosed\n";
  writeFileSync(join(f.tree, added), malformed);
  await assert.rejects(applyPlanProposalCommitAsync(f.tree, "chore(plan): propose a task"), /cannot stamp product task shard/);
  assert.equal(git(f.tree, "rev-parse", "HEAD"), before);
  assert.equal(git(f.tree, "diff", "--cached", "--name-only"), "");
  assert.equal(readFileSync(join(f.tree, added), "utf8"), malformed);
});

test("a product shard that is a symlink is refused through one descriptor and its target is never stamped", async (t) => {
  const f = await fixture(t);
  const before = git(f.tree, "rev-parse", "HEAD");
  const outside = join(dirname(f.tree), "outside-task.yaml");
  const outsideBytes = stringify([{ ...task, id: "TARGET-T3", design: "Outside design." }]);
  writeFileSync(outside, outsideBytes);
  symlinkSync(outside, join(f.tree, added));
  await assert.rejects(applyPlanProposalCommitAsync(f.tree, "chore(plan): propose a task"),
    new RegExp(`product task shard is not a regular file: ${added.replace(/\./g, "\\.")}`));
  assert.equal(readFileSync(outside, "utf8"), outsideBytes);
  assert.equal(lstatSync(join(f.tree, added)).isSymbolicLink(), true);
  assert.equal(git(f.tree, "rev-parse", "HEAD"), before);
  assert.equal(git(f.tree, "diff", "--cached", "--name-only"), "");
});

test("W1-T14494 criterion 2: a run stamps only the record it changed and leaves the other bytes as they were", async (t) => {
  const f = await fixture(t);
  const pair = "plan/tasks.d/TARGET-T4-pair.yaml";
  // Hand formatting a YAML round trip would rewrite: quoting, spacing, a flow list, a folded scalar, comments.
  const changedRecord = "- id: TARGET-T5\n  title: Changed by the run\n  design: |-\n    Before.\n";
  const keptRecord = "\n# Kept with TARGET-T4\n- id: TARGET-T4\n  title:   'Planner keeps this'   # odd spacing\n" +
    "  files: [ src/a.ts,  src/b.ts ]\n  design: >-\n    Folded design\n    that stays as written.\n";
  writeFileSync(join(f.tree, pair), changedRecord + keptRecord);
  git(f.tree, "add", "--", pair);
  git(f.tree, "commit", "-q", "-m", "seed a two-record shard");

  const steps: Array<[string, Record<string, unknown> | undefined]> = [];
  const log = (name: string, extra?: Record<string, unknown>) => { steps.push([name, extra]); };
  writeFileSync(join(f.tree, pair), changedRecord.replace("Before.", "After.") + keptRecord);
  await applyPlanProposalCommitAsync(f.tree, "chore(plan): clarify one record", log);
  const stored = git(f.tree, "show", `HEAD:${pair}`);
  assert.ok(stored.endsWith(keptRecord), stored);
  const [stamped, kept] = parse(stored);
  assert.equal(stamped.design, `After.\n\n${productCasePlanText(brief)}\n\nTask origin: ${f.origin}`);
  assert.equal(kept.design, "Folded design that stays as written.");
  assert.deepEqual(steps.filter(([name]) => name === "plan_commit.product_stamp"), [["plan_commit.product_stamp", { tasks: ["TARGET-T5"] }]]);

  const before = stored;
  steps.length = 0;
  writeFileSync(join(f.tree, "plan", "notes.md"), "Planner notes only\n");
  await applyPlanProposalCommitAsync(f.tree, "chore(plan): record a note", log);
  assert.equal(git(f.tree, "show", `HEAD:${pair}`), before);
  assert.equal(readFileSync(join(f.tree, pair), "utf8"), before);
  assert.deepEqual(steps.filter(([name]) => name === "plan_commit.product_stamp"),
    [["plan_commit.product_stamp", { tasks: [], detail: "no task was created or changed, so no task is admissible" }]]);
});
