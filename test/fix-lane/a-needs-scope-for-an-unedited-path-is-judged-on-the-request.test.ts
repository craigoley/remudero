// W1-T15484: a fix round whose NEEDS_SCOPE names only paths its diff has not touched yet is judged on the request:
// the writer skips only the changed-path check, every other check and the reviewed amendment PR are unchanged.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { requestScopeAmendment, type ProofAmendmentRecord, type ProofAmendmentWritePorts, type ScopeAmendmentRequest } from "#src/lib/proof-amendment.js";
import { runFixRung } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";

type Row = { step: string } & Record<string, unknown>;
const taskId = "W1-T12543X";
const prNumber = 7;
const shardPath = `plan/tasks.d/${taskId}-fixture.yaml`;
const goodShard = `- id: ${taskId}\n  files: [src/declared.ts]\n  acceptance:\n    - claim: unchanged\n      proof: 'unit test: unchanged'\n`;
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };

// main changes src/shared.ts after the merge base; the branch changes only its declared file.
function branchBehindMain() {
  const repo = gitRepo({ kind: "w1-t12543-scope" });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  put("src/declared.ts", "export const declared = 1;\n");
  put("src/shared.ts", "export const shared = 1;\n");
  put(".github/workflows/ci.yml", "name: ci\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed");
  const seed = repo.git("rev-parse", "HEAD");
  put("src/shared.ts", "export const shared = 2;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main changes shared");
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const mainSha = repo.git("rev-parse", "HEAD");
  repo.git("reset", "-q", "--hard", seed);
  put("src/declared.ts", "export const declared = 2;\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "the PR's own change");
  return { repo, put, mainSha };
}

interface Plan {
  /** paths the worker names in NEEDS_SCOPE */ requested?: string[];
  /** paths the worker edits */ edited?: string[];
  /** shard text per findShard call; the last one repeats */ shards?: string[];
  /** fetchPrBody throws on these 1-based calls */ bodyThrowsOn?: number[];
  existingAmendment?: boolean;
  branch?: string;
  body?: string;
  taskId?: string;
}

function harness(plan: Plan = {}) {
  const { repo, put, mainSha } = branchBehindMain();
  const requested = plan.requested ?? ["src/shared.ts"];
  const edited = plan.edited ?? requested;
  const shards = plan.shards ?? [goodShard];
  const rows: Row[] = [];
  const records = new Map<string, ProofAmendmentRecord>();
  const prs: string[] = [];
  const issues: Array<{ title: string; body: string }> = [];
  const updates: number[] = [];
  let shardReads = 0;
  let bodyReads = 0;
  let spawns = 0;
  const ports: ProofAmendmentWritePorts = {
    repoDir: repo.dir,
    findShard: () => ({ path: shardPath, text: shards[Math.min(shardReads++, shards.length - 1)] }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: () => {}, gitAdd: () => {},
    gitCommit: () => "amendment-sha", gitPush: () => {}, probeExisting: () => plan.existingAmendment
      ? { prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 } : undefined,
    createPr: (opts) => { prs.push(opts.head); return { prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 }; },
    worktreePathFor: () => "/amendment", lookupIdentity: (key) => records.get(key),
    recordIdentity: (key, record) => { records.set(key, record); }, updateBranch: () => ({ ok: true }),
  };
  const round = async (ciLog?: string) => {
    const headSha = repo.git("rev-parse", "HEAD");
    const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
      state: "failure", criteria: [{ claim: "selector edge", proof: "unit test: edge", met: false, reason: "red",
        proof_exec: "not_executable" }], summary: "red", testTheater: false, floorDegraded: false, capped: false,
      keywordOnly: false, planOnly: false, headSha, reviewerOutcome: "failure",
    };
    return runFixRung({
      taskId: plan.taskId ?? taskId, runId: `${taskId}-run`, task: { id: plan.taskId ?? taskId, title: "selector edge", files: ["src/declared.ts"] },
      prUrl: `https://github.com/acme/remudero/pull/${prNumber}`, branch: plan.branch ?? `run-${taskId}-1`,
      worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
      config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
      budgetUsd: 10, strikeCap: 2, initialReview: review,
      ...(ciLog === undefined ? {} : { ciFailures: [{ name: "ci-shard (1/8)", logTail: ciLog }] }),
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
      escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
      deps: {
        spawn: async () => {
          spawns++;
          for (const path of edited) put(path, `export const edit = ${spawns};\n`);
          return {
            sessionId: "fix-session", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${requested.join(",")}`, blocks: [],
            stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        scopeAmendmentWritePorts: ports,
        updateBranch: (n) => { updates.push(n); return { ok: true }; },
        fetchPrDiffFiles: async () => ["src/declared.ts"],
        waitForCiGreen: async () => "green",
        runReview: async () => review,
        fetchPrBody: async () => {
          bodyReads++;
          if (plan.bodyThrowsOn?.includes(bodyReads)) throw new Error(`gh pr view failed on read ${bodyReads}`);
          return plan.body ?? `Remudero-Task: ${taskId}`;
        },
        readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
        push: () => {},
        issues: { create: (title, body) => { issues.push({ title, body }); return "https://github.com/acme/remudero/issues/1"; },
          listOpen: () => [], comment: () => {} },
        ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
        log: (step, extra) => { rows.push({ step, task_id: plan.taskId ?? taskId, pr_number: prNumber, ...extra }); }, say: () => {}, account: (result) => result,
      },
    });
  };
  const scopeRows = () => rows.filter((row) => row.step === "fix.scope_amendment");
  const refusals = () => rows.filter((row) => row.step === "fix.commit_refused");
  return { repo, mainSha, rows, prs, issues, updates, round, scopeRows, refusals,
    counts: () => ({ spawns, shardReads, bodyReads }) };
}


test("W1-T15484 criterion 1: an untouched NEEDS_SCOPE path opens one amendment judged on the request and the round stands down", async () => {
  for (const requested of [["src/shared.ts"], ["src/shared.ts", "src/other.ts"]]) {
    const h = harness({ requested, edited: ["src/declared.ts"] });
    const result = await h.round();
    assert.deepEqual(h.scopeRows().map((row) => [row.outcome, row.reason, row.retry]), [["created", undefined, undefined]]);
    assert.deepEqual(h.scopeRows()[0]?.paths, requested, "exactly the requested paths");
    assert.equal(h.scopeRows()[0]?.judged_on_request, true);
    assert.equal(h.scopeRows()[0]?.dropped_paths, undefined);
    assert.deepEqual(h.prs, [`scope-amendment/${taskId}-${prNumber}`]);
    assert.deepEqual(h.refusals(), [], "no fix.commit_refused is written");
    assert.equal(result.outcome, "stood_down");
    assert.equal(result.reason, "awaiting scope amendment merge");
    assert.equal(h.rows.findLast((row) => row.step === "fix.done")?.subtype, "scope_amendment_pending");
    assert.equal(h.issues.length, 0);
    assert.equal(h.counts().spawns, 1);
  }
});

function unit(extra: Partial<ScopeAmendmentRequest> = {}, shard = goodShard) {
  const created: string[] = [];
  const written: Array<{ path: string; text: string }> = [];
  const records = new Map<string, ProofAmendmentRecord>();
  const ports: ProofAmendmentWritePorts = {
    repoDir: "/repo", findShard: () => ({ path: shardPath, text: shard }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: (path, text) => { written.push({ path, text }); }, gitAdd: () => {},
    gitCommit: () => "amendment-sha", gitPush: () => {}, probeExisting: () => undefined,
    createPr: (opts) => { created.push(opts.head); return { prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 }; },
    worktreePathFor: () => "/amendment", lookupIdentity: (key) => records.get(key),
    recordIdentity: (key, record) => { records.set(key, record); }, updateBranch: () => ({ ok: true }),
  };
  const ask = (paths: string[], more: Partial<ScopeAmendmentRequest> = {}) => requestScopeAmendment({
    taskId, prNumber, prUrl: `https://github.com/acme/remudero/pull/${prNumber}`, headSha: "a".repeat(40),
    trailerTaskId: taskId, headRef: `run-${taskId}-1`, paths, changedPaths: [], mode: "judged-on-request", ...extra, ...more,
  }, ports);
  return { ask, created, written };
}

test("W1-T15484 criterion 2: an untouched path is refused for every other reason and lands only through the amendment PR", () => {
  const refusals: Array<[string, string]> = [["src/../x.ts", "invalid-path"], ["plan/tasks.yaml", "plan-path"],
    ["test/a.test.ts", "test-path"], ["scripts/comment-load-baseline.json", "instrument-path"]];
  for (const [path, reason] of refusals) {
    const u = unit();
    const outcome = u.ask([path]);
    assert.deepEqual([outcome.kind, "reason" in outcome ? outcome.reason : undefined], ["refused", reason], path);
    assert.deepEqual(u.created, []);
    assert.deepEqual(u.written, []);
  }
  const declared = unit({}, `- id: ${taskId}\n  files: [src/declared.ts, src/shared.ts]\n`).ask(["src/shared.ts"]);
  assert.deepEqual([declared.kind, "reason" in declared ? declared.reason : undefined], ["refused", "already-declared"]);
  const u = unit();
  const granted = u.ask(["src/shared.ts"]);
  assert.equal(granted.kind, "created");
  assert.deepEqual(u.created, [`scope-amendment/${taskId}-${prNumber}`]);
  assert.equal(u.written.length, 1, "the only write is the amendment's own shard");
  assert.ok(u.written[0]!.path.startsWith("/amendment"), u.written[0]!.path);
  assert.ok(u.written[0]!.text.includes("src/shared.ts"));
  assert.ok(!goodShard.includes("src/shared.ts"), "the task's files are unchanged until the amendment PR merges");
});

test("W1-T15484 criterion 3: a mixed ask amends the touched path, a build ask keeps path-not-changed, a repeat resumes", async () => {
  const mixed = harness({ requested: ["src/shared.ts", "src/untouched.ts"], edited: ["src/shared.ts"] });
  await mixed.round();
  assert.deepEqual(mixed.scopeRows()[0]?.paths, ["src/shared.ts"]);
  assert.deepEqual(mixed.scopeRows()[0]?.dropped_paths, ["src/untouched.ts"]);
  assert.equal(mixed.scopeRows()[0]?.judged_on_request, undefined);

  const build = unit().ask(["src/shared.ts"], { kind: "build", prNumber: 0 });
  assert.deepEqual([build.kind, "reason" in build ? build.reason : undefined, "detail" in build ? build.detail : undefined],
    ["refused", "path-not-changed", "src/shared.ts"]);

  const repeat = harness({ requested: ["src/shared.ts"], edited: ["src/declared.ts"] });
  await repeat.round();
  const again = await repeat.round();
  assert.deepEqual(repeat.scopeRows().map((row) => row.outcome), ["created", "resumed"]);
  assert.deepEqual(repeat.prs, [`scope-amendment/${taskId}-${prNumber}`], "one amendment, not a second");
  assert.equal(repeat.issues.length, 0, "the PR is not escalated");
  assert.match(String(again.reason), /^awaiting scope amendment/);
  assert.equal(again.outcome, "stood_down");
  assert.deepEqual(repeat.refusals(), []);
});

test("W1-T15484 criterion 4: judging on the request skips only the changed-path check", () => {
  const plain = unit({ mode: undefined }).ask(["src/shared.ts"]);
  assert.deepEqual([plain.kind, "reason" in plain ? plain.reason : undefined], ["refused", "path-not-changed"],
    "without the mode the changed-path check still applies");
  const judged = unit().ask(["src/shared.ts"]);
  assert.equal(judged.kind, "created");
  const touchedToo = unit({ changedPaths: ["src/shared.ts"], mode: undefined }).ask(["src/shared.ts"]);
  assert.equal(touchedToo.kind, "created", "a touched path is granted the same way");
  for (const path of ["plan/tasks.yaml", "test/a.test.ts", "src/../x.ts", "scripts/comment-load-baseline.json"]) {
    const withMode = unit().ask([path]);
    const withoutMode = unit({ mode: undefined, changedPaths: [path] }).ask([path]);
    assert.deepEqual(withMode, withoutMode, `${path}: the same refusal as a touched path`);
  }
  const u = unit();
  u.ask(["src/shared.ts"]);
  assert.deepEqual(u.created.length, 1, "the amendment lands only through its reviewed PR");
});
