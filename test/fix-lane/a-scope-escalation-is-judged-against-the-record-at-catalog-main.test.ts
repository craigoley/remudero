import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { runFixRung, type FixRungOptions } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { escalationContractRevision, escalationHeadSha, taskContractRevision, type IssueGateway, type OpenIssue } from "#src/lib/escalate.js";
import type { Plan } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { buildSweepEffects, HELD_ESCALATION_SLO_MS, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { anchoredFixOutcome, decideFixOutcomeAction } from "#src/lib/fix-outcome.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { priorRoundRuling } from "#src/lib/fix-progress-judge.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T900529";
const kept = "src/kept.ts";
const shared = "src/catalog/shared.ts";
const extra = "src/extra.ts";
const branch = `run-${taskId}-1`;
const prUrl = "https://github.com/acme/remudero/pull/7";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const title = "repair the fixture";
const contract = [{ claim: "the red is repaired", proof: `grep: repaired in ${kept}` }];
const task = (files: string[], catalog: "ops" | "public") => ({ id: taskId, title, catalog, files, acceptance: contract });
const yaml = (files: readonly string[]) => JSON.stringify([{
  id: taskId, title, repo: "remudero", files, acceptance: contract, depends_on: [], type: "implement", risk: "high", verify: "auto",
}]);

function opsCatalog(files: string[]) {
  const repo = "acme/ops";
  const base = `repos/${repo}`;
  const text = yaml(files);
  const sha = (value: string) => createHash("sha1").update(value).digest("hex");
  const commit = sha(text), tree = sha(commit), plan = sha(tree);
  const blob = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
  const ref = `${base}/git/ref/heads/main`;
  const responses = new Map<string, unknown>([
    [base, { id: 28, full_name: repo, default_branch: "main" }],
    [ref, { object: { type: "commit", sha: commit } }],
    [`${base}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
    [`${base}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }],
    [`${base}/git/trees/${plan}`, { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
    [`${base}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }],
  ]);
  const reads: string[] = [];
  return { repo, commit, ref, reads, api: async (path: string) => {
    reads.push(path);
    assert.ok(responses.has(path), path);
    return responses.get(path);
  } };
}

function fixture(t: TestContext, mainFiles: string[], catalog: "ops" | "public" = "ops", sourceLabelOnly = false) {
  const repo = gitRepo({ scope: t });
  const remote = gitRepo({ scope: t, bare: true });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [kept, shared, extra]) put(path, "original\n");
  put("plan/tasks.yaml", catalog === "public" ? yaml(mainFiles) : "[]");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "record at main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  const publicMain = repo.git("rev-parse", "refs/remotes/origin/main");
  repo.git("checkout", "-qb", branch);
  put(kept, "initial PR edit\n");
  repo.git("commit", "-qam", "initial PR edit");
  repo.git("push", "-q", "origin", branch);

  const ops = opsCatalog(mainFiles);
  const state = join(repo.dir, ".git", "state");
  mkdirSync(state);
  writeFileSync(join(state, "plan-destination.json"), JSON.stringify({ repository: ops.repo, kinds: [] }));
  // Keep the rung's state beside fixture Git metadata so neither worker staging path can see it.
  const ledgerPath = join(state, "ledger.ndjson");
  const read = () => readLedgerLines(ledgerPath);
  const rows: Array<Record<string, unknown>> = [];
  const prompts: string[] = [];
  const issues: OpenIssue[] = [];
  const closed: Array<{ url: string; comment: string }> = [];
  const amendmentReads: string[] = [];
  const scopeCalls: string[][] = [];
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);
  const unexpectedWrite = () => assert.fail("the fixture's scope writer refuses before writes");

  async function round(files: string[], reports: string[][], override: Partial<FixRungOptions["deps"]> = {}, repairPath = kept) {
    const headSha = remoteHead();
    const review = {
      state: "failure", criteria: [{ ...contract[0]!, met: false, reason: "red", proof_exec: "not_executable" }],
      summary: "red", headSha, reviewerOutcome: "failure", capped: false, floorDegraded: false,
      keywordOnly: false, planOnly: false, testTheater: false,
    } satisfies FixRungOptions["initialReview"];
    const runId = "private-fix-run-marker";
    const roundTask = { ...task(files, catalog), design: "private-task-record-marker",
      ...(sourceLabelOnly ? { catalog: undefined, sourcePath: catalog === "ops" ? "tasks.yaml" : "plan/tasks.yaml" } : {}) };
    let call = 0;
    return runFixRung({
      taskId, runId, task: roundTask,
      prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
      config: { root: join(repo.dir, ".git"), workerProviders: { harnessCommitsFix: true } } as Config,
      budgetUsd: 10, strikeCap: 1, initialReview: review, guardRoundHead: true,
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
      partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
      escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
      deps: {
        spawn: async ({ prompt }) => {
          const report = reports[call++];
          assert.ok(report, "unexpected worker round");
          prompts.push(prompt);
          put(report.length ? kept : repairPath, `repaired in round ${prompts.length}\n`);
          return {
            provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1,
            text: report.length ? `FIX_OUTCOME: NEEDS_SCOPE ${report.join(",")}` : "FIX_OUTCOME: FIXED",
            blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
            model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
            modelUsage: {}, compactionEvents: [], qualitySuspect: false,
          } satisfies WorkerResult;
        },
        opsScopeAmendment: { catalogLookup: {
          api: ops.api,
          opsSnapshot: { outcome: "malformed", counts: {} as never },
          readLastGood: async () => ({ outcome: "none", reason: "no_record" }),
        } },
        fetchPrBody: async () => { amendmentReads.push("read body"); return `Remudero-Task: ${taskId}`; },
        fetchPrDiffFiles: async () => [kept],
        readLiveState: async () => ({ ok: true, state: "OPEN" }),
        scopeAmendmentWritePorts: {
          repoDir: repo.dir, findShard: unexpectedWrite, lookupIdentity: unexpectedWrite, probeExisting: unexpectedWrite,
          worktreePathFor: unexpectedWrite, worktreeAdd: unexpectedWrite, worktreeRemove: unexpectedWrite, writeFile: unexpectedWrite,
          gitAdd: unexpectedWrite, gitCommit: unexpectedWrite, gitPush: unexpectedWrite, createPr: unexpectedWrite,
          recordIdentity: unexpectedWrite, updateBranch: unexpectedWrite,
        },
        push: (_path, ref, head) => { repo.git("push", "-q", "origin", `${head}:refs/heads/${ref}`); },
        readRemoteBranchHead: async () => remoteHead(),
        waitForCiGreen: async () => "green",
        runReview: async () => ({ ...review, state: "success", headSha: remoteHead() }),
        issues: {
          create: (issueTitle, body) => {
            const number = issues.length + 1;
            const url = `https://github.com/acme/remudero/issues/${number}`;
            issues.push({ number, title: issueTitle, body, url });
            return url;
          },
          listOpen: () => issues.filter(issue => !closed.some(({ url }) => url === issue.url)),
          closeWithComment: (url, comment) => { closed.push({ url, comment }); },
        },
        ledgerPath, log: (step, fields) => {
          rows.push({ step, task_id: taskId, pr_number: 7, ...fields });
          if (step === "fix.scope_needed") scopeCalls.push(fields?.paths as string[]);
        },
        ledgerLines: () => rows,
        say: () => {}, account: result => result,
        ...override,
      },
    }, fixCommandHost());
  }
  const scopeRows = () => rows.filter(row => row.step === "fix.scope_amendment");
  const landedText = (path: string) => remote.git("show", `${remoteHead()}:${path}`);
  return { repo, ops, publicMain, state, read, rows, prompts, issues, closed, amendmentReads, scopeCalls, scopeRows, remoteHead, landedText, round };
}

const RECORDED = "a".repeat(64);
const AMENDED = "b".repeat(64);

/** #21217's shape at the sweep: the fix rung stood down on an open ops escalation (no Contract line; its birth row
 *  recorded RECORDED) more than HELD_ESCALATION_SLO_MS ago, and the record at main may since have moved. */
function heldPastDeadline(t: TestContext, current: { cached?: string; atMain?: string }, contractLine = false) {
  const minute = 60_000;
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  const at = (offset: number) => new Date(now + offset).toISOString();
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}scope-contract-deadline-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const pr = 21217, head = "fe8d030".padEnd(40, "0"), run = "held-escalation-run";
  const prUrl = `https://github.com/acme/remudero/pull/${pr}`;
  const issueUrl = "https://github.com/acme/remudero/issues/21218";
  const heldAt = at(-HELD_ESCALATION_SLO_MS - minute);
  const rows: Record<string, unknown>[] = [
    { step: "sweep.disposed", pr_number: pr, head_sha: head, task_id: taskId, run_id: run, disposition: "blocked-fixable",
      acted: true, ts: at(-HELD_ESCALATION_SLO_MS - 30 * minute) },
    { step: "fix.dispatch", task_id: taskId, head_sha: head, run_id: run, mode: "reviewer-unmet", strike: 1,
      ts: at(-HELD_ESCALATION_SLO_MS - 29 * minute) },
    { step: "escalation.issue_opened", task_id: taskId, issue_url: issueUrl,
      triage_subject: { recordedContractRevision: RECORDED }, ts: at(-HELD_ESCALATION_SLO_MS - 20 * minute) },
    { step: "fix.stood_down", task_id: taskId, head_sha: head, run_id: run, site: "rung.strike", read_head_sha: head,
      reason: `a needs-human escalation for this exact (task, PR, head ${head}, cause) is ALREADY OPEN and awaiting a human ` +
        `(${issueUrl}) — standing down`, read_contract_revision: RECORDED, ts: heldAt },
  ];
  const calls: string[] = [];
  const open: OpenIssue[] = [{ number: 21218, url: issueUrl, title: "[BLOCKED] review false-block",
    body: `**Task:** ${taskId}\n**Class:** BLOCKED\n${prUrl}\n**Head:** ${head}\n**Cause:** review\n` +
      (contractLine ? `**Contract:** ${RECORDED}\n` : "") }];
  const closed = new Set<number>();
  const issues: IssueGateway = { ensureLabel: () => true, listOpen: () => open,
    create: () => { calls.push("create"); return issueUrl; }, comment: () => { calls.push("comment"); } };
  const ledgerPath = join(root, "ledger.ndjson");
  const effects = buildSweepEffects({ owner: "acme", repo: "remudero", repoRoot: root,
    config: { root, claudeBin: "/bin/true" } as Config, plan: { tasks: [], byId: new Map() } as unknown as Plan,
    ledgerPath, runId: run, log: () => undefined, issuesImpl: issues, ghRunImpl: () => undefined, nowMsImpl: () => now,
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }) });
  const deps = {
    strikeLadder: effects.strikeLadder,
    fixProgressJudge: async () => ({ verdict: "change-approach", reason: "held twice", approach: "rebuild" }),
    readTaskContractRevision: () => current.cached,
    readTaskContractRevisionAtMain: () => current.atMain,
    readOpenEscalations: () => open,
    arm: () => { calls.push("arm"); },
    close: (candidate: OpenPrView) => { calls.push("close"); closed.add(candidate.prNumber); },
    updateBranch: () => { calls.push("refresh"); return "updated"; },
    dispatchFix: () => { calls.push("fix"); },
    escalate: () => { calls.push("escalate"); },
    claimFixAdmission: () => ({ admitted: true }),
    readLiveState: (candidate: OpenPrView) => ({ ok: true, state: closed.has(candidate.prNumber) ? "CLOSED" : "OPEN",
      headSha: candidate.headSha }),
    ledgerPath, runId: run,
    readLedger: () => rows, appendLine: (_path: string, row: Record<string, unknown>) => { rows.push({ ts: at(0), ...row }); },
    now: () => now, log: () => undefined,
  } as unknown as SweepDeps;
  const view: OpenPrView = {
    prNumber: pr, prUrl, taskId, headSha: head, headRefName: `run-${taskId}-1796290377167`, checksState: "green",
    reviewState: "failure", priorStrikes: 1, autoMergeArmed: false, lastActivityAt: heldAt,
    unmetCriteria: [{ claim: "the run-task path is repaired", proof: "unit test: run-task", met: false,
      reason: "src/run-task.ts was outside the files", proof_exec: "executed_pass" }],
    body: `Repairs the run-task path.\n\nRemudero-Task: ${taskId}\n`,
  };
  return { rows, calls, sweep: () => runSweep([view], deps) };
}

test("W1-T15277 criterion 1: a declaration in both contracts goes back to the worker on the same rung", async t => {
  for (const catalog of ["ops", "public"] as const) {
    const f = fixture(t, [kept, "src/catalog/*"], catalog, true);
    await f.round([kept, "src/catalog/*"], [[shared], []], {}, shared);
    const commit = catalog === "ops" ? f.ops.commit : f.publicMain;
    assert.deepEqual(f.scopeRows().map(row => [row.outcome, row.paths, row.record_commit]), [["already-declared", [shared], commit]]);
    assert.equal(f.issues.length, 0);
    assert.deepEqual(f.scopeCalls, []);
    assert.equal(f.prompts.length, 2);
    assert.ok(f.prompts[1]!.includes(`${shared} are declared in ${taskId}'s files at ${catalog} main ${commit}`));
    assert.match(f.prompts[1]!, /Edit them, do not report NEEDS_SCOPE for them/);
    assert.equal(f.landedText(shared), "repaired in round 2");
    if (catalog === "ops") assert.ok(f.ops.reads.includes(f.ops.ref), "a pinned snapshot cannot prove fresh scope");
  }
});

test("W1-T15277 criterion 2: a moved contract stands down and a mixed ask carries only the undeclared path", async t => {
  for (const catalog of ["ops", "public"] as const) {
    const moved = fixture(t, [kept, shared], catalog);
    const result = await moved.round([kept], [[shared]]);
    assert.equal(result.outcome, "stood_down");
    assert.equal(result.strikes, 0);
    assert.equal(moved.amendmentReads.length, 0);
    assert.deepEqual(moved.issues, []);
    const stopped = moved.rows.find(row => row.site === "rung.scope_contract_moved");
    assert.deepEqual([stopped?.paths, stopped?.record_commit], [[shared], catalog === "ops" ? moved.ops.commit : moved.publicMain]);
    const completion = moved.rows.find(row => row.step === "fix.done");
    assert.equal(completion?.fix_outcome, "scope-contract-moved");
    assert.equal(priorRoundRuling([completion!], taskId, moved.remoteHead()), "scope-contract-moved",
      "a scope question answered before the round must not become a prior-round NEEDS_SCOPE hold");

    // A fresh sweep call can still supply its older PR-head task. The completion receipt causes this
    // invocation to rebuild its contract from catalog main, so the already-answered path is editable.
    await moved.round([kept], [[]]);
    assert.equal(moved.prompts.length, 2);
    assert.deepEqual(moved.rows.find(row => row.step === "fix.scope_contract_refresh")?.files, [kept, shared]);
    assert.equal(moved.issues.length, 0);
  }

  const mixed = fixture(t, [kept, shared]);
  await mixed.round([kept, shared], [[shared, extra]]);
  assert.deepEqual(mixed.scopeCalls, [[extra]]);
  assert.deepEqual(mixed.scopeRows().find(row => row.reason === "path-not-changed")?.paths, [extra]);
  assert.match(mixed.issues[0]?.body ?? "", /needs a scope decision for these exact paths/);
  assert.ok(mixed.issues[0]?.body?.includes(extra));
  assert.ok(!mixed.issues[0]?.body?.includes(shared));
});

test("W1-T15277 criterion 3: a changed ledgered contract closes the issue and admits a round", async t => {
  for (const rotated of [false, true]) {
    const f = fixture(t, [kept, shared]);
    await f.round([kept], [[extra]]);
    const issue = f.issues[0]!;
    assert.equal(escalationHeadSha(issue.body), f.remoteHead());
    assert.equal(escalationContractRevision(issue.body), undefined);
    const recorded = taskContractRevision(task([kept], "ops"));
    const current = taskContractRevision(task([kept, shared], "ops"));
    if (rotated) writeLedger([], { dir: f.state, rotations: [{ at: new Date().toISOString(), rows: f.read(), gz: true }] });
    await f.round([kept, shared], [[]]);
    assert.equal(f.prompts.length, 2);
    assert.equal(f.closed[0]?.url, issue.url);
    assert.ok(f.closed[0]?.comment.includes(`recorded ${recorded}, current ${current}`));
  }

  // Production reaches the rung only through the sweep. A same-head hold that aged past the held-escalation deadline
  // before ops amended the record must dispatch the round whose probe closes the issue, not close and rebuild the PR.
  const held = heldPastDeadline(t, { cached: AMENDED, atMain: AMENDED });
  await held.sweep();
  assert.ok(held.calls.includes("fix"), `the amended record admits the fix round (calls: ${held.calls.join(", ")})`);
  assert.equal(held.calls.includes("close"), false, "an answered question never closes and rebuilds the pull request");
  assert.equal(held.rows.some(row => row.step === "sweep.strike_ladder.requeued"), false);
});

test("W1-T15277 criterion 4: unknown scope and open unanswered questions retain their holds", async t => {
  const testPath = "test/a-repaired-case.test.ts";
  const testOnly = anchoredFixOutcome(`FIX_OUTCOME: NEEDS_SCOPE ${testPath}`);
  assert.deepEqual(decideFixOutcomeAction(testOnly, { admitTests: true }), { kind: "commit" });

  const unreadable = fixture(t, [kept, shared], "public");
  unreadable.repo.git("update-ref", "-d", "refs/remotes/origin/main");
  await unreadable.round([kept], [[shared]]);
  assert.deepEqual(unreadable.scopeRows().find(row => row.reason === "path-not-changed")?.paths, [shared]);

  const f = fixture(t, [kept]);
  await f.round([kept], [[shared]], { scopeDeclaredAtCatalogMain: async () => ({ unreadable: "fixture read refused" }) });
  assert.deepEqual(f.scopeRows().find(row => row.reason === "path-not-changed")?.paths, [shared]);
  const issue = f.issues[0]!;
  const recorded = taskContractRevision(task([kept], "ops"));
  const birth = f.read().find(row => row.step === "escalation.issue_opened");
  assert.deepEqual(birth?.triage_subject && (birth.triage_subject as Record<string, unknown>).recordedContractRevision, recorded);
  assert.doesNotMatch(issue.body ?? "", /\*\*(Contract|Run):\*\*|private-fix-run-marker|private-task-record-marker/);
  assert.ok(!issue.body?.includes(recorded));

  const stillHeld = async (files: string[]) => {
    const held = await f.round(files, []);
    assert.match(held.reason, /ALREADY OPEN/);
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(f.closed, []);
  };
  await stillHeld([kept]);
  const cachedTask = task([kept, shared], "ops");
  const unreadableMain = await f.round([kept, shared], [], { opsScopeAmendment: { catalogLookup: {
    api: async () => { throw new Error("current ops read refused"); },
    readLastGood: async () => ({ outcome: "ok", plan: { byId: new Map([[taskId, cachedTask]]) },
      binding: { commit: "cached-revision" }, identityDigest: "cached", acceptedAt: 1, ageMs: 1, counts: {} } as never),
  } } });
  assert.match(unreadableMain.reason, /ALREADY OPEN/,
    "a cached dispatched revision cannot release an issue when the fresh catalog read is unreadable");
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.closed, []);
  for (const badRow of [undefined, { ...birth, triage_subject: { recordedContractRevision: [] } }]) {
    writeLedger(badRow ? [badRow] : [], { dir: f.state });
    await stillHeld([kept, shared]);
  }
  writeLedger([birth!], { dir: f.state });
  issue.body += `\n**Contract:** ${taskContractRevision(task([kept, shared], "ops"))}\n`;
  await stillHeld([kept, shared]);

  // The sweep's held-escalation deadline keeps every unanswered hold: a move only a cached (last-good) ops read reports,
  // an unchanged record, and an issue whose own Contract line governs it are each still in front of a person.
  for (const [current, contractLine] of [[{ cached: AMENDED }, false], [{ cached: RECORDED, atMain: RECORDED }, false],
    [{ cached: RECORDED, atMain: AMENDED }, true]] as const) {
    const held = heldPastDeadline(t, current, contractLine);
    await held.sweep();
    assert.equal(held.calls.includes("fix"), false, `the hold stands (${JSON.stringify(current)}, contract line ${contractLine})`);
  }
});
