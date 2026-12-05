import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { freshOpsTaskContractRevision, runFixRung, type FixRungOptions } from "#src/cli/commands/fix.js";
import type { Config } from "#src/lib/config.js";
import { escalationContractRevision, escalationHeadSha, taskContractRevision, type OpenIssue } from "#src/lib/escalate.js";
import { anchoredFixOutcome, decideFixOutcomeAction } from "#src/lib/fix-outcome.js";
import { priorRoundHold } from "#src/lib/fix-progress-judge.js";
import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import type { OpsCatalogLastGood, OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { mergePlanBlobs, type Task } from "#src/lib/plan.js";
import type { TaskLookupResult } from "#src/lib/task-lookup.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { buildSweepEffects, runSweep, type BuildSweepEffectsDeps, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { readLedgerLines } from "#src/lib/status.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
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
/** The same task as the catalog lookup returns it: a whole plan record. */
const catalogRecord = (files: string[]): Task & { catalog: "ops" } => ({ ...task(files, "ops"), catalog: "ops",
  repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "high", status: "queued", attempts: 0 });
const yaml = (files: readonly string[]) => JSON.stringify([{
  id: taskId, title, repo: "remudero", files, acceptance: contract, depends_on: [], type: "implement", risk: "high", verify: "auto",
}]);

function opsCatalog(files: string[]) {
  const repo = "acme/ops";
  const base = `repos/${repo}`;
  const sha = (value: string) => createHash("sha1").update(value).digest("hex");
  const ref = `${base}/git/ref/heads/main`;
  let commit = "";
  let responses = new Map<string, unknown>();
  const setFiles = (currentFiles: string[]) => {
    const text = yaml(currentFiles);
    commit = sha(text);
    const tree = sha(commit), plan = sha(tree);
    const blob = sha(`blob ${Buffer.byteLength(text)}\0${text}`);
    responses = new Map<string, unknown>([
      [base, { id: 28, full_name: repo, default_branch: "main" }],
      [ref, { object: { type: "commit", sha: commit } }],
      [`${base}/git/commits/${commit}`, { sha: commit, tree: { sha: tree } }],
      [`${base}/git/trees/${tree}`, { sha: tree, truncated: false, tree: [{ path: "plan", sha: plan, type: "tree", mode: "040000" }] }],
      [`${base}/git/trees/${plan}`, { sha: plan, truncated: false, tree: [{ path: "tasks.yaml", sha: blob, type: "blob", mode: "100644" }] }],
      [`${base}/git/blobs/${blob}`, { sha: blob, encoding: "base64", size: Buffer.byteLength(text), content: Buffer.from(text).toString("base64") }],
    ]);
  };
  setFiles(files);
  const reads: string[] = [];
  return { repo, get commit() { return commit; }, ref, reads, setFiles, api: async (path: string) => {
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

  async function round(files: string[], reports: string[][], override: Partial<FixRungOptions["deps"]> = {}, repairPath = kept,
    scopeEditPath: string | readonly string[] = kept) {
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
          const editPaths = report.length ? (Array.isArray(scopeEditPath) ? scopeEditPath : [scopeEditPath]) : [repairPath];
          for (const path of editPaths) put(path, `repaired in round ${prompts.length}\n`);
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
        say: () => {}, account: result => result,
        ...override,
      },
    }, fixCommandHost());
  }
  const scopeRows = () => rows.filter(row => row.step === "fix.scope_amendment");
  const landedText = (path: string) => remote.git("show", `${remoteHead()}:${path}`);
  return { repo, ops, publicMain, state, read, rows, prompts, issues, closed, amendmentReads, scopeCalls, scopeRows, remoteHead, landedText, round };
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

/** A rung whose ops scope amendment merged: the resumed round restores the saved edit before its worker runs. */
function recoveryFixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "scope-recovery");
  const checkoutDir = join(root, "repos", "remudero");
  const recordPath = `plan/tasks.d/${taskId}-fixture.yaml`;
  const recordText = `- id: ${taskId}\n  title: ${title}\n  repo: remudero\n  depends_on: []\n  type: implement\n  risk: high\n` +
    `  verify: auto\n  files:\n    - ${kept}\n  acceptance:\n    - claim: the red is repaired\n      proof: "grep: repaired in ${kept}"\n`;
  const opsSnapshot = (text: string): OpsCatalogSnapshot => ({ outcome: "ok", counts: {} as OpsCatalogSnapshot["counts"],
    plan: mergePlanBlobs([{ label: recordPath.slice("plan/".length), text }]) });
  const { clone } = originWithClone(checkoutDir, { scope: t, seed: { "plan/tasks.yaml": "[]\n", [kept]: "original\n", [shared]: "original\n" } });
  for (const [key, value] of [["user.name", GIT_REPO_FIXTURE_IDENTITY.name], ["user.email", GIT_REPO_FIXTURE_IDENTITY.email]]) {
    clone.git("config", key!, value!);
  }
  writeFileSync(join(checkoutDir, kept), "initial PR edit\n");
  clone.git("commit", "-qam", "initial PR edit");
  const head = clone.git("rev-parse", "HEAD");
  const { origin: opsOrigin } = originWithClone(join(root, "repos", "ops"), { scope: t });
  const publisher = gitRepo({ scope: t, cloneFrom: opsOrigin.dir });
  mkdirSync(dirname(join(publisher.dir, recordPath)), { recursive: true });
  writeFileSync(join(publisher.dir, recordPath), recordText);
  publisher.git("add", "-A");
  publisher.git("commit", "-qm", "add the ops record");
  publisher.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(join(root, "state", "plan-destination.json"), JSON.stringify({ repository: "acme/ops", kinds: [] }));

  const opsUrl = "https://github.com/acme/ops/pull/17";
  const rows: Array<Record<string, unknown>> = [];
  const landedInputs: TaskFileInput[] = [];
  const pushed: string[] = [];
  const state = { merged: false, catalog: opsSnapshot(recordText), edit: true, spawns: 0 };
  const review = {
    state: "failure", criteria: [{ ...contract[0]!, met: false, reason: "red", proof_exec: "not_executable" }],
    summary: "red", headSha: head, reviewerOutcome: "failure", capped: false, floorDegraded: false,
    keywordOnly: false, planOnly: false, testTheater: false,
  } satisfies FixRungOptions["initialReview"];
  const round = () => runFixRung({
    taskId, runId: "scope-recovery", task: { id: taskId, title, files: [kept], acceptance: contract }, prUrl, branch,
    worktreePath: checkoutDir, initialSessionId: "initial", mount, settingsFile: join(root, "settings.json"), budgetUsd: 10,
    strikeCap: 2, config: { root, workerProviders: { harnessCommitsFix: true } } as Config, initialReview: review,
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: checkoutDir, reviewerMount: mount },
    deps: {
      spawn: async () => {
        state.spawns++;
        if (state.edit) writeFileSync(join(checkoutDir, shared), "repaired in the asking round\n");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${shared}`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      // The record at main declares the path once the amendment merged; before that it does not.
      scopeDeclaredAtCatalogMain: async (_taskId, paths) => state.merged
        ? { declared: [...paths], undeclared: [], commit: "amended-main" }
        : { declared: [], undeclared: [...paths], commit: "record-main" },
      scopeAmendmentPortsIo: {
        probeExistingPlanPrFn: () => undefined,
        worktreeAddFn: () => assert.fail("the ops record never opens a public worktree"),
        gitPushFn: () => assert.fail("the ops record never pushes a public branch"),
        createPlanPrRestFn: () => assert.fail("the ops record never opens a public PR"),
        isPrMergedNowFn: () => state.merged,
        assertLiveWriteAllowedFn: () => {},
      },
      opsScopeAmendment: {
        catalogLookup: { opsSnapshot: state.catalog, readLastGood: async () => ({ outcome: "none", reason: "no_record" }) },
        landTaskFiles: async (_dir, files) => {
          landedInputs.push(...files);
          return { landed: [recordPath], prUrl: opsUrl, waiting: [], refused: [], setAside: [], pushed: true };
        },
      },
      fetchPrDiffFiles: async () => [kept], fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", headSha: pushed.at(-1) ?? head }),
      readHeadShaForProvenance: () => clone.git("rev-parse", "HEAD"),
      push: (_path, _ref, pushedHead) => { pushed.push(pushedHead ?? clone.git("rev-parse", "HEAD")); },
      issues: { create: () => assert.fail("a declared path never asks a person"), listOpen: () => [] },
      ledgerPath: join(root, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, task_id: taskId, pr_number: 7, ...fields }); },
      say: () => {}, account: result => result,
    },
  }, fixCommandHost());
  return { clone, head, state, rows, landedInputs, pushed, round, opsSnapshot,
    scopeRows: () => rows.filter(row => row.step === "fix.scope_amendment") };
}

test("W1-T15277 criterion 1: a declared path whose merged amendment restored saved work lands that work before any retry", async t => {
  const f = recoveryFixture(t);
  await f.round();
  const created = f.scopeRows().find(row => row.outcome === "created");
  assert.deepEqual([created?.catalog, created?.recovery_status], ["ops", "saved"]);
  f.clone.git("reset", "--hard", f.head);
  f.state.merged = true;
  f.state.catalog = f.opsSnapshot(f.landedInputs[0]!.content);
  f.state.edit = false;
  f.state.spawns = 0;
  const result = await f.round();
  assert.ok(f.scopeRows().some(row => row.outcome === "amendment_merged"), JSON.stringify(f.scopeRows()));
  const admitted = f.scopeRows().find(row => row.outcome === "already-declared");
  assert.deepEqual([admitted?.paths, admitted?.recovered_paths, admitted?.record_commit], [[shared], [shared], "amended-main"]);
  assert.equal(f.state.spawns, 1, `the restored edit lands before any retry: ${result.reason ?? result.outcome}`);
  const landed = f.pushed.at(-1);
  assert.ok(landed && landed !== f.head, "the restored edit is pushed");
  assert.equal(f.clone.git("show", `${landed}:${shared}`), "repaired in the asking round");
});

test("W1-T15277 criterion 2: a moved contract stands down and a mixed ask carries only the undeclared path", async t => {
  const moved = fixture(t, [kept, shared]);
  const result = await moved.round([kept], [[shared]]);
  assert.equal(result.outcome, "stood_down");
  assert.equal(result.strikes, 0);
  assert.equal(moved.amendmentReads.length, 0);
  assert.deepEqual(moved.issues, []);
  const stopped = moved.rows.find(row => row.site === "rung.scope_contract_moved");
  assert.deepEqual([stopped?.paths, stopped?.record_commit], [[shared], moved.ops.commit]);
  // The sweep's NEEDS_SCOPE hold reads this round's fix.done: against the moved record it holds nothing.
  const done = moved.rows.findLast(row => row.step === "fix.done");
  assert.deepEqual([done?.subtype, done?.catalog, done?.contract_revision],
    ["scope_contract_moved", "ops", taskContractRevision(task([kept], "ops"))]);
  const ledger = moved.rows.map(row => ({ ts: new Date().toISOString(), ...row }));
  assert.equal(priorRoundHold(ledger, { taskId, headSha: String(done?.head_sha),
    contractRevision: taskContractRevision(catalogRecord([kept, shared])) }), undefined);

  // A path main newly declares does not hide a path it still lacks: the amendment writer gets that path,
  // and the round is not stood down for the moved contract.
  const movedAndMissing = fixture(t, [kept, shared]);
  const asked = await movedAndMissing.round([kept], [[shared, extra]]);
  assert.ok(!movedAndMissing.rows.some(row => row.site === "rung.scope_contract_moved"), asked.reason);
  assert.deepEqual(movedAndMissing.scopeCalls, [[extra]]);
  assert.deepEqual(movedAndMissing.scopeRows().find(row => row.reason === "path-not-changed")?.paths, [extra]);
  await movedAndMissing.round([kept], [[shared, extra]], {}, kept, [kept, extra]);
  assert.ok(movedAndMissing.issues[0]?.body?.includes(extra));
  assert.ok(!movedAndMissing.issues[0]?.body?.includes(shared));

  const mixed = fixture(t, [kept, shared]);
  await mixed.round([kept, shared], [[shared, extra]], {}, kept, [kept, extra]);
  assert.deepEqual(mixed.scopeCalls, [[extra]]);
  assert.ok(mixed.scopeRows().length > 0);
  assert.match(mixed.issues[0]?.body ?? "", /needs a scope decision for these exact paths/);
  assert.ok(mixed.issues[0]?.body?.includes(extra));
  assert.ok(!mixed.issues[0]?.body?.includes(shared));
});

test("W1-T15277 criterion 3: a changed ledgered contract closes the issue and admits a round", async t => {
  for (const rotated of [false, true]) {
    const f = fixture(t, [kept, shared]);
    await f.round([kept], [[extra]], {}, kept, [kept, extra]);
    const issue = f.issues[0]!;
    assert.equal(escalationHeadSha(issue.body), f.remoteHead());
    assert.equal(escalationContractRevision(issue.body), undefined);
    const recorded = taskContractRevision(task([kept], "ops"));
    const current = taskContractRevision(task([kept, shared], "ops"));
    if (rotated) writeLedger([], { dir: f.state, rotations: [{ at: new Date().toISOString(), rows: f.read(), gz: true }] });
    f.ops.setFiles([kept, shared]);
    await f.round([kept, shared], [[]]);
    assert.equal(f.prompts.length, 2);
    assert.equal(f.closed[0]?.url, issue.url);
    assert.ok(f.closed[0]?.comment.includes(`recorded ${recorded}, current ${current}`));
  }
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
  await f.round([kept], [[shared]], { scopeDeclaredAtCatalogMain: async () => ({ unreadable: "fixture read refused" }) },
    kept, [kept, shared]);
  assert.ok(f.scopeRows().length > 0);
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
  for (const badRow of [undefined, { ...birth, triage_subject: { recordedContractRevision: [] } }]) {
    writeLedger(badRow ? [badRow] : [], { dir: f.state });
    await stillHeld([kept, shared]);
  }
  writeLedger([birth!], { dir: f.state });
  const bodyWithoutContract = issue.body;
  issue.body += `\n**Contract:** ${taskContractRevision(task([kept], "ops"))}\n`;
  await stillHeld([kept, shared]);

  const fresh = catalogRecord([kept, shared]);
  const cachedFound: TaskLookupResult = { outcome: "found", task: fresh, catalog: "ops", commit: "cached-commit",
    lastGood: { refusal: "unreadable", snapshotAgeMs: 1 } };
  assert.equal(freshOpsTaskContractRevision(cachedFound), undefined,
    "a last-good record cannot release an open question after a refused current read");
  assert.equal(freshOpsTaskContractRevision({ outcome: "found", task: fresh, catalog: "ops", commit: "fresh-commit" }),
    taskContractRevision(fresh));

  // The rung was dispatched from a last-good record that declares the path, and the live read is refused:
  // only a fresh revision may close the question, so the issue stays open and the lane stays down.
  const lastGood = async (): Promise<OpsCatalogLastGood> => ({ outcome: "ok", identityDigest: "last-good", acceptedAt: 0, ageMs: 1,
    counts: { shards: 1, bytes: 1 }, plan: mergePlanBlobs([{ label: "tasks.yaml", text: yaml([kept, shared]) }]) });
  issue.body = bodyWithoutContract;
  assert.equal(escalationContractRevision(issue.body), undefined);
  const held = await f.round([kept, shared], [], { opsScopeAmendment: { catalogLookup: {
    api: async () => { throw new Error("fixture: the live ops read is refused"); },
    opsSnapshot: { outcome: "malformed", counts: {} as never }, readLastGood: lastGood,
  } } });
  assert.match(held.reason, /ALREADY OPEN/);
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.closed, []);
});

test("W1-T15277 criterion 4: an unanswered ops question at the head a conflict repair pushed still stands the lane down", async t => {
  const f = fixture(t, [kept]);
  await f.round([kept], [[extra]], {}, kept, [kept, extra]);
  const issue = f.issues[0]!;
  const pushed = f.remoteHead();
  assert.equal(escalationHeadSha(issue.body), pushed);
  assert.equal(escalationContractRevision(issue.body), undefined);
  // The conflict repair at an older head pushed the current one; that older head has no question of its own.
  const older = "c".repeat(40);
  const conflictRound = { task_id: taskId, round_id: "conflict-round:1", head_sha: older, ts: new Date().toISOString() };
  appendFileSync(join(f.state, "ledger.ndjson"), [
    { ...conflictRound, step: "fix.dispatch", mode: "merge-conflict" },
    { ...conflictRound, step: "fix.done", fix_outcome: "FIXED", subtype: "success", pushed_head_sha: pushed },
  ].map(row => JSON.stringify(row) + "\n").join(""));
  const held = await f.round([kept], []);
  assert.match(held.reason, /ALREADY OPEN/);
  assert.equal(f.prompts.length, 1);
  assert.deepEqual(f.closed, []);
});

test("W1-T15277 criterion 2: through the sweep, a moved round keeps its own revision and a public head takes main before another round", async t => {
  const { dir: root } = ownedFixtureDir(t, "moved-contract-sweep");
  for (const dir of ["state/inflight", "repos/fixture", "tmp"]) mkdirSync(join(root, dir), { recursive: true });
  const now = Date.now();
  const at = (msAgo: number) => new Date(now - msAgo).toISOString();
  const head = "b".repeat(40);
  const prNumber = 15277;
  const headRefName = `run-${taskId}-1795126095000`;
  const planTask: Task = { id: taskId, title, repo: "fixture", type: "implement", risk: "low", verify: "auto", status: "queued",
    attempts: 0, depends_on: [], files: [kept, shared], acceptance: [] };
  const roundRevision = taskContractRevision({ ...planTask, files: [kept] });
  const mainRevision = taskContractRevision(planTask);
  const sweepPr: OpenPrView = { prNumber, prUrl: `https://github.com/o/fixture/pull/${prNumber}`, taskId, headSha: head, headRefName,
    checksState: "red", reviewState: "pending", unmetCriteria: [], priorStrikes: 1, autoMergeArmed: false, lastActivityAt: at(0),
    ciFailures: [{ name: "ci-shard (1/8)", logTail: "not ok 1 - the red", completedAt: at(45_000) }] };
  /** One sweep-dispatched round whose rung logs `subtype`, then one sweep pass over its head. */
  async function sweptRound(subtype: string, catalog: "ops" | "public") {
    // The no-commit gateway already reran the failed job at this head, so the pass reaches the fix rung.
    const rows: Array<Record<string, unknown>> = [{ step: "sweep.disposed", task_id: taskId, pr_number: prNumber, head_sha: head,
      ts: at(90_000), disposition: "wait", acted: true, no_commit_rerun_attempted: true }];
    const effects = buildSweepEffects({ owner: "o", repo: "fixture", repoRoot: REPO_ROOT, config: { root } as Config, runId: "moved",
      ledgerPath: join(root, "state/ledger.ndjson"), plan: { tasks: [planTask], byId: new Map([[taskId, planTask]]) }, ciGateRequired: [],
      log: (step, fields) => rows.push({ step, ...fields }), issuesImpl: { create: () => assert.fail("unexpected issue") },
      dispatchFixPreflightStandDownImpl: async () => undefined, registeredWorktreeOwnerImpl: () => undefined,
      createFixRungWorktreeImpl: () => undefined, captureWorktreeSnapshotImpl: () => ({ headSha: head }),
      ghJsonImpl: () => ({ headRefName, headRefOid: head, body: "", files: [] }),
      readPackageScriptsImpl: () => ({}), readPreservedOwnerPatchImpl: () => undefined, worktreeRemoveImpl: () => {},
      fixBranchClaimKeyImpl: () => "moved-contract-branch", buildFixRungDispatchArgsImpl: ({ task }) => ({ task }),
      openTaskIdsFromPlanImpl: () => new Set([taskId]),
      resolveTaskContractAtHeadImpl: () => ({ criteria: [], taskDeclaredFiles: [kept] }),
      runFixRungImpl: (args: { deps: { log: (step: string, fields: Record<string, unknown>) => void } }) => {
        const round = { task_id: taskId, round_id: "R1", head_sha: head };
        args.deps.log("fix.dispatch", { ...round, ts: at(60_000), mode: "ci-log" });
        args.deps.log("fix.done", { ...round, ts: at(30_000), fix_outcome: "NEEDS_SCOPE", subtype,
          contract_revision: roundRevision, catalog });
        return { outcome: "stood_down" };
      },
    } as Partial<BuildSweepEffectsDeps> as BuildSweepEffectsDeps);
    await effects.dispatchFix!(sweepPr, { unmetCriteria: [], ciFailures: sweepPr.ciFailures });
    const state = { dispatched: 0, updates: 0 };
    const deps: SweepDeps = {
      ledgerPath: join(root, "state/unused-ledger.ndjson"), runId: "moved-sweep", now: () => now,
      readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
      readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows }),
      fixProgressJudge: async () => ({ verdict: "continue", reason: "the red names one failing test" }),
      readTaskContractRevision: () => mainRevision,
      updateBranch: async () => { state.updates++; return "updated" as const; },
      arm: () => {}, close: () => {}, escalate: () => assert.fail("unexpected escalation"),
      dispatchFix: () => { state.dispatched++; },
    };
    await runSweep([sweepPr], deps);
    return { state, rows, done: rows.find(row => row.step === "fix.done") };
  }

  // Control: an ordinary NEEDS_SCOPE round stands on main's revision, so the unchanged main holds its head.
  const ordinary = await sweptRound("commit_refused", "public");
  assert.equal(ordinary.done?.contract_revision, mainRevision);
  assert.deepEqual(ordinary.state, { dispatched: 0, updates: 0 });

  // An ops round reads the current record on its next rung: the moved record dispatches it.
  const ops = await sweptRound("scope_contract_moved", "ops");
  assert.equal(ops.done?.contract_revision, roundRevision, "the sweep keeps the moved round's own revision");
  assert.deepEqual(ops.state, { dispatched: 1, updates: 0 });

  // A public round reads the PR head's record, which lacks main's declaration: the head takes main instead of another round.
  const publicRound = await sweptRound("scope_contract_moved", "public");
  assert.equal(publicRound.done?.contract_revision, roundRevision);
  assert.deepEqual(publicRound.state, { dispatched: 0, updates: 1 });
  const refresh = publicRound.rows.find(row => row.step === "sweep.contract_amended.refresh");
  assert.deepEqual([refresh?.escalated_under, refresh?.contract_revision, refresh?.outcome], [roundRevision, mainRevision, "updated"]);
});
