import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
import type { Config } from "#src/lib/config.js";
import { requestScopeAmendment, type ProofAmendmentRecord, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T19002X";
const kept = "src/kept.ts";
const caller = "src/caller.ts";
const outdated = "test/outdated.test.ts";
const other = "test/other.test.ts";
const added = "test/added.test.ts";
const branch = `run-${taskId}-1791469669000`;
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Row = Record<string, unknown> & { step: string };

const refusal = (...paths: string[]) => `canonical-task-scope-exceeded: ${taskId} changes paths outside its merge-base scope: ` +
  `${paths.map((path) => JSON.stringify(path)).join(", ")}. Merge a separate scope amendment before changing those paths.`;

function writer(files: readonly string[]) {
  const writes: string[] = [];
  const records = new Map<string, ProofAmendmentRecord>();
  const deps: ProofAmendmentWritePorts = {
    repoDir: "/fixture",
    findShard: () => ({ path: `plan/tasks.d/${taskId}.yaml`, text: `- id: ${taskId}\n  files: [${files.join(", ")}]\n  acceptance: []\n` }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: (_path, text) => { writes.push(text); },
    gitAdd: () => {}, gitCommit: () => "amendment-sha", gitPush: () => {}, probeExisting: () => undefined,
    createPr: () => ({ prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 }),
    worktreePathFor: () => "/amendment", lookupIdentity: (key) => records.get(key),
    recordIdentity: (key, record) => { records.set(key, record); }, updateBranch: () => ({ ok: true }),
  };
  return { deps, records, files: () => writes.map((text) => parse(text)[0].files as string[]) };
}

/** One fix round on a head whose review refused `refused` as undeclared; the worker answers with `reports`. */
async function round(t: TestContext, over: { reports: string[]; refused?: string[]; gateRefused?: string[]; files?: string[];
  edits?: string[]; ledger?: Row[]; noMain?: true; ports?: ReturnType<typeof writer> }) {
  const files = over.files ?? [kept];
  const ports = over.ports ?? writer(files);
  const repo = gitRepo({ scope: t, kind: "refused-test-scope" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [kept, caller]) put(path, "export const value = 1;\n");
  for (const path of [outdated, other]) put(path, "import { test } from 'node:test';\ntest('old', () => {});\n");
  put("plan/tasks.yaml", "[]\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  for (const path of [kept, caller]) put(path, "export const value = 2;\n");
  for (const path of [outdated, added]) put(path, "import { test } from 'node:test';\ntest('new', () => {});\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "the build edits an older test");
  const headSha = repo.git("rev-parse", "HEAD");
  if (over.noMain) repo.git("update-ref", "-d", "refs/remotes/origin/main");
  mkdirSync(join(repo.dir, ".git", "state"));
  const rows: Row[] = (over.ledger ?? []).map((row) => ({ head_sha: headSha, ...row }));
  const prompts: string[] = [];
  const review = {
    state: "failure" as const, summary: "scope", headSha, reviewerOutcome: "failure", capped: false, floorDegraded: false,
    keywordOnly: false, planOnly: false, testTheater: false,
    criteria: [{ claim: "the diff stays inside the task's declared files", proof: "", met: false, floorMet: false,
      reason: over.refused?.length ? refusal(...over.refused) : "red", proof_exec: "not_executable" as const }],
  };
  const result = await runFixRung({
    taskId, runId: "refused-test-scope", task: { id: taskId, title: "change the value", files },
    prUrl: "https://github.com/acme/remudero/pull/7", branch, worktreePath: repo.dir,
    initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 1, initialReview: review,
    ...(over.gateRefused === undefined ? {} : { ciFailures: [{ name: "acceptance-author-gate",
      logTail: `acceptance-author-gate: REFUSED (canonical-task-scope-exceeded) — ${refusal(...over.gateRefused).replace(/^[^ ]+ /, "")}` }] }),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async ({ prompt }) => {
        const text = over.reports[prompts.length];
        assert.ok(text, "unexpected worker dispatch");
        prompts.push(prompt);
        for (const path of over.edits ?? []) put(path, "export const value = 3;\n");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
          isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      scopeDeclaredAtCatalogMain: async (_id, paths) => ({ declared: [], undeclared: [...paths], commit: "main" }),
      scopeAmendmentWritePorts: ports.deps,
      fetchPrBody: async () => `Remudero-Task: ${taskId}`, fetchPrDiffFiles: async () => [kept, caller, outdated],
      readHeadShaForProvenance: () => headSha, readLiveState: async () => ({ ok: true, state: "OPEN" }),
      push: () => assert.fail("the round waits for its amendment"), readRemoteBranchHead: async () => headSha,
      waitForCiGreen: async () => "green", runReview: async () => ({ ...review, state: "success" }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, ".git", "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: (r) => r,
    },
  });
  return { rows, prompts, result, ports, amendments: rows.filter((row) => row.step === "fix.scope_amendment") };
}

test("W1-T19002 criterion 1: a refused older test the worker asks for opens one scope amendment", async (t) => {
  for (const source of [{ refused: [outdated] }, { gateRefused: [outdated] }]) {
    const f = await round(t, { ...source, reports: [`FIX_OUTCOME: NEEDS_SCOPE ${outdated}`] });
    assert.deepEqual(f.amendments.map((row) => [row.outcome, row.paths]), [["created", [outdated]]], JSON.stringify(f.rows));
    assert.deepEqual(f.ports.files(), [[kept, outdated]]);
    assert.equal(f.result.reason, "awaiting scope amendment merge");
    assert.equal(f.prompts.length, 1, "no second worker is told the test was already admitted");
  }
  const mixed = await round(t, { refused: [outdated], edits: [caller], reports: [`FIX_OUTCOME: NEEDS_SCOPE ${caller},${outdated}`] });
  assert.deepEqual(mixed.ports.files(), [[kept, caller, outdated]], "one amendment carries both");
  // Both edits are on the head already, so the round edits neither.
  const unedited = await round(t, { refused: [caller, outdated], reports: [`FIX_OUTCOME: NEEDS_SCOPE ${caller},${outdated}`] });
  assert.deepEqual(unedited.ports.files(), [[kept, caller, outdated]], "and so it does when the round edits neither");
});

test("W1-T19002 criterion 2: a test no refusal named is never asked for as scope", async (t) => {
  const unnamed = await round(t, { refused: [outdated], reports: [`FIX_OUTCOME: NEEDS_SCOPE ${other}`, `FIX_OUTCOME: NEEDS_SCOPE ${other}`] });
  assert.equal(unnamed.amendments[0]?.outcome, "tests-admitted");
  assert.equal(unnamed.amendments.at(-1)?.reason, "test-path");
  assert.deepEqual(unnamed.ports.files(), []);
  const declared = await round(t, { refused: [outdated], files: [kept, outdated], reports: ["FIX_OUTCOME: NEEDS_DESIGN stop"] });
  assert.doesNotMatch(declared.prompts[0]!, /test files refused as outside/, "a test the contract now declares is no longer refused");
  const undeclared = await round(t, { refused: [outdated], files: [], reports: ["FIX_OUTCOME: NEEDS_DESIGN stop"] });
  assert.doesNotMatch(undeclared.prompts[0]!, /test files refused as outside/, "a task without files has no scope to amend");

  const request = { taskId, prNumber: 7, prUrl: "https://github.com/acme/remudero/pull/7", headSha: "head", headRef: branch };
  const ask = (path: string, extra: Record<string, unknown>) => {
    const outcome = requestScopeAmendment({ ...request, paths: [path], changedPaths: [path], ...extra }, writer([kept]).deps);
    return outcome.kind === "refused" ? outcome.reason : outcome.kind;
  };
  assert.equal(ask(outdated, { refusedTests: [outdated] }), "created");
  assert.equal(ask(outdated, {}), "test-path");
  assert.equal(ask(outdated, { refusedTests: [other] }), "test-path");
  // W1-T19217: the operator let a build ask too, on 2026-12-26; it names each test it broke, and no other is added.
  assert.equal(ask(outdated, { refusedTests: [outdated], kind: "build", prNumber: 0 }), "created");
  assert.equal(ask(outdated, { kind: "build", prNumber: 0 }), "test-path", "a build adds no test it did not name as broken");
  assert.equal(ask("plan/tasks.yaml", { refusedTests: ["plan/tasks.yaml"] }), "plan-path");
  assert.equal(ask("scripts/comment-load-baseline.json", { refusedTests: ["scripts/comment-load-baseline.json"] }), "instrument-path");
});

test("W1-T19002 criterion 3: the round is told to keep every assertion that still applies or restore the test", async (t) => {
  const f = await round(t, { refused: [outdated, caller], reports: ["FIX_OUTCOME: NEEDS_DESIGN stop"] });
  const note = f.prompts[0]!.split("\n").find((line) => line.includes("test files refused as outside")) ?? "";
  assert.match(note, new RegExp(`declared files: ${outdated}\\.`), "only the test files are named");
  assert.match(note, /keep every assertion that still applies/);
  assert.match(note, /otherwise restore its merge-base content/);
  assert.match(note, /FIX_OUTCOME: NEEDS_SCOPE/);
  const plain = await round(t, { reports: ["FIX_OUTCOME: NEEDS_DESIGN stop"] });
  assert.doesNotMatch(plain.prompts[0]!, /test files refused as outside/);
});

test("W1-T19002 criterion 4: a later round takes the merged amendment without asking again", async (t) => {
  const ports = writer([kept]);
  const asked = await round(t, { refused: [outdated], reports: [`FIX_OUTCOME: NEEDS_SCOPE ${outdated}`], ports });
  const created = asked.amendments[0]!;
  // The next review no longer names the test, so only the recorded request says it was admitted.
  const { head_sha: _head, ...row } = created;
  const waiting = await round(t, { ledger: [row as Row], reports: [], ports });
  assert.deepEqual(waiting.amendments.slice(1).map((r) => [r.outcome, r.reason]), [["resumed", undefined]]);
  assert.equal(waiting.prompts.length, 0, "no worker runs while the amendment waits");
  assert.equal(ports.files().length, 1, "and no second amendment opens");
});

test("W1-T19002 criterion 5: a refused test that is new on the head stays refused", async (t) => {
  const stop = ["FIX_OUTCOME: NEEDS_DESIGN stop"];
  const asked = `FIX_OUTCOME: NEEDS_SCOPE ${added}`;
  const f = await round(t, { refused: [added], reports: [asked, asked] });
  assert.equal(f.amendments[0]?.outcome, "tests-admitted", "handled exactly as before the trial");
  assert.equal(f.amendments.at(-1)?.reason, "test-path");
  assert.deepEqual(f.ports.files(), []);
  const both = await round(t, { refused: [outdated, added], reports: stop });
  assert.match(both.prompts[0]!, new RegExp(`declared files: ${outdated}\\.`), "only the test main holds is named");
  const unread = await round(t, { refused: [outdated], noMain: true, reports: stop });
  assert.doesNotMatch(unread.prompts[0]!, /test files refused as outside/, "an unread main admits nothing");
});
