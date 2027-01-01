// W1-T20593: a counted trial in which the lab that wrote a handed draft is asked first to finish it.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { readDraftTrial, takeDraftTurn, type DraftTrial } from "#src/lib/draft-trial.js";
import type { ReadyStart } from "#src/lib/handed-start.js";
import { mountsPath } from "#src/lib/mounts.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { createClaudeExecutableCache, spawnWorker, type SpawnWorkerArgs, type WorkerResult, type WorkerSelectionAssignment } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2027-01-02T14:00:00.000Z");
const COMMITTED = readFileSync(mountsPath(REPO_ROOT), "utf8");
const TRIAL: DraftTrial = { id: "fixture", repo: "remudero", tasks: 3, until: "2027-01-15T00:00:00Z" };
const DRAFT: ReadyStart = { outcome: "ready", branch: "start-W1-T7", headSha: "h", mainSha: "m", tree: "t", lab: "anthropic", paths: ["src/a.ts"] };
const capacity = (provider: "claude" | "codex", usedPercent: number): ProviderCapacity => ({ provider, readable: true,
  windows: [{ name: `${provider} weekly`, usedPercent, resetsAt: NOW / 1000 + 50 * 3600 }], ...(provider === "codex" ? { model: "gpt-6.2-sol", effort: "high" } : {}) });

/** The real spawn of one build on the committed table; only the capacity reads and the provider calls are stubbed. */
async function build(t: TestContext, over: Partial<SpawnWorkerArgs> = {}, claudeUsed = 40, codex = capacity("codex", 50)): Promise<WorkerSelectionAssignment> {
  const root = ownedFixtureDir(t, "draft-trial-").dir;
  mkdirSync(dirname(mountsPath(root)), { recursive: true });
  writeFileSync(mountsPath(root), COMMITTED);
  const assignments: WorkerSelectionAssignment[] = [];
  await spawnWorker({
    cwd: root, permissionMode: "bypassPermissions", settingsFile: join(REPO_ROOT, "settings/worker.json"), prompt: "build it", model: "sonnet", effort: "medium",
    taskId: "W1-T7", runId: "run-W1-T7-1", workerClass: "implement", reviewsWaiting: 0,
    config: { claudeBin: "/unused", root, workerProviders: { enabled: ["claude", "codex"], codexBin: "/unused/codex", reservePercent: 5, capacityCacheMs: 60_000 } } as never,
    providerRouting: {
      modelTrials: () => [], readClaudeHealth: async () => ({ degradedModels: [], source: "fresh", observedAtMs: NOW }), now: () => NOW,
      readClaude: async () => capacity("claude", claudeUsed), readCodex: async () => codex, writeStatus: () => undefined,
      spawnCodex: async () => ({ provider: "codex", sessionId: "s", costUsd: 0, numTurns: 1, text: "done", blocks: ["done"], stderr: "", subtype: "success", isError: false,
        apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6.2-sol", effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        modelUsage: {}, compactionEvents: [], compactionConfigured: false, compactionFailures: [], qualitySuspect: false, servedModel: null, servedModelReason: "none" }) as WorkerResult,
    },
    onSelectionAssignment: (assignment) => assignments.push(assignment),
    claudeExecutable: { cache: createClaudeExecutableCache(),
      deps: { env: { RMD_CLAUDE_BIN: "/fake/claude" }, home: root, exists: () => true, which: () => "/fake/claude", canExecute: () => true, locations: [] } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (() => (async function* () {
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "s", total_cost_usd: 0, num_turns: 1 };
    })()) as never,
    ...over,
  });
  return assignments.at(-1)!;
}

test("W1-T20593 criterion 1: a build with a turn asks the draft's provider first, and one without goes to Codex as before", async (t) => {
  const plain = await build(t);
  assert.equal(plain.selected.provider, "codex");
  const turn = await build(t, { draftProvider: "claude" });
  assert.equal(turn.selected.provider, "claude");
  assert.equal(turn.routing.capabilityPreference, undefined, "it is in neither group of the balanced canary");
});

test("W1-T20593 criterion 1: without room on Claude the build goes to Codex", async (t) => {
  assert.equal((await build(t, { draftProvider: "claude" }, 97)).selected.provider, "codex");
  assert.equal((await build(t, { draftProvider: "claude", excludeProviders: ["claude"] })).selected.provider, "codex");
});

test("W1-T20593 criterion 2: the trial gives its number of tasks a turn, and a task that is built again keeps its own", (t) => {
  const { dir } = ownedFixtureDir(t, "draft-trial-");
  const take = (id: string, trial: DraftTrial | undefined = TRIAL) => takeDraftTurn(trial, { id, repo: "remudero" }, DRAFT, dir, NOW)?.turn;
  assert.deepEqual(["A", "B", "A", "C", "D", "B", "E"].map((id) => take(id)), [1, 2, 1, 3, undefined, 2, undefined]);
  assert.equal(take("D", { ...TRIAL, id: "another" }), 1, "another trial counts anew");
  assert.deepEqual(takeDraftTurn(TRIAL, { id: "A", repo: "remudero" }, DRAFT, dir, NOW), { trial: "fixture", turn: 1, provider: "claude" });
});

test("W1-T20593 criterion 2: no turn when the trial is off, over, for another repository, or the draft is not Claude's", (t) => {
  const { dir } = ownedFixtureDir(t, "draft-trial-");
  const task = { id: "A", repo: "remudero" };
  assert.equal(takeDraftTurn(undefined, task, DRAFT, dir, NOW), undefined);
  assert.equal(takeDraftTurn({ ...TRIAL, tasks: 0 }, task, DRAFT, dir, NOW), undefined);
  assert.equal(takeDraftTurn(TRIAL, task, DRAFT, dir, Date.parse(TRIAL.until)), undefined);
  assert.equal(takeDraftTurn(TRIAL, { ...task, repo: "console" }, DRAFT, dir, NOW), undefined);
  assert.equal(takeDraftTurn(TRIAL, task, { ...DRAFT, lab: "openai" }, dir, NOW), undefined);
  assert.equal(takeDraftTurn(TRIAL, task, DRAFT, dir, NOW)?.turn, 1, "none of them took a turn");
  writeFileSync(join(dir, "in-the-way"), "");
  assert.throws(() => takeDraftTurn(TRIAL, task, DRAFT, join(dir, "in-the-way"), NOW), /ENOTDIR|EEXIST/);
});

test("W1-T20593 criterion 3: the committed setting never allows more than the 15 tasks of core that the operator approved", () => {
  const trial = readDraftTrial()!;
  assert.ok(trial.tasks <= 15);
  assert.deepEqual([trial.id, trial.repo, trial.until], ["hand-over-1", "remudero", "2027-01-15T00:00:00Z"]);
});

test("W1-T20593 criterion 3: a setting that is not written in full is refused by name, and none at all is no trial", (t) => {
  const root = ownedFixtureDir(t, "draft-trial-").dir;
  assert.equal(readDraftTrial(root), undefined);
  const path = join(root, ".remudero", "draft-trial.json");
  mkdirSync(dirname(path), { recursive: true });
  const good = { version: "draft-trial-v1", ...TRIAL };
  for (const [over, reason] of [[{ version: "v2" }, /version/], [{ id: "../x" }, /plain name/], [{ repo: "" }, /repo/], [{ tasks: 1.5 }, /whole number/],
    [{ tasks: -1 }, /whole number/], [{ until: "soon" }, /not a time/]] as const) {
    writeFileSync(path, JSON.stringify({ ...good, ...over }));
    assert.throws(() => readDraftTrial(root), reason);
  }
  writeFileSync(path, JSON.stringify(good));
  assert.deepEqual(readDraftTrial(root), TRIAL);
});
