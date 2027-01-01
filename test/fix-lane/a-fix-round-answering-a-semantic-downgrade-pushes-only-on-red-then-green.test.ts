import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runFixRung, workerAcceptanceProofSpawner } from "#src/cli/commands/fix.js";
import { buildBaseProofDirAsync, releaseBaseProofDir, type BaseProofDir } from "#src/lib/check-proof.js";
import type { Config } from "#src/lib/config.js";
import {
  DECLARATION_PATTERN_RE, decideFixReproduction, declaredTestTitles, grepPatternTitle, reproductionCriteria,
  reproductionLeg, TEST_DECLARATION_RE,
} from "#src/lib/fix-reproduction-check.js";
import { parseWhitelistedProof, resolveNameFilteredCandidates, type CriterionVerdict } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
const PR = "https://github.com/acme/remudero/pull/15206";
const TASK = "W1-T15206";
const TITLE = "the producer rejects a torn row";
const FILE = "test/parser.test.ts";
const SOURCE = "src/parser.txt";
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const REASON = "proof passes — NOTE: reviewer judged the proof non-responsive (semantic downgrade): the producer still accepts torn rows";
const CRITERION: CriterionVerdict = { claim: TITLE, proof: `grep: ${TITLE} in ${FILE}`, reason: REASON,
  met: false, proof_exec: "executed_pass" };

test("W1-T15206 criterion 1: selects runnable visible proofs and emits only a holdout index", async (t) => {
  const repo = gitRepo({ scope: t });
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, FILE), [
    'import { readFileSync } from "node:fs";',
    `test("${TITLE}", () => readFileSync("${SOURCE}"));`,
    '// test("commented title", () => {});',
    "describe(\"parser\", () => { it('a nested case', () => {}); });",
    "",
  ].join("\n"));
  const read = (file: string) => {
    const path = join(repo.dir, file);
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  };
  const result = await reproductionCriteria([
    CRITERION,
    { ...CRITERION, proof: "`UNIT TEST: test/parser.test.ts`", proof_exec: "executed_stale" },
    { ...CRITERION, proof: "grep: readRow in src/parser.ts" },
    { ...CRITERION, proof_exec: "executed_fail" },
    { ...CRITERION, proof: "unit test: private test title" },
    { ...CRITERION, proof: `grep: absent title in ${FILE}` },
    { ...CRITERION, met: true },
    // The class: a grep pattern selected because the file text contains it, not because a test carries it as a title.
    { ...CRITERION, proof: `grep: test("${TITLE}" in ${FILE}` },
    { ...CRITERION, proof: `grep: test("${TITLE} in ${FILE}` },
    { ...CRITERION, proof: `grep: readFileSync in ${FILE}` },
    { ...CRITERION, proof: `grep: commented title in ${FILE}` },
    { ...CRITERION, proof: "unit test: commented title" },
    { ...CRITERION, proof: `grep: it('a nested case' in ${FILE}` },
    { ...CRITERION, proof: `grep: torn row in ${FILE}` },
    { ...CRITERION, proof: `grep: test("absent title" in ${FILE}` },
    { ...CRITERION, proof: "unit test: test/missing.test.ts" },
  ], [CRITERION, CRITERION, CRITERION, CRITERION, { ...CRITERION, holdout: true }],
  (title) => resolveNameFilteredCandidates(repo.dir, title), read);
  assert.deepEqual(result.selected.map(({ index, test }) => [index, test.title, test.files, test.scopedFile]), [
    [1, TITLE, [FILE], FILE], [2, FILE, [FILE], undefined], [8, TITLE, [FILE], FILE], [9, TITLE, [FILE], FILE],
    [13, "a nested case", [FILE], FILE], [14, "torn row", [FILE], FILE],
  ]);
  assert.deepEqual(result.selected.find(({ index }) => index === 8)?.test.proof, `unit test: ${TITLE}`);
  assert.deepEqual(result.noRunnableProof, [3, 6, 10, 11, 12, 15, 16]);
  assert.deepEqual(result.holdouts, [5]);
  assert.doesNotMatch(JSON.stringify(result), /private test title/);
  const unreadable = await reproductionCriteria([CRITERION], [CRITERION],
    (title) => resolveNameFilteredCandidates(repo.dir, title), () => undefined);
  assert.deepEqual([unreadable.selected, unreadable.noRunnableProof], [[], [1]]);
  // Both validators directly: a non-literal title or a bare call declares nothing; a literal title is read.
  assert.equal(TEST_DECLARATION_RE.exec("test(name, () => {});"), null);
  assert.equal(TEST_DECLARATION_RE.test('const rows = readFileSync("a.txt");'), false);
  assert.equal(TEST_DECLARATION_RE.exec(`test("${TITLE}", () => {});`)?.[2], TITLE);
  assert.equal(TEST_DECLARATION_RE.test("it.only(`a templated case`, () => {});"), true);
  assert.equal(DECLARATION_PATTERN_RE.exec("readFileSync"), null);
  assert.equal(DECLARATION_PATTERN_RE.test("test(name"), false);
  assert.equal(DECLARATION_PATTERN_RE.exec(`test("${TITLE}"`)?.[2], TITLE);
  assert.equal(DECLARATION_PATTERN_RE.exec("it('a nested case")?.[2], "a nested case");
  assert.deepEqual(declaredTestTitles([
    "test(name, () => {});", `test("${TITLE}", () => {});`, `test("${TITLE}", () => {});`,
  ].join("\n")), [TITLE, TITLE]);
  assert.equal(grepPatternTitle("readFileSync"), "readFileSync");
});

test("W1-T15206 criterion 2: a reviewed pass blocks a push and a throw stays unknown", async () => {
  const proof = parseWhitelistedProof(`unit test: ${TITLE}`)!;
  const pass = await reproductionLeg(proof, REPO_ROOT, async () => "pass");
  const fail = await reproductionLeg(proof, REPO_ROOT, async () => "fail");
  const unknown = await reproductionLeg(proof, REPO_ROOT, async () => { throw new Error("runner unavailable"); });
  const leg = { index: 1, test: { proof: `unit test: ${TITLE}`, title: TITLE, files: [FILE] },
    reviewerReason: REASON, head: pass, reviewed: fail, base: fail };
  assert.equal(decideFixReproduction([leg]).state, "reproduced");
  assert.equal(decideFixReproduction([{ ...leg, reviewed: pass }]).state, "not-reproduced");
  assert.equal(decideFixReproduction([{ ...leg, head: fail }]).state, "not-reproduced");
  assert.equal(decideFixReproduction([{ ...leg, reviewed: unknown }]).state, "unavailable");
  assert.equal(decideFixReproduction([{ ...leg, base: unknown, reviewed: pass }]).state, "not-reproduced");
  assert.equal(decideFixReproduction([]).state, "not-applicable");
});

function proofDeclaration(title: string, values: readonly string[]) {
  return `test(${JSON.stringify(title)}, () => assert.ok(${JSON.stringify(values)}.includes(readFileSync("${SOURCE}", "utf8"))));`;
}

function proofFile(values: readonly string[], extraProofs: readonly string[] = []) {
  return [
    'import { readFileSync } from "node:fs";',
    'import assert from "node:assert/strict";',
    'import { test } from "node:test";',
    proofDeclaration(TITLE, values),
    ...extraProofs,
    "",
  ].join("\n");
}

function fixture(t: TestContext, options: {
  next?: readonly string[];
  movedProof?: boolean;
  dirtyFollowup?: boolean;
  guard?: boolean;
  unavailable?: "tree" | "proof";
  ci?: boolean;
  retryStrike?: boolean;
  extraProofTurns?: readonly number[];
  /** This worker turn answers NEEDS_SCOPE for a workflow edit, leaving its edits uncommitted for the scope repair. */
  scopeTurn?: number;
  scopeProof?: readonly string[];
} = {}) {
  const repo = gitRepo({ scope: t, branch: `run-${TASK}-1` });
  const file = options.movedProof ? "test/sub/parser.test.ts" : FILE;
  const criterion = options.movedProof ? { ...CRITERION, proof: `unit test: ${FILE}` } : CRITERION;
  const extraProofs = (options.extraProofTurns ?? []).map((turn, index) => ({
    turn, title: `the parser rejects invalid row variant ${index + 2}`,
  }));
  const extraDeclarations = (turn: number) => extraProofs.map((proof) =>
    proofDeclaration(proof.title, turn >= proof.turn ? ["fixed"] : ["reviewed", "fixed"]));
  const put = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const commit = (subject: string) => {
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
    return repo.git("rev-parse", "HEAD");
  };
  put(".gitignore", "node_modules\nstate/\n");
  put("test/setup/tmp-hygiene.ts", "");
  put(SOURCE, "base");
  put(file, proofFile(["reviewed", "fixed"], extraDeclarations(0)));
  put("test/duplicate.test.ts", `import { test } from "node:test"; test("${TITLE}", () => { throw new Error("wrong file"); });\n`);
  const base = commit("test: base");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  put(SOURCE, "reviewed");
  const reviewed = commit("fix: proposed parser");
  const linkDeps = (cwd: string) => symlinkSync(join(REPO_ROOT, "node_modules"), join(cwd, "node_modules"), "dir");
  linkDeps(repo.dir);
  const events: string[] = [];
  const prompts: SpawnWorkerArgs[] = [];
  const commits: string[] = [];
  const startingHeads: string[] = [];
  const pushed: string[] = [];
  const built: string[] = [];
  const rows: Array<Record<string, unknown>> = [{
    step: "review.finding", task_id: TASK, pr_url: PR, head_sha: reviewed,
    finding_id: "a".repeat(64), criterion_index: 1, category: "wiring", severity: "medium", capture_state: "verified",
    mechanism: "the production caller bypasses the parser", remedy: "use the production path",
    anchor: { path: "src/caller.ts", line: 17, kind: "dependency", status: "verified",
      evidenceDigest: "b".repeat(64), changedProducer: { path: "src/producer.ts", line: 29 } },
  }];
  const criteria = [criterion, ...extraProofs.map(({ title }) => ({ ...CRITERION, claim: title, proof: `grep: ${title} in ${file}` }))];
  const review = (state: "success" | "failure"): Run["initialReview"] => ({
    state, criteria: criteria.map((item) => ({ ...item, met: state === "success" })), summary: state,
    headSha: state === "success" ? (pushed[0] ?? reviewed) : reviewed,
    testTheater: false, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, reviewerOutcome: "success",
  });
  const workerResult = {
    sessionId: "same-session", subtype: "success", costUsd: 0, numTurns: 1,
    text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(parser): reject torn rows",
    blocks: [], stderr: "", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
    model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false, provider: "claude",
  } satisfies WorkerResult;
  const acceptance = criteria.map((item) => ({ ...item, ...(options.guard ? { kind: "guard" } : {}) }));
  const run: Run = {
    taskId: TASK, task: { id: TASK, title: TITLE, files: [SOURCE, file], acceptance },
    runId: "repro-fixture", prUrl: PR, branch: `run-${TASK}-1`, worktreePath: repo.dir,
    initialSessionId: "initial-session", mount: MOUNT, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 4, strikeCap: 2, initialReview: review("failure"),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    ...(options.ci ? { ciFailures: [{ name: "unit", logTail: "failing job" }] } : {}),
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    buildReproductionTree: async (criteria, cwd, deps) => {
      built.push(deps?.revision ?? "");
      if (options.unavailable === "tree" && deps?.revision === reviewed) throw new Error("checkout unavailable");
      const tree = await buildBaseProofDirAsync(criteria, cwd, deps);
      if (tree.baseIsCheckout) linkDeps(tree.baseCheckoutDir!);
      return tree;
    },
    workerProofIo: {
      readTree: async () => ({ head: repo.git("rev-parse", "HEAD"), dirty: !!repo.git("status", "--porcelain") }),
      spawn: async (command, args, cwd, timeout) => {
        const revision = readFileSync(join(cwd, SOURCE), "utf8");
        events.push(`proof ${revision}`);
        if (!options.movedProof) assert.deepEqual(args.filter((arg) => arg.endsWith(".test.ts")), [file]);
        if (options.unavailable === "proof" && revision === "reviewed") throw new Error("runner unavailable");
        return workerAcceptanceProofSpawner(command, args, cwd, timeout);
      },
    },
    deps: {
      spawn: async (args) => {
        startingHeads.push(repo.git("rev-parse", "HEAD"));
        prompts.push(args);
        if (prompts.length === options.scopeTurn) {
          put(SOURCE, "fixed");
          if (options.scopeProof) put(file, proofFile(options.scopeProof));
          put(".github/workflows/ci.yml", "on: push\n");
          put("round.txt", String(prompts.length));
          events.push(`worker ${prompts.length}`);
          return { ...workerResult, text: "REPORT\nFIX_OUTCOME: NEEDS_SCOPE .github/workflows/ci.yml" };
        }
        if (prompts.length === 1) {
          put(SOURCE, "fixed");
          if (options.movedProof) put(file, proofFile(["fixed"]));
        } else {
          put(file, proofFile(options.retryStrike && prompts.length === 3 ? ["fixed"] : options.next ?? ["reviewed", "fixed"],
            extraDeclarations(prompts.length)));
        }
        put("round.txt", String(prompts.length));
        const head = commit(`fix: repair turn ${prompts.length}`);
        if (options.dirtyFollowup && prompts.length === 2) put("scratch.txt", "left by the worker");
        commits.push(head);
        events.push(`worker ${prompts.length}`);
        return workerResult;
      },
      ...(options.scopeTurn === undefined ? {} : {
        // The harness's candidate commit for the scope repair: every saved edit, on the candidate branch.
        harnessCommitForShellLessWorker: (input: Parameters<NonNullable<Run["deps"]["harnessCommitForShellLessWorker"]>>[0]) => {
          if (input.branch === undefined || input.priorHeadSha === undefined) return input.commitCount;
          repo.git("add", "-A");
          const sha = repo.git("commit-tree", repo.git("write-tree"), "-p", input.priorHeadSha, "-m", "fix(parser): in-scope repair");
          repo.git("update-ref", `refs/heads/${input.branch}`, sha);
          input.onCommit?.(sha);
          return 1;
        },
      }),
      push: (_cwd, _branch, sha) => { pushed.push(sha!); events.push("push"); },
      fixProgressJudge: async (input) => {
        if (input.rounds.length === 0) return { verdict: "continue", reason: "try the review" };
        events.push("judge");
        if (options.retryStrike) return { verdict: "continue", reason: "retry on the retained commit" };
        return { verdict: "escalate", loop: "no reproduction", reason: "the tests still pass on the reviewed head" };
      },
      waitForCiGreen: async () => "green",
      runReview: async () => review("success"),
      fetchPrBody: async () => "REPORT",
      fetchPrDiffFiles: async () => [SOURCE, file],
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      readHeadShaForProvenance: () => pushed[0],
      ...(options.retryStrike ? { readRemoteBranchHead: async () => pushed[0] ?? reviewed } : {}),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => rows.push({ step, task_id: TASK, pr_number: 15206, ...fields }),
      say: () => {}, account: (result) => result,
    },
  };
  return { run, repo, base, reviewed, events, prompts, commits, startingHeads, pushed, built, rows,
    checks: () => rows.filter((row) => row.step === "fix.reproduction_check"),
    execute: () => runFixRung(run, fixCommandHost()) };
}

test("W1-T15206 criterion 1: the fix runner resolves a moved path before measuring the named proof", async (t) => {
  const f = fixture(t, { movedProof: true });
  await f.execute();
  assert.deepEqual(f.checks().map(({ state, criteria }) => ({ state, criteria })), [{
    state: "reproduced",
    criteria: [{ index: 1, test: "test/sub/parser.test.ts", head: "pass", reviewed: "fail", base: "fail" }],
  }]);
  assert.deepEqual(f.pushed, [f.commits[0]]);
  assert.equal(f.prompts.length, 1);
});

test("W1-T15206 criterion 3: the push follows a reviewed-red and round-green measurement", async (t) => {
  const f = fixture(t, { next: ["fixed"] });
  const result = await f.execute();
  assert.equal(result.outcome, "fixed", result.reason);
  assert.deepEqual(f.events, ["worker 1", "proof fixed", "proof reviewed", "proof base",
    "worker 2", "proof fixed", "proof reviewed", "proof base", "push"],
  JSON.stringify({ checks: f.checks(), built: f.built, status: f.repo.git("status", "--porcelain") }));
  assert.deepEqual(f.pushed, [f.commits[1]]);
  assert.match(f.prompts[0]!.prompt, /proof-named test against the reviewed head/);
  const extra = f.prompts[1]!;
  assert.equal(extra.resumeSessionId, "same-session");
  assert.equal(extra.cwd, f.repo.dir);
  assert.match(extra.prompt, /REPRODUCTION REQUIRED/);
  assert.ok(extra.prompt.includes(TITLE) && extra.prompt.includes(FILE) && extra.prompt.includes(REASON));
  assert.match(extra.prompt, /round head: pass, reviewed head: pass, merge base: fail/);
  assert.match(extra.prompt, /src\/producer\.ts:29/);

});

test("W1-T15206 criterion 4: stalled reproduction records the unpushed commit and goes to the judge", async (t) => {
  const f = fixture(t);
  const result = await f.execute();
  assert.equal(result.outcome, "escalated", result.reason);
  assert.deepEqual(f.pushed, []);
  assert.equal(f.events.at(-1), "judge");
  const done = f.rows.filter((row) => row.step === "fix.done");
  assert.equal(done.length, 1);
  assert.equal(done[0]!.fix_outcome, "NEEDS_REPRODUCTION");
  assert.equal(done[0]!.worker_fix_outcome, "FIXED");
  assert.equal(done[0]!.unpushed_head_sha, f.commits[1]);
  assert.equal(done[0]!.pushed_head_sha, undefined);
  assert.ok(f.checks().every((row) => row.round_id === done[0]!.round_id));
  assert.deepEqual(f.checks().map(({ head_sha, reviewed_head_sha, base_sha, turn, state, criteria }) =>
    ({ head_sha, reviewed_head_sha, base_sha, turn, state, criteria })), f.commits.map((head, turn) => ({
    head_sha: head, reviewed_head_sha: f.reviewed, base_sha: f.base, turn, state: "not-reproduced",
    criteria: [{ index: 1, test: TITLE, head: "pass", reviewed: "pass", base: "fail" }],
  })));

  const resumed = fixture(t, { retryStrike: true });
  const retried = await resumed.execute();
  assert.equal(retried.outcome, "fixed", retried.reason);
  assert.equal(resumed.startingHeads[2], resumed.commits[1]);
  assert.match(resumed.prompts[2]!.prompt, /REPRODUCTION REQUIRED/);
  assert.deepEqual(resumed.pushed, [resumed.commits[2]]);

  const aborted = fixture(t);
  const spawn = aborted.run.deps.spawn;
  aborted.run.deps.spawn = async (args) => {
    if (aborted.commits.length > 0) throw new Error("the continuation runner stopped");
    return spawn(args);
  };
  await aborted.execute();
  assert.deepEqual(aborted.pushed, []);
  assert.equal(aborted.checks().length, 1);
  assert.equal(aborted.rows.find((row) => row.step === "fix.done")?.unpushed_head_sha, aborted.commits[0]);
  assert.equal(aborted.events.at(-1), "judge");
});

test("W1-T20540 criterion 1: equal reproduction criterion sets stop within the round cap without pushing an unreproduced commit", async (t) => {
  for (const lastProofTurn of [4, 3]) {
    const f = fixture(t, { extraProofTurns: [2, lastProofTurn] });
    const result = await f.execute();
    assert.equal(result.outcome, "escalated", result.reason);
    assert.equal(f.prompts.length, 3);
    assert.deepEqual(f.pushed, []);
    assert.deepEqual(f.checks().map(({ head_sha, state, turn, criteria }) => ({
      head: head_sha, state, turn, reproduced: (criteria as { index: number; reviewed: string }[])
        .filter((criterion) => criterion.reviewed === "fail").map((criterion) => criterion.index),
    })), [[], [2], lastProofTurn === 3 ? [2, 3] : [2]].map((reproduced, turn) => ({
      head: f.commits[turn], state: "not-reproduced", turn, reproduced,
    })));
    const held = f.rows.find((row) => row.step === "fix.done" && row.fix_outcome === "NEEDS_REPRODUCTION");
    assert.equal(held?.unpushed_head_sha, f.commits[2]);
    assert.match(String(held?.reason), /reproduction follow-up cap/);
  }
});

test("W1-T15206 criterion 5: a widened test fails the base leg and a guard omits it", async (t) => {
  const widened = fixture(t, { next: ["fixed", "base"] });
  await widened.execute();
  assert.deepEqual(widened.pushed, []);
  assert.equal(widened.checks()[1]?.state, "not-reproduced");
  assert.deepEqual(widened.checks()[1]?.criteria, [{ index: 1, test: TITLE, head: "pass", reviewed: "fail", base: "pass" }]);
  const guard = fixture(t, { next: ["fixed", "base"], guard: true });
  await guard.execute();
  assert.deepEqual(guard.pushed, [guard.commits[1]]);
  assert.deepEqual(guard.built, [guard.reviewed, guard.reviewed]);
  assert.equal(guard.events.includes("proof base"), false);
  assert.deepEqual(guard.checks()[1]?.criteria, [{ index: 1, test: TITLE, head: "pass", reviewed: "fail", base: "not-applicable" }]);
});

test("W1-T15206 criterion 6: explicit checkout overlays additions and modifications and the default overlays only additions", async (t) => {
  const f = fixture(t);
  const added = "test/added.test.ts";
  writeFileSync(join(f.repo.dir, FILE), proofFile(["fixed"]));
  writeFileSync(join(f.repo.dir, added), "added in the round");
  f.repo.git("add", FILE, added);
  f.repo.git("commit", "-qm", "test: edit the proof");
  const trees: BaseProofDir[] = [];
  try {
    const explicit = await buildBaseProofDirAsync([], f.repo.dir, { revision: f.reviewed, overlay: [FILE, added] });
    trees.push(explicit);
    const normal = await buildBaseProofDirAsync([{ proof: `unit test: ${FILE}` }], f.repo.dir);
    trees.push(normal);
    assert.ok(explicit.baseIsCheckout && normal.baseIsCheckout);
    for (const [tree, source, proof] of [[explicit, "reviewed", ["fixed"]], [normal, "base", ["reviewed", "fixed"]]] as const) {
      assert.equal(readFileSync(join(tree.baseCheckoutDir!, SOURCE), "utf8"), source);
      assert.equal(readFileSync(join(tree.baseCheckoutDir!, FILE), "utf8"), proofFile(proof));
      assert.equal(readFileSync(join(tree.baseCheckoutDir!, added), "utf8"), "added in the round");
    }
    const rejected = await buildBaseProofDirAsync([], f.repo.dir, { revision: f.reviewed, overlay: [FILE],
      copyFile: () => { throw new Error("disk error"); } });
    assert.equal(rejected.baseIsCheckout, false);
    assert.match(rejected.baseWorktreeFailure ?? "", /disk error/);
    const missing = await buildBaseProofDirAsync([], f.repo.dir, { revision: "f".repeat(40), overlay: [] });
    assert.equal(missing.baseIsCheckout, false);
    assert.ok(missing.baseWorktreeFailure);
  } finally {
    for (const tree of trees) releaseBaseProofDir(f.repo.dir, tree);
  }
  assert.ok(trees.every((tree) => !existsSync(tree.baseCheckoutDir!)));
});

test("W1-T15206 criterion 7: unavailable legs stay unknown and non-reviewer modes skip reproduction", async (t) => {
  for (const unavailable of ["tree", "proof"] as const) {
    const f = fixture(t, { unavailable });
    await f.execute();
    assert.deepEqual(f.pushed, [f.commits[0]]);
    assert.equal(f.prompts.length, 1);
    assert.deepEqual(f.checks().map(({ state, criteria }) => ({ state, criteria })), [{
      state: "unavailable", criteria: [{ index: 1, test: TITLE, head: "pass", reviewed: "unknown", base: "fail" }],
    }]);
  }
  const noBase = fixture(t, { unavailable: "proof" });
  noBase.repo.git("update-ref", "-d", "refs/remotes/origin/main");
  await noBase.execute();
  assert.deepEqual(noBase.pushed, [noBase.commits[0]]);
  assert.equal(noBase.checks()[0]?.state, "unavailable");
  assert.deepEqual(noBase.checks()[0]?.criteria, [{ index: 1, test: TITLE, head: "pass", reviewed: "unknown", base: "unknown" }]);

  const dirty = fixture(t);
  dirty.run.workerProofIo!.readTree = async () => ({ head: dirty.commits[0]!, dirty: true });
  await dirty.execute();
  assert.deepEqual(dirty.pushed, [dirty.commits[0]]);
  assert.deepEqual(dirty.built, []);
  assert.equal(dirty.checks()[0]?.state, "unavailable");
  assert.deepEqual(dirty.checks()[0]?.criteria, [{ index: 1, test: TITLE, head: "unknown", reviewed: "unknown", base: "unknown" }]);

  for (const mode of ["ci-log", "merge-conflict", "body-coverage", "gate-fix", "proof-discrimination"] as const) {
    const f = fixture(t, { ci: mode === "ci-log" });
    if (mode === "merge-conflict") {
      f.run.mergeConflict = { files: [{ path: SOURCE, oursDeleted: 0, theirsDeleted: 0 }], oursLog: "ours", theirsLog: "theirs" };
    } else if (mode === "body-coverage") {
      f.run.initialReview.criteria = [{ ...CRITERION, reason: "matched 0/2 proof keywords" }];
      f.run.deps.fetchPrBody = async () => `Acceptance:\n- ${TITLE} | ${CRITERION.proof}`;
    } else if (mode === "gate-fix") {
      f.run.initialReview.criteria = [];
      f.run.actionableGateFailures = [{ reason: "test theater: added tests assert nothing" }];
    } else if (mode === "proof-discrimination") {
      f.run.initialReview.criteria = [{ ...CRITERION, met: true, proof_exec: "executed_stale" }];
      f.run.initialReview.capped = true;
      f.run.proofDiscrimination = { proofs: [{ claim: TITLE, proof: CRITERION.proof, proofExec: "executed_stale" }] };
    }
    await f.execute();
    assert.ok(f.prompts[0]?.prompt.includes(`MODE: ${mode}.`), mode);
    assert.deepEqual(f.checks(), [], mode);
    assert.deepEqual(f.built, [], mode);
    assert.deepEqual(f.pushed, [f.commits[0]], mode);
  }
});

test("W1-T15206 criterion 7: a changed follow-up head with a dirty worktree is measured as unavailable", async (t) => {
  const f = fixture(t, { next: ["fixed"], dirtyFollowup: true });
  await f.execute();
  assert.equal(f.commits.length, 2);
  assert.deepEqual(f.checks().map(({ state, head_sha, turn, criteria }) => ({ state, head_sha, turn, criteria })), [
    { state: "not-reproduced", head_sha: f.commits[0], turn: 0,
      criteria: [{ index: 1, test: TITLE, head: "pass", reviewed: "pass", base: "fail" }] },
    { state: "unavailable", head_sha: f.commits[1], turn: 1,
      criteria: [{ index: 1, test: TITLE, head: "unknown", reviewed: "unknown", base: "unknown" }] },
  ]);
  assert.deepEqual(f.pushed, [f.commits[1]]);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.repo.git("status", "--porcelain"), "?? scratch.txt");
});

test("W1-T15206 criterion 8: renderFixPrompt carries the verified producer and out-of-scope remedy", async (t) => {
  const f = fixture(t, { unavailable: "tree" });
  f.run.workerProofIo = undefined;
  await f.execute();
  const prompt = f.prompts[0]!.prompt;
  assert.match(prompt, /src\/caller\.ts:17/);
  assert.match(prompt, /the production caller bypasses the parser/);
  assert.match(prompt, /Changed producer: src\/producer\.ts:29/);
  assert.match(prompt, /production producer outside the declared scope, report NEEDS_SCOPE with that producer's path/);
  assert.deepEqual(f.checks()[0]?.criteria, [{ index: 1, test: TITLE, head: "pass", reviewed: "unknown", base: "fail" }]);
});
