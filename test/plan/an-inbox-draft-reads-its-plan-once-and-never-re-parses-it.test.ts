import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify as stringifyYaml } from "yaml";
import * as inbox from "#src/lib/inbox.js";
import { planProjectionForDependsOn, runDraftRung, type DraftPlan, type Proposal } from "#src/lib/inbox.js";
import { loadPlan, PlanBlobCache, type Plan } from "#src/lib/plan.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const proposal = (id: string): Proposal => ({ id, summary: `draft ${id}`, evidenceAnchors: [] });
const proposals = [proposal("P-first"), proposal("machine-judge:W1-T3"), proposal("P-last")];
const fragment = `=== FRAGMENT START ===\n${inbox.inboxDraftExampleFragmentYaml()}\n=== FRAGMENT END ===\nSTAMP: draft a task`;

function worker(text: string): WorkerResult {
  return {
    sessionId: "draft-plan", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", routedModel: "test",
    effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {},
    compactionEvents: [], qualitySuspect: false,
  };
}

async function draft(plan: DraftPlan, asks = proposals, indexMode: "full" | "topk" = "full") {
  const prompts = new Map<string, string>();
  const outcomes = await runDraftRung(asks, plan, {
    spawn: async (ask, prompt) => {
      if (!prompts.has(ask.id)) prompts.set(ask.id, prompt);
      return worker(ask.id === "machine-judge:W1-T3" ? "RELEASE: W1-T3" : fragment);
    },
    log: () => undefined,
    indexMode,
  }, "draft-plan-run");
  return { prompts, outcomes };
}

// Monolith and shard shapes produced by plan authoring at this HEAD.
function record(id: number, title: string, extra = ""): string {
  return `- id: W1-T${id}\n  title: ${title}\n  repo: remudero\n  type: implement\n  files: [src/lib/inbox.ts]\n${extra}`;
}

function checkout(t: TestContext) {
  const repo = gitRepo({ scope: t, kind: "draft-plan" });
  mkdirSync(join(repo.dir, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), record(1, '|\n    a block: title # retained\n    with a second line', "  depends_on: []\n"));
  writeFileSync(join(repo.dir, "plan", "tasks.d", "a.yaml"),
    record(2, '"a quoted: title # retained"', "  depends_on: [W1-T1]\n") +
    record(3, '"a queued: parked # task"', "  verify: human\n  status: queued\n  depends_on: []\n"));
  writeFileSync(join(repo.dir, "plan", "tasks.d", "b.yaml"),
    record(4, '"a held: parked # task"', "  verify: human\n  status: queued\n  dispatch_hold: true\n") +
    record(5, '"a running: parked # task"', "  verify: human\n  status: running\n"));
  repo.git("add", "plan");
  repo.git("commit", "-qm", "fixture plan");
  return repo;
}

test("W1-T14183 criterion 1: three drafts share loaded rows and text parses once for the entire rung", async (t) => {
  const repo = checkout(t);
  const plan = loadPlan(join(repo.dir, "plan", "tasks.yaml"));
  const before = inbox.draftPlanTextParseCount();
  const loaded = await draft(plan);
  assert.equal(inbox.draftPlanTextParseCount(), before);
  assert.equal(loaded.prompts.size, 3);
  assert.equal(loaded.outcomes.length, 3);
  assert.ok(loaded.outcomes.every(outcome => outcome.ok), JSON.stringify(loaded.outcomes));
  const text = stringifyYaml(plan.tasks);
  const serialized = await draft(text);
  assert.equal(inbox.draftPlanTextParseCount(), before + 1);
  assert.deepEqual(serialized, loaded);
  assert.ok(planProjectionForDependsOn(text).includes("W1-T3"));
  assert.equal(inbox.draftPlanTextParseCount(), before + 1, "the text memo also answers projection callers");
});

test("W1-T14183 criterion 2: the batch awaits its lane plan and supplies the loaded plan to both consumers", () => {
  // @source-text-subject: acceptance explicitly specifies the production batch body as text;
  // importing run-task.ts would load the daemon command graph into this focused suite.
  const source = readFileSync(join(REPO_ROOT, "src", "run-task.ts"), "utf8");
  const start = source.indexOf("export async function draftProposalBatch(");
  const end = source.indexOf("export async function ", start + 1);
  assert.ok(start >= 0 && end > start, "control: the complete batch body exists");
  const body = source.slice(start, end);
  assert.match(body, /const plan = await readDraftPlan\(worktreePath\)/);
  assert.doesNotMatch(body, /\b(?:loadPlan|stringifyYaml)\s*\(/);
  assert.match(body, /runDraftRung\(\s*toDraft,\s*plan,/);
  assert.match(body, /buildInboxDraftSpawnArgs\(\{[\s\S]*?currentPlanText: plan,/);
  assert.match(body, /currentPlanText: plan, disallowedTools:/, "the cash escalation carries the same loaded plan");
});

test("W1-T14183 criterion 3: awaited git reads preserve task order and reuse blobs across checkout paths", async (t) => {
  const first = checkout(t);
  const cache = new PlanBlobCache();
  const expected = loadPlan(join(first.dir, "plan", "tasks.yaml"));
  const loaded = await inbox.readDraftPlan(first.dir, cache);
  assert.deepEqual(loaded.tasks, expected.tasks);
  assert.deepEqual(loaded.tasks.map(task => task.id), ["W1-T1", "W1-T2", "W1-T3", "W1-T4", "W1-T5"]);
  assert.deepEqual([...loaded.byId], [...expected.byId]);
  assert.deepEqual([cache.parsedBlobs, cache.reusedBlobs], [3, 0]);
  const second = gitRepo({ scope: t, cloneFrom: first.dir, kind: "draft-plan-second" });
  assert.notEqual(second.dir, first.dir);
  assert.equal(second.git("rev-parse", "HEAD"), first.git("rev-parse", "HEAD"));
  assert.deepEqual((await inbox.readDraftPlan(second.dir, cache)).tasks, loadPlan(join(second.dir, "plan", "tasks.yaml")).tasks);
  assert.deepEqual([cache.parsedBlobs, cache.reusedBlobs], [0, 3]);
  const third = gitRepo({ scope: t, cloneFrom: first.dir, kind: "draft-plan-third" });
  const path = join(third.dir, "plan", "tasks.d", "b.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("a held:", "a changed:"));
  third.git("commit", "-qam", "change one shard");
  const changed = await inbox.readDraftPlan(third.dir, cache);
  assert.deepEqual(changed.tasks, loadPlan(join(third.dir, "plan", "tasks.yaml")).tasks);
  assert.match(changed.byId.get("W1-T4")!.title, /a changed:/);
  assert.deepEqual([cache.parsedBlobs, cache.reusedBlobs], [1, 2]);
  // With no explicit cache, successive lane paths still share the ref reader's process cache.
  assert.deepEqual((await inbox.readDraftPlan(second.dir)).tasks, loadPlan(join(second.dir, "plan", "tasks.yaml")).tasks);
  assert.deepEqual((await inbox.readDraftPlan(first.dir, cache)).tasks, expected.tasks,
    "another checkout must not change the first checkout's cached provenance");
});

test("W1-T14183 criterion 4: invariant same-prompt-same-verdict for loaded monolith and shard shapes", async (t) => {
  const repo = checkout(t);
  const plan: Plan = loadPlan(join(repo.dir, "plan", "tasks.yaml"));
  assert.equal(plan.byId.get("W1-T1")!.type, "implement");
  const text = stringifyYaml(plan.tasks);
  const asks = [...proposals, proposal("machine-judge:W1-T4"), proposal("machine-judge:W1-T5")];
  for (const mode of ["full", "topk"] as const) {
    const loaded = await draft(plan, asks, mode);
    const serialized = await draft(text, asks, mode);
    assert.equal(loaded.prompts.size, asks.length);
    assert.deepEqual(loaded.prompts, serialized.prompts, `${mode}: byte-identical initial prompts`);
    assert.deepEqual((await draft(await inbox.readDraftPlan(repo.dir), asks, mode)).prompts, serialized.prompts,
      `${mode}: the production ref reader preserves the old checkout prompt bytes too`);
  }
  for (const ask of asks) {
    const id = ask.id.split(":")[1] ?? "W1-T3";
    for (const transcript of [`RELEASE: ${id}`, fragment, `RELEASE: ${id}\n${fragment}`]) {
      assert.deepEqual(inbox.parseDraftedCandidate(transcript, ask, plan),
        inbox.parseDraftedCandidate(transcript, ask, text), `${ask.id}: byte-identical verdict`);
    }
  }
  assert.equal(inbox.parseDraftedCandidate("RELEASE: W1-T4", asks[3], plan), null);
  assert.equal(inbox.parseDraftedCandidate("RELEASE: W1-T5", asks[4], plan), null);
  assert.equal(inbox.parseDraftedCandidate("RELEASE: W1-T3", proposals[1], plan)?.releaseTaskId, "W1-T3");
  const path = join(repo.dir, "plan", "tasks.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("  type: implement\n", ""));
  assert.throws(() => loadPlan(path), /missing required field 'type'/,
    "a no-type task cannot be returned by loadPlan at this HEAD");
});
