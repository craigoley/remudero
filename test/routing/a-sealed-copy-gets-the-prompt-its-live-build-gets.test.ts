/** A trial's sealed copies are asked exactly what the live build's worker is asked, with its task's private record in hand. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { sealedCopyMisses } from "#src/lib/model-trial-builds.js";
import { evaluateModelTrial, MODEL_TRIAL_BUILD_STEP, type ModelTrial } from "#src/lib/model-trial.js";
import { createOpsCatalogShadowSource } from "#src/lib/ops-catalog-source.js";
import { SEALED_ATTEMPT_CONTRACT_LINES, sealedPairedAttemptDispatcher, type PairedAttemptRequest } from "#src/lib/paired-trial.js";
import { loadPlan, type Task } from "#src/lib/plan.js";
import { writePlanSnapshot } from "#src/lib/run-child.js";
import { composeSecondaryPlan } from "#src/lib/task-lookup.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { planSnapshotHandOver } from "#src/run-child-main.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildRuleHeadlinesPart, runTask } from "#test/helpers/run-task-test.js";

type Row = Record<string, unknown>;
const RULE = "Keep the fixture rule first.", RULES = `## Rules\n\n- **${RULE}** → doctrine/fixture.md\n`;
const ID = "W1-T990031", CATALOG = "fixture/ops", NOW = Date.parse("2026-03-10T00:00:00.000Z");
const TRIAL: ModelTrial = {
  id: "new-vs-old", capability: "balanced", pairedBuilds: true, startedOn: "2026-03-01",
  arms: { baseline: { modelId: "claude-old" }, candidate: { modelId: "claude-new" } },
  decision: { nonInferiorityMargin: 0.1, confidence: 0.9, minPerArm: 20, horizonHours: 48, stopOn: "2099-01-01" },
};
const RECORD = (design: string) => `- id: ${ID}
  title: Write the marker
  repo: remudero
  type: implement
  verify: auto
  status: queued
  risk: low
  origin: architect
  files: [notes.txt]
  design: ${design}
  acceptance:
    - claim: the marker ships
      proof: "grep: BUILT in notes.txt"
`;

/** The private catalog's last good copy, as the daemon leaves it in the state directory. */
async function privateCatalog(stateDir: string, text: string) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, "plan-destination.json"), JSON.stringify({ repository: CATALOG, kinds: [] }));
  const sha = (char: string) => char.repeat(40), base = `repos/${CATALOG}`;
  const blobs = [["tasks.yaml", "[]\n"], [`${ID}.yaml`, text]].map(([path, body]) => ({ path, body: body!, type: "blob", mode: "100644",
    sha: createHash("sha1").update(`blob ${Buffer.byteLength(body!)}\0`).update(body!).digest("hex") }));
  const tree = (id: string, entries: Row[]) => [`${base}/git/trees/${id}`, { sha: id, tree: entries, truncated: false }] as const;
  const routes = new Map<string, unknown>([
    [base, { id: 42, full_name: CATALOG, default_branch: "main" }],
    [`${base}/git/ref/heads/main`, { object: { type: "commit", sha: sha("a") } }],
    [`${base}/git/commits/${sha("a")}`, { sha: sha("a"), tree: { sha: sha("b") } }],
    tree(sha("b"), [{ path: "plan", sha: sha("c"), type: "tree", mode: "040000" }]),
    tree(sha("c"), [blobs[0]!, { path: "tasks.d", sha: sha("d"), type: "tree", mode: "040000" }]),
    tree(sha("d"), [blobs[1]!]),
    ...blobs.map(({ sha: id, body }) => [`${base}/git/blobs/${id}`,
      { sha: id, size: Buffer.byteLength(body), encoding: "base64", content: Buffer.from(body).toString("base64") }] as const),
  ]);
  const snapshot = await createOpsCatalogShadowSource({ repository: CATALOG }, async (path) => routes.get(path), { stateDir }).refresh();
  assert.ok(snapshot.plan, "setup: the private catalog reads");
  return snapshot.plan;
}

const result = (args: SpawnWorkerArgs, text: string) => ({
  sessionId: "fixture", costUsd: 0, numTurns: 0, text, blocks: [], stderr: "", subtype: "success", isError: false, provider: "claude",
  apiError: false, permissionDenials: [], childEnvKeys: [], model: args.model, servedModel: args.model, effort: "default",
  tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
}) as unknown as WorkerResult;

/** One real dispatch of a private task, with every worker it starts and every pair row it writes. */
async function dispatch(t: TestContext, design = "Keep the marker's exact spelling.") {
  const { dir: root } = ownedFixtureDir(t, "sealed-copy-prompt");
  const repoDir = join(root, "repos", "remudero"), planPath = join(repoDir, "plan", "tasks.yaml"), stateDir = join(root, "state");
  mkdirSync(dirname(repoDir), { recursive: true });
  originWithClone(repoDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n", "notes.txt": "base\n", "CLAUDE.md": RULES } });
  const composed = composeSecondaryPlan(loadPlan(planPath), await privateCatalog(stateDir, RECORD(design)));
  assert.equal(composed.outcome, "ok");
  const handover = planSnapshotHandOver(writePlanSnapshot(stateDir, composed.plan.tasks).path);
  assert.ok("planSnapshot" in handover);
  const live: SpawnWorkerArgs[] = [], copies: SpawnWorkerArgs[] = [], heads: string[] = [], rows: Row[] = [], background: Promise<unknown>[] = [];
  await withGhShim([{ when: "", exit: 97 }], () => withLiveWritesAllowed(async () => {
    await runTask(ID, {
      config: { root, claudeBin: "/bin/true", installRoot: REPO_ROOT }, owner: "fixture", planPath, planSnapshot: handover.planSnapshot,
      github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
      containmentExec: async (token) => ({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
      isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
      workerRuleHeadlinesEnabled: true, pairedTrialHost: "daemon", onBackgroundWork: (work) => { background.push(work); },
      trialBuilds: { trials: () => [TRIAL], availableMib: () => 1e6, log: (step, fields) => { rows.push({ step, ...fields }); },
        capacity: async () => ({ provider: "claude", readable: true, windows: [{ name: "weekly", usedPercent: 10 }] }) },
      spawn: async (args) => {
        if (!args.prompt.includes("\n# TASK\n")) return result(args, "RECON REPORT\nOBSERVED: fixture observation\n");
        heads.push(execFileSync("git", ["-C", args.cwd, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
        if (args.taskId === undefined || args.taskId === ID) { live.push(args); return result(args, "REPORT\nNo edits requested by this fixture.\n"); }
        copies.push(args);
        args.ruleLookup?.onPulled("rule", "found");
        writeFileSync(join(args.cwd, "notes.txt"), "BUILT\n");
        return result(args, "REPORT\n");
      },
    });
    await Promise.all(background);
  }), { parent: root });
  return { live, copies, heads, rows, ledger: () => execFileSync("cat", [join(stateDir, "ledger.ndjson")], { encoding: "utf8" }) };
}

test("a sealed copy's prompt is its live build's own prompt, followed only by the seal's rules", async (t) => {
  const { live, copies, heads, rows, ledger } = await dispatch(t);
  assert.ok(live.length > 0, "setup: the live build started");
  assert.equal(copies.length, 2);
  // What the router sends this live build's worker: its own per-provider step, which the injected spawn stands in front of.
  const sentTo = (provider: "claude" | "codex") => live[0]!.promptFor!({ provider, harnessOwnsGit: false });
  const asked = sentTo("claude");
  assert.ok(asked.includes(RULE), "a Claude worker reads the rule index in its prompt");
  const index = buildRuleHeadlinesPart(true, "CLAUDE.md", () => RULES);
  assert.equal(asked.replace(`\n${index}`, ""), sentTo("codex"), "a Codex worker, whose project doc carries the index, is sent the same words without it");
  for (const part of ["Keep the marker's exact spelling.", "the marker ships", "proof: grep: BUILT in notes.txt", "fixture observation"]) {
    assert.ok(asked.includes(part), `setup: the live worker is told "${part}"`);
  }
  for (const copy of copies) assert.equal(copy.prompt, `${asked}\n${SEALED_ATTEMPT_CONTRACT_LINES.join("\n")}`);
  assert.deepEqual(copies.map((copy) => copy.promptFor), [undefined, undefined], "nothing rewrites a copy's prompt on the way");
  assert.equal(new Set(heads).size, 1, "and it starts from the live build's own base");
  assert.equal(evaluateModelTrial(rows.map((row) => ({ ...row, ts: new Date(NOW).toISOString(), task_id: ID })), TRIAL, NOW + 1).builds!.bothRight, 1, "the row a real pair writes counts");
  const arms = rows.find((row) => row.outcome === "paired")!.arms as Record<string, Row>;
  assert.deepEqual([arms.baseline!.outcome, arms.candidate!.outcome], ["pass", "pass"]);
  for (const copy of copies) {
    assert.deepEqual([copy.tools, copy.maxTurns, copy.ruleLookup === undefined], [live[0]!.tools, live[0]!.maxTurns, live[0]!.ruleLookup === undefined]);
  }
  assert.ok(live[0]!.ruleLookup, "setup: the live worker holds the rule tool its prompt names");
  assert.ok(!ledger().includes('"knowledge.pulled"'), "a copy's lookups are not booked to the live worker");
});

test("a task whose needs the seal cannot meet starts no copy, and its row says why", async (t) => {
  const { live, copies, rows } = await dispatch(t, "Read the record in the ops catalog first.");
  assert.ok(live.length > 0);
  assert.equal(copies.length, 0);
  assert.deepEqual(rows, [{ step: MODEL_TRIAL_BUILD_STEP, trial_id: TRIAL.id, outcome: "skipped", kind: "seal", reason: "the task names the private catalog" }]);
  const task = { title: "Write the marker", design: "Keep it short.", acceptance: [{ claim: "it ships", proof: "grep: x in y" }] } as unknown as Task;
  const misses = (over: Partial<Task> = {}, prompt = "", resumed = false) => sealedCopyMisses({ ...task, ...over }, { prompt, resumed });
  assert.equal(misses(), undefined);
  assert.equal(misses({}, "", true), "the live build continues earlier work");
  assert.equal(misses({}, "read .rmd-evidence/W1-T1.ledger.ndjson"), "the task reads ledger rows staged in the live checkout");
  assert.equal(misses({ design: "Download the city\ndataset." }), "the task fetches outside data");
});

test("a skipped task and a pair built without the live prompt count for neither model, and a later pair of the task still counts", () => {
  const row = (fields: Row): Row => ({ ts: new Date(NOW - 3_600_000).toISOString(), step: MODEL_TRIAL_BUILD_STEP, trial_id: TRIAL.id, task_id: "W1-T1", ...fields });
  const skipped = row({ outcome: "skipped", reason: "the task names the private catalog" });
  const arm = (outcome: string) => ({ outcome, cost_usd: 1, minutes: 5 });
  const pair = (baseline: string, candidate: string, fields: Row = {}) => row({ outcome: "paired", arms: { baseline: arm(baseline), candidate: arm(candidate) }, ...fields });
  // The first pairs were built from a title alone, and their rows name no prompt.
  const none = evaluateModelTrial([skipped, pair("fail", "fail")], TRIAL, NOW).builds!;
  assert.deepEqual([none.ungraded, none.bothRight, none.neither], [0, 0, 0]);
  const later = evaluateModelTrial([skipped, pair("fail", "fail"), pair("fail", "pass", { prompt: "live" })], TRIAL, NOW).builds!;
  assert.deepEqual([later.ungraded, later.neither, later.onlyCandidate], [0, 0, 1]);
});

test("a lane that seals a copy without the live build's prompt is refused a private task before it spends anything", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "sealed-copy-refused");
  const attempt = (catalog?: "ops") => {
    const steps: string[] = [];
    const dispatch = sealedPairedAttemptDispatcher({ task: { id: ID, title: "Write the marker", catalog } as unknown as Task, config: { root, claudeBin: "/bin/true" }, repoDir: REPO_ROOT,
      baseRef: "HEAD", cutTree: () => { steps.push("cut"); throw new Error("cut"); }, spawn: async (args) => { steps.push("spawned"); return result(args, ""); } });
    return { steps, run: dispatch({ pairId: "pair-1", arm: "candidate" } as unknown as PairedAttemptRequest<string>) };
  };
  const refused = attempt("ops");
  await assert.rejects(refused.run, /a private task needs its live build's prompt/);
  assert.deepEqual(refused.steps, []);
  const open = attempt();
  await assert.rejects(open.run, /^Error: cut$/);
  assert.deepEqual(open.steps, ["cut"], "a public task still goes ahead");
});
