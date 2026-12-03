import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung, type FixRungOptions } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { escalationContractRevision, taskContractRevision, type OpenIssue } from "#src/lib/escalate.js";
import { anchoredFixOutcome, decideFixOutcomeAction } from "#src/lib/fix-outcome.js";
import type { OpsCatalogApi } from "#src/lib/ops-catalog-source.js";
import { readLedgerLines } from "#src/lib/status.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { fixCommandHost } from "#src/run-task.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";

type Row = { step: string } & Record<string, unknown>;
const taskId = "W1-T900277";
const branch = `run-${taskId}-1796254686685`;
const prUrl = "https://github.com/acme/remudero/pull/7";
const issueUrl = "https://github.com/acme/ops/issues/1";
const own = "src/declared.ts";
const shared = "src/shared.ts";
const other = "src/other.ts";
const instrument = "scripts/comment-load-baseline.json";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const task = (files: string[], catalog: "public" | "ops" = "ops") => ({ id: taskId, title: "repair selector", files, catalog });
const fixed = "FIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(selector): repair its edge case";

function record(files: string[]) {
  return `- id: ${taskId}
  title: repair selector
  repo: remudero
  depends_on: []
  type: implement
  risk: high
  verify: auto
  files: ${JSON.stringify(files)}
  design: private fixture detail
`;
}

function fixture(t: TestContext, mainFiles: string[] = [own], { ops = false, unreadable = false } = {}) {
  const repo = gitRepo({ scope: t, kind: "scope-contract" });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const write = (path: string, contents: string) => {
    const file = join(repo.dir, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  for (const path of [own, shared, other]) write(path, "original\n");
  write("plan/tasks.yaml", unreadable ? "broken: [\n" : record(ops ? [own] : mainFiles));
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  const main = repo.git("rev-parse", "HEAD");
  repo.git("checkout", "-qb", branch);
  write(own, "initial PR change\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const head = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const text = record(mainFiles);
  const sha = (value: string) => createHash("sha1").update(value).digest("hex");
  const commit = sha(text), tree = sha(commit + "tree"), plan = sha(commit + "plan");
  const blob = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
  const apiReads: string[] = [];
  const api: OpsCatalogApi = async path => {
    apiReads.push(path);
    const base = "repos/acme/ops";
    if (path === base) return { id: 42, full_name: "acme/ops", default_branch: "main" };
    if (path === `${base}/git/ref/heads/main`) {
      if (unreadable) throw new Error("ops main is unavailable");
      return { object: { type: "commit", sha: commit } };
    }
    if (path === `${base}/git/commits/${commit}`) return { sha: commit, tree: { sha: tree } };
    if (path === `${base}/git/trees/${tree}`) return { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] };
    if (path === `${base}/git/trees/${plan}`) return { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] };
    assert.equal(path, `${base}/git/blobs/${blob}`);
    return { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") };
  };
  if (ops) write("state/plan-destination.json", JSON.stringify({ repository: "acme/ops", kinds: [] }));
  const rows: Row[] = [], prompts: string[] = [], opened: OpenIssue[] = [], closed: string[] = [];
  const ledgerPath = join(repo.dir, "state", "ledger.ndjson");
  let asks = 0;
  const round = async (contract: FixRungOptions["task"], work: (turn: number) => string, patch: Partial<FixRungOptions["deps"]> = {}) => {
    const review: FixRungOptions["initialReview"] = {
      state: "failure", criteria: [{ claim: "repair selector", proof: "unit test: selector", met: false, reason: "red", proof_exec: "not_executable" }],
      summary: "red", headSha: head(), reviewerOutcome: "failure",
      capped: false, floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
    };
    let turn = 0;
    const cannotWrite = () => assert.fail("no fixture amendment may publish");
    return runFixRung({
      taskId, task: contract, runId: "private-run-id", prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial",
      mount, settingsFile: join(repo.dir, "settings.json"), config: { root: repo.dir, workerProviders: { harnessCommitsFix: true } } as Config,
      budgetUsd: 10, strikeCap: 1, initialReview: review, guardRoundHead: true,
      partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
      escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
      deps: {
        spawn: async args => {
          prompts.push(args.prompt);
          return {
            provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: work(++turn),
            blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        readLiveState: () => ({ ok: true, state: "OPEN" }),
        fetchPrDiffFiles: async () => [own],
        fetchPrBody: async () => { asks++; return `Remudero-Task: ${taskId}`; },
        scopeAmendmentWritePorts: {
          repoDir: repo.dir, findShard: () => undefined, lookupIdentity: () => undefined, probeExisting: () => undefined,
          worktreePathFor: cannotWrite, worktreeAdd: cannotWrite, worktreeRemove: cannotWrite, writeFile: cannotWrite,
          gitAdd: cannotWrite, gitCommit: cannotWrite, gitPush: cannotWrite, createPr: cannotWrite,
          recordIdentity: cannotWrite, updateBranch: cannotWrite,
        },
        ...(ops ? { opsScopeAmendment: { catalogLookup: { api, opsSnapshot: { outcome: "stale",
          counts: { treeEntries: 0, shards: 0, bytes: 0, passes: 0, fetchedObjects: [], cachedObjects: 0 } } } } } : {}),
        push: (_dir, ref, candidate) => { repo.git("push", "-q", "origin", `${candidate}:refs/heads/${ref}`); },
        readRemoteBranchHead: async () => head(),
        waitForCiGreen: async () => "green",
        runReview: async () => ({ ...review, headSha: head(), state: "success", reviewerOutcome: "success" }),
        issues: { listOpen: () => opened.filter(issue => !closed.some(comment => comment.startsWith(issue.url))),
          create: (title, body) => { opened.push({ number: 1, title, body, url: issueUrl }); return issueUrl; },
          closeWithComment: (url, comment) => { closed.push(`${url}: ${comment}`); } },
        ledgerPath, log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
        say: () => {}, account: worker => worker,
        ...patch,
      },
    }, fixCommandHost());
  };
  return { main: ops ? commit : main, write, round, rows, prompts, opened, closed, ledgerPath, apiReads, asks: () => asks,
    scopeRows: () => rows.filter(row => row.step === "fix.scope_amendment") };
}

test("W1-T15277 criterion 1: the current ops scope answers the worker and the next round edits the declared path", async t => {
  const f = fixture(t, [own, shared], { ops: true });
  const result = await f.round(task([own, shared]), turn => {
    if (turn === 1) return `FIX_OUTCOME: NEEDS_SCOPE ${shared}`;
    assert.equal(f.asks(), 0);
    f.write(shared, "repaired\n");
    return fixed;
  }, { captureWorktreeSnapshot: () => ({ status: "", diff: "", untrackedHash: "" }) });
  assert.ok(f.apiReads.includes("repos/acme/ops/git/ref/heads/main"));
  assert.deepEqual(f.opened, []);
  assert.deepEqual(f.scopeRows().map(row => [row.outcome, row.paths, row.main_sha]), [["already-declared", [shared], f.main]]);
  assert.equal(f.prompts.length, 2);
  assert.match(f.prompts[1]!, /src\/shared\.ts are declared.*ops main.*edit them/i);
  assert.equal(result.outcome, "fixed");
});

test("the scope decision applies the round's declared globs and keeps automatic test scope", () => {
  const outcome = anchoredFixOutcome(`FIX_OUTCOME: NEEDS_SCOPE test/selector.test.ts,${shared}`);
  const declaredAtMain = { declared: [shared], undeclared: [], commit: "catalog-tip" };
  assert.deepEqual(decideFixOutcomeAction(outcome, { admitTests: true, roundFiles: ["src/*"], declaredAtMain }),
    { kind: "scope-declared", paths: [shared], commit: "catalog-tip" });
});

test("W1-T15277 criterion 2: a newer contract ends a stale round and a mixed ask keeps only undeclared paths", async t => {
  const moved = fixture(t, [own, "src/shared*"]);
  const result = await moved.round(task([own], "public"), () => `FIX_OUTCOME: NEEDS_SCOPE ${shared}`);
  assert.equal(result.outcome, "stood_down");
  assert.equal(result.strikes, 0);
  assert.ok(moved.rows.some(row => row.step === "fix.stood_down" && row.site === "rung.scope_contract_moved"));
  assert.equal(moved.rows.some(row => row.step === "fix.dispatch"), false);
  assert.equal(moved.asks(), 0);
  assert.deepEqual(moved.opened, []);

  const mixed = fixture(t, [own, shared], { ops: true });
  await mixed.round(task([own, shared]), () => {
    mixed.write(own, "partial repair\n");
    return `FIX_OUTCOME: NEEDS_SCOPE ${shared},${other}`;
  });
  assert.equal(mixed.asks(), 1);
  assert.deepEqual(mixed.scopeRows().map(row => row.paths), [[other], [other]]);
  assert.match(mixed.opened[0]!.body!, /src\/other\.ts/);
  assert.doesNotMatch(mixed.opened[0]!.body!, /src\/shared\.ts/);
});

test("W1-T15277 criterion 3: the pre-strike probe releases the issue using the archived birth of the ops escalation", async t => {
  const f = fixture(t);
  const old = task([own]), current = task([own, shared]);
  await f.round(old, () => `FIX_OUTCOME: NEEDS_SCOPE ${instrument}`);
  assert.equal(escalationContractRevision(f.opened[0]!.body), undefined);
  renameSync(f.ledgerPath, join(dirname(f.ledgerPath), "ledger.2026-11-28T00-00-00-000Z.ndjson"));
  const result = await f.round(current, () => {
    f.write(own, "repaired\n");
    return fixed;
  });
  assert.equal(result.outcome, "fixed");
  assert.equal(f.closed.length, 1);
  assert.ok(f.closed[0]!.includes(`recorded ${taskContractRevision(old)}, current ${taskContractRevision(current)}`));
  assert.equal(f.prompts.length, 2);
});

test("W1-T15277 criterion 4: unreadable scope preserves the ask and unanswered issues still hold", async t => {
  const publicReadFailure = fixture(t, [own, other], { unreadable: true });
  await publicReadFailure.round(task([own, other], "public"), () => `FIX_OUTCOME: NEEDS_SCOPE ${other}`);
  assert.equal(publicReadFailure.asks(), 1);
  assert.equal(publicReadFailure.scopeRows()[0]?.reason, "path-not-changed");
  assert.ok(publicReadFailure.rows.some(row => row.step === "fix.gate_read_error" && row.read === "main_contract"));
  for (const unreadable of [false, true]) {
    const f = fixture(t, unreadable ? [own, other] : [], { ops: true, unreadable });
    const contract = task([own, other]);
    await f.round(contract, () => {
      f.write(own, "partial repair\n");
      return `FIX_OUTCOME: NEEDS_SCOPE ${other}`;
    });
    assert.equal(f.asks(), 1);
    assert.deepEqual(f.scopeRows().map(row => row.outcome), ["refused", "refused-escalated"]);
    assert.equal(f.scopeRows()[0]?.reason, "path-not-changed");
    assert.equal(f.opened.length, 1);
    const issue = f.opened[0]!;
    assert.equal(escalationContractRevision(issue.body), undefined);
    assert.doesNotMatch(issue.body!, /private-run-id|private fixture detail|recordedContractRevision/);
    const revision = taskContractRevision(contract);
    assert.ok(!issue.body!.includes(revision));
    const birth = readLedgerLines(f.ledgerPath).find(row => row.step === "escalation.issue_opened");
    assert.equal(birth?.recordedContractRevision, revision);
    const held = async () => {
      const before = f.prompts.length;
      const result = await f.round(contract, () => assert.fail("an unanswered issue must stop the worker"));
      assert.match(result.reason, /ALREADY OPEN/);
      assert.equal(f.prompts.length, before);
      assert.deepEqual(f.closed, []);
    };
    await held();
    writeFileSync(f.ledgerPath, "");
    await held();
    writeFileSync(f.ledgerPath, JSON.stringify({ ...birth, recordedContractRevision: {} }) + "\n");
    await held();
    issue.body = issue.body!.replace(/(\*\*Head:\*\* [^\n]+)/, `$1\n**Contract:** ${revision}`);
    assert.equal(escalationContractRevision(issue.body), revision);
    writeFileSync(f.ledgerPath, JSON.stringify({ ...birth, recordedContractRevision: taskContractRevision(task([own])) }) + "\n");
    await held();
  }
});
