import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { loadProposalRegistry, updateProposalRegistry } from "#src/lib/inbox.js";
import { mountsPath } from "#src/lib/mounts.js";
import { OpsCatalogAuthMissingError, type OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { gradeHeadWithReviewerExecutor } from "#src/lib/paired-trial.js";
import { autoEvaluateSkillDrafts, SKILL_EVAL_AUTO_STEPS } from "#src/lib/skill-eval-auto.js";
import { evaluateStagedSkillDraft, skillEvalProductionInput } from "#src/lib/skill-eval-command.js";
import { SKILL_EVAL_STEPS } from "#src/lib/skill-eval.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const PROPOSAL = "skill-draft:ops-fixture";
const SKILL = "Run the type checker before the tests.";
const DRAFT = `---\nname: types-first\ndescription: run the type checker first\napplies-to: implement\n---\n\n## Procedure\n\n- ${SKILL}\n`;
const CATALOG = "fixture/private-tasks";
const TASKS = ["W1-T990501", "W1-T990502", "W1-T990503"];
const BLOCKED = "W1-T990504";
const LEDGER_DEPENDENT = "W1-T990505";
const CATALOG_TASKS = [...TASKS, BLOCKED, LEDGER_DEPENDENT];
const PRIVATE = "private-fixture-text";
const HIDDEN = "private-holdout-text";
const MARKER = "checked";
const NOW = "2026-12-10T12:00:00.000Z";

const proofTitle = (id: string) => `${PRIVATE} proof for ${id}`;
const proof = { claim: "the file contains the marker", proof: `grep: ${MARKER} in notes.txt` };

function taskRecord(id: string) {
  return {
    id, title: `${PRIVATE} title for ${id}`, repo: "remudero", type: "implement", depends_on: [], verify: "auto",
    status: "merged", risk: "low", files: ["notes.txt"],
    design: id === BLOCKED ? "Read the ops catalog before writing the file." : `${PRIVATE} design for ${id}`,
    ...(id === LEDGER_DEPENDENT ? { ledger_evidence: { steps: ["sweep.summary"], window_days: 7 } } : {}),
    acceptance: [proof, { claim: `${PRIVATE} claim for ${id}`, proof: `unit test: ${proofTitle(id)}` },
      { claim: HIDDEN, proof: `unit test: ${HIDDEN} proof`, holdout: true }],
  };
}

/** Serve one pinned monolith through the real ops reader's GitHub transport seam. */
function catalogApi(): OpsCatalogApi {
  const body = JSON.stringify(CATALOG_TASKS.map(taskRecord));
  const blob = createHash("sha1").update(`blob ${Buffer.byteLength(body)}\0${body}`).digest("hex");
  const [commit, root, plan] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;
  const repo = `repos/${CATALOG}`;
  const routes = new Map<string, unknown>([
    [repo, { id: 19309, full_name: CATALOG, default_branch: "main" }],
    [`${repo}/git/ref/heads/main`, { object: { type: "commit", sha: commit } }],
    [`${repo}/git/commits/${commit}`, { sha: commit, tree: { sha: root } }],
    [`${repo}/git/trees/${root}`, { sha: root, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }], truncated: false }],
    [`${repo}/git/trees/${plan}`, { sha: plan, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }], truncated: false }],
    [`${repo}/git/blobs/${blob}`, { sha: blob, size: Buffer.byteLength(body), encoding: "base64", content: Buffer.from(body).toString("base64") }],
  ]);
  return async (path) => routes.get(path);
}

function workerResult(args: SpawnWorkerArgs): WorkerResult {
  assert.ok(args.model);
  return {
    sessionId: "fixture", costUsd: 0, numTurns: 0, text: PRIVATE, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, provider: "claude", permissionDenials: [], childEnvKeys: [],
    model: args.model, servedModel: args.model, effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
}

function fixture(t: TestContext, observe?: (args: SpawnWorkerArgs, base: string, main: string) => void) {
  const { dir: root } = ownedFixtureDir(t, "skill-eval-ops");
  const repoDir = join(root, "repos", "remudero"), stateDir = join(root, "state");
  mkdirSync(dirname(repoDir), { recursive: true });
  const { clone, origin } = originWithClone(repoDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n", "notes.txt": "base\n" } });
  const base = clone.git("rev-parse", "HEAD");
  writeFileSync(join(repoDir, "notes.txt"), `${MARKER} on main\n`);
  clone.git("add", "notes.txt");
  clone.git("commit", "-m", "merge the fixture implementation");
  clone.git("push", "origin", "main");
  const main = clone.git("rev-parse", "origin/main");
  mkdirSync(dirname(mountsPath(repoDir)), { recursive: true });
  copyFileSync(mountsPath(REPO_ROOT), mountsPath(repoDir));

  // Reviews carry the proofs from merge time. The current catalog also carries a newer proof title.
  const ledger = writeLedger([
    ...CATALOG_TASKS.flatMap((task_id) => [
      { ts: "2026-12-10T09:00:00.000Z", step: "review.posted", task_id, merge_base_sha: base, head_sha: main,
        decision_verdict: { criteria: [{ ...proof, proof_exec: "executed_pass", reason: "passed at head" }] } },
      { ts: "2026-12-10T10:00:00.000Z", step: "verdict.merged", task_id },
    ]),
    { ts: NOW, step: "sweep.summary" },
  ], { dir: stateDir });
  const seededLedger = readFileSync(ledger.path, "utf8");
  const destination = join(stateDir, "plan-destination.json");
  writeFileSync(destination, JSON.stringify({ repository: CATALOG, kinds: [] }));
  const printed: string[] = [], spawns: SpawnWorkerArgs[] = [];
  const catalog = { unreadable: false };
  const api = catalogApi();
  const input = skillEvalProductionInput(repoDir, undefined, async () => ({
    billingMode: "subscription", session: { percentUsed: 10 }, weekly: [{ label: "all models", percentUsed: 10 }],
  }), {
    loadConfig: () => ({ root, claudeBin: "/bin/true", installRoot: REPO_ROOT }),
    clock: fixedClock(Date.parse(NOW)),
    taskLookup: { api: async (path) => {
      if (catalog.unreadable) throw new OpsCatalogAuthMissingError();
      return api(path);
    } },
    spawn: async (args) => {
      spawns.push(args);
      observe?.(args, base, main);
      if (args.prompt.includes(SKILL)) writeFileSync(join(args.cwd, "notes.txt"), `${MARKER}\n`);
      return workerResult(args);
    },
  });
  input.print = (line) => { printed.push(line); };
  updateProposalRegistry(input.registryPath(), () => [{
    id: PROPOSAL, summary: "Check types first", evidenceAnchors: [], skillFile: { name: "types-first", markdown: DRAFT },
    skillFileStagedAt: "2026-11-28T00:00:00.000Z",
  }]);
  const proposal = () => loadProposalRegistry(input.registryPath())[0]!;
  const run = () => autoEvaluateSkillDrafts(input, (id, approval, runId) => evaluateStagedSkillDraft(id, approval, input, runId));
  const emittedRowsText = () => readFileSync(ledger.path, "utf8").slice(seededLedger.length);
  const rows = (step: string): Record<string, unknown>[] =>
    emittedRowsText().trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.step === step);
  return { input, main, origin, printed, spawns, catalog, proposal, run, emittedRowsText, rows };
}

test("held-out ops tasks criterion 1: a draft with no eligible public task is evaluated on merged tasks of the ops catalog", async (t) => {
  const f = fixture(t);
  assert.deepEqual(f.input.loadPlanTasks(), []);
  await f.run();
  const attempts = f.rows(SKILL_EVAL_STEPS.attempt);
  assert.equal(attempts.length, 12);
  assert.ok(attempts.every((row) => typeof row.head_sha === "string" && /^[a-f0-9]{40}$/.test(row.head_sha)));
  assert.deepEqual(new Set(attempts.map((row) => row.held_out_task_id)), new Set(TASKS));
  assert.equal(f.rows(SKILL_EVAL_STEPS.result)[0]?.attempts, 12);
  assert.equal(f.proposal().skillEval?.measurableTasks, 3);
  assert.equal(f.proposal().skillEval?.verdict, "pass");
  const pool = await f.input.addOpsTasks!([]);
  assert.ok("tasks" in pool);
  assert.deepEqual(pool.tasks.map(({ id, catalog }) => [id, catalog]), TASKS.map((id) => [id, "ops"]));
  assert.ok(f.spawns.every(({ cwd }) => !existsSync(cwd)), "each sealed copy was removed");
});

test("held-out ops tasks criterion 2: both arms carry the record and its proof titles, and only the draft differs", async (t) => {
  const f = fixture(t);
  await f.run();
  assert.equal(f.spawns.length, 12);
  for (const id of TASKS) {
    const spawns = f.spawns.filter(({ prompt }) => prompt.includes(proofTitle(id)));
    assert.equal(spawns.length, 4);
    for (const { prompt, taskId } of spawns) {
      assert.match(prompt, /YOUR TASK'S OWN CONTRACT/);
      assert.ok(prompt.includes(`proof: unit test: ${proofTitle(id)}`));
      for (const field of ["title", "design", "claim"]) assert.ok(prompt.includes(`${PRIVATE} ${field} for ${id}`));
      assert.ok(!prompt.includes(HIDDEN));
      assert.equal(prompt.includes(SKILL), taskId?.endsWith(":with-skill"));
    }
    const withSkill = spawns.find(({ taskId }) => taskId?.endsWith(":with-skill"))!;
    const without = spawns.find(({ taskId }) => taskId === withSkill.taskId!.replace(/:with-skill$/, ":without-skill"))!;
    const draftSection = `\n## skill: types-first\n\n## Procedure\n\n- ${SKILL}\n`;
    assert.ok(withSkill.prompt.replace(draftSection, "\n") === without.prompt, "only the draft section differs within a pair");
  }
});

test("held-out ops tasks criterion 3: an attempt runs in a sealed copy and its private text stays out of every row and proposal", async (t) => {
  const f = fixture(t, (args, base, main) => {
    const git = (...argv: string[]) => execFileSync("git", ["-C", args.cwd, ...argv], { encoding: "utf8" }).trim();
    assert.equal(git("rev-list", "HEAD"), base);
    assert.equal(git("rev-parse", "origin/main"), base);
    assert.equal(git("remote"), "");
    assert.equal(spawnSync("git", ["-C", args.cwd, "cat-file", "-e", main]).status, 1, "the merged answer's object is absent");
    assert.equal(args.env?.GH_TOKEN, "");
    assert.equal(args.env?.GITHUB_TOKEN, "");
    assert.equal(args.memoryLane, "paired-trial");
    assert.equal(args.egress?.mode, "enforce");
    assert.ok(args.tools?.every((tool) => !tool.startsWith("Web")));
    const settings = JSON.parse(readFileSync(args.settingsFile, "utf8"));
    assert.ok(args.config);
    assert.ok(settings.sandbox.filesystem.denyRead.includes(args.config.root));
    assert.ok(settings.permissions.deny.includes("WebSearch"));
    assert.ok(settings.permissions.deny.includes("WebFetch"));
  });
  f.input.grade = ({ headDir, criteria }) => {
    const grade = gradeHeadWithReviewerExecutor(criteria, headDir);
    // A file at the checkout's parent makes asynchronous removal fail for any uid.
    // The fixture teardown removes both the relocated copy and the blocking file.
    const removalParent = dirname(headDir);
    renameSync(removalParent, `${removalParent}-relocated`);
    writeFileSync(removalParent, "", { flag: "wx" });
    return grade;
  };
  await f.run();
  assert.equal(f.spawns.length, 1);
  const attempts = f.rows(SKILL_EVAL_STEPS.attempt);
  assert.equal(attempts.length, 1);
  assert.equal(attempts[0]?.verdict, "unmeasurable");
  assert.match(String(attempts[0]?.reasons), /cleanup-failed:.*ENOTDIR/);
  assert.equal(f.rows(SKILL_EVAL_STEPS.cancelled)[0]?.capacity_release_allowed, false);
  assert.equal(f.proposal().skillEval, undefined);
  assert.equal(f.origin.git("rev-parse", "main"), f.main);
  const outputs = [f.emittedRowsText(), readFileSync(f.input.registryPath(), "utf8"), ...f.printed];
  assert.ok(outputs.every((text) => !text.includes(PRIVATE) && !text.includes(HIDDEN)));
});

test("held-out ops tasks criterion 4: an unreadable catalog refuses by name and the next pass evaluates the same draft", async (t) => {
  const f = fixture(t);
  f.catalog.unreadable = true;
  const first = await f.run();
  assert.match(first.reason, /the claim is released/);
  assert.equal(f.rows(SKILL_EVAL_STEPS.refused)[0]?.reason, "ops-catalog-unreadable");
  assert.equal(f.rows(SKILL_EVAL_STEPS.refused)[0]?.detail, "ops-auth_missing");
  assert.equal(f.rows(SKILL_EVAL_STEPS.attempt).length, 0);
  assert.equal(f.spawns.length, 0);
  assert.equal(f.proposal().skillEvalAuto, undefined);

  const addOpsTasks = f.input.addOpsTasks;
  f.input.addOpsTasks = async () => { throw new Error("fixture catalog read failed"); };
  const thrown = await f.run();
  assert.match(thrown.reason, /the claim is released/);
  assert.equal(f.rows(SKILL_EVAL_STEPS.refused)[1]?.reason, "ops-catalog-unreadable");
  assert.equal(f.rows(SKILL_EVAL_STEPS.refused)[1]?.detail, "fixture catalog read failed");
  assert.equal(f.spawns.length, 0);
  assert.equal(f.proposal().skillEvalAuto, undefined);

  f.input.addOpsTasks = addOpsTasks;
  f.catalog.unreadable = false;
  await f.run();
  assert.equal(f.spawns.length, 12);
  const claims = f.rows(SKILL_EVAL_AUTO_STEPS.claimed);
  assert.equal(claims.length, 3);
  assert.ok(claims.every(({ draft_sha256 }) => draft_sha256 === createHash("sha256").update(DRAFT).digest("hex")));
  assert.equal(f.proposal().skillFile?.markdown, DRAFT);
  assert.equal(f.proposal().skillEval?.verdict, "pass");
});
