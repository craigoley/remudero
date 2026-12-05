import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { runFixRung } from "#src/cli/commands/fix.js";
import { buildBaseProofDirAsync } from "#src/lib/check-proof.js";
import type { Config } from "#src/lib/config.js";
import { saveScopeAmendmentWork, type ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixCommandHost } from "#test/helpers/run-task-test.js";

const taskId = "W1-T10598";
const branch = `run-${taskId}-1`;
const importer = "src/importer.ts";
const importerContent = 'export { ruleSuites } from "#fixture/rule-suites";\n';
const independentTest = "test/independent.test.ts";
const scopeProof = "test/scope-proof.test.ts";
const missingSource = "src/lib/rule-suites.ts";
const trackedCompanion = "src/lib/rule-options.ts";
const companionBefore = "export const mode = 0;\n";
const companionMain = "export const mode = 2;\n";
const companionResolved = "export const mode = 3;\n";
const manifest = "package.json";
const manifestBefore = JSON.stringify({ type: "module" });
const manifestAfter = JSON.stringify({
  type: "module",
  imports: { "#fixture/importer": `./${importer}`, "#fixture/rule-suites": "./src/lib/rule-suites.ts" },
});
const companionAfter = "export const mode = 1;\n";
const sourceContent = "export const ruleSuites = [\"source-fixture\"];\n";
const generatedDir = "docs";
const baseline = posix.join(generatedDir, "docs-index.json");
const instrument = "scripts/comment-load-baseline.json";
const unrelated = posix.join(generatedDir, "unregistered.json");
const mount = { model: "sonnet", effort: "medium" as const, maxTurns: 20, contextBudget: 120000 };

async function runRound(t: TestContext, requested: string[], edits: string[], declared = "README.md",
  { mergedScope = false, unreachableRed = false, mainHasManifest = false, scopeConflict = false, replayConflict = false, mainUpdatesInstrument = false, workerStagesInstrument = false, mainHasSource = false, semanticDowngrade = undefined as "responsive" | "unresponsive" | undefined, reviewFromLedger = false } = {}) {
  const repo = gitRepo({ scope: t, kind: "fix-generated-scope" });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  mkdirSync(join(repo.dir, generatedDir));
  mkdirSync(join(repo.dir, "scripts"));
  writeFileSync(join(repo.dir, baseline), "{}\n");
  writeFileSync(join(repo.dir, instrument), "{}\n");
  writeFileSync(join(repo.dir, manifest), requested.includes(manifest) ? manifestBefore : manifestAfter);
  if (unreachableRed) {
    mkdirSync(join(repo.dir, "test"));
    writeFileSync(join(repo.dir, independentTest), 'import { test } from "node:test";\ntest("independent", () => {});\n');
  }
  if (semanticDowngrade) {
    mkdirSync(join(repo.dir, "test/setup"), { recursive: true });
    writeFileSync(join(repo.dir, ".gitignore"), "node_modules\n");
    writeFileSync(join(repo.dir, "test/setup/tmp-hygiene.ts"), "");
    const body = semanticDowngrade === "responsive"
      ? 'const { ruleSuites } = await import("#fixture/importer"); assert.deepEqual(ruleSuites, ["source-fixture"]);'
      : "";
    writeFileSync(join(repo.dir, scopeProof), [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      `test("scope proof", async () => { ${body} });`,
    ].join("\n"));
  }
  if (requested.includes(trackedCompanion)) {
    mkdirSync(join(repo.dir, dirname(trackedCompanion)), { recursive: true });
    writeFileSync(join(repo.dir, trackedCompanion), companionBefore);
  }
  if (scopeConflict) {
    mkdirSync(join(repo.dir, dirname(importer)), { recursive: true });
    writeFileSync(join(repo.dir, importer), "export const old = true;\n");
  }
  repo.git("add", "-A");
  repo.git("commit", "-qm", "seed baseline");
  const mainSha = repo.git("rev-parse", "HEAD");
  repo.git("update-ref", "refs/remotes/origin/main", mainSha);
  if (mergedScope) repo.git("switch", "-qc", branch);
  mkdirSync(join(repo.dir, dirname(declared)), { recursive: true });
  writeFileSync(join(repo.dir, declared), declared === importer
    ? importerContent : "PR change\n");
  repo.git("add", "--", declared);
  repo.git("commit", "-qm", "seed PR change");
  const headSha = repo.git("rev-parse", "HEAD");
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushes: string[] = [];
  const requeued: string[] = [];
  if (unreachableRed) rows.push({
    step: "sweep.base_reproduction", task_id: taskId, pr_number: 7, head_sha: headSha,
    main_sha: mainSha, verdict: "clear", files: [{ file: independentTest, outcome: "passes", duration_ms: 1, cached: false }],
  });
  const configRoot = ownedFixtureDir(t, "scope-state").dir;
  if (mergedScope) {
    const origin = gitRepo({ scope: t, bare: true });
    repo.addRemote("origin", origin.dir);
    repo.git("push", "-q", "origin", branch);
    repo.git("switch", "-q", "main");
    const shard = `plan/tasks.d/${taskId}-fixture.yaml`;
    mkdirSync(join(repo.dir, dirname(shard)), { recursive: true });
    writeFileSync(join(repo.dir, "plan/tasks.yaml"), "[]\n");
    writeFileSync(join(repo.dir, shard), `- id: ${taskId}\n  title: repair missing source\n  repo: remudero\n  type: implement\n  verify: auto\n  files: [${[declared, ...requested].join(", ")}]\n  acceptance:\n    - claim: repair missing source\n      proof: 'unit test: repair missing source'\n`);
    repo.git("add", "plan");
    if (mainHasManifest) {
      writeFileSync(join(repo.dir, manifest), manifestAfter);
      repo.git("add", "--", manifest);
    }
    if (scopeConflict) {
      writeFileSync(join(repo.dir, importer), "export const fromMain = true;\n");
      repo.git("add", "--", importer);
    }
    if (replayConflict) {
      writeFileSync(join(repo.dir, trackedCompanion), companionMain);
      repo.git("add", "--", trackedCompanion);
    }
    if (mainUpdatesInstrument) {
      writeFileSync(join(repo.dir, instrument), '{"fromMain":true}\n');
      repo.git("add", "--", instrument);
    }
    if (mainHasSource) {
      mkdirSync(join(repo.dir, dirname(missingSource)), { recursive: true });
      writeFileSync(join(repo.dir, missingSource), sourceContent);
      repo.git("add", "--", missingSource);
    }
    repo.git("commit", "-qm", "merge scope amendment for missing source");
    repo.git("push", "-q", "origin", "main");
    repo.git("switch", "-q", branch);

    mkdirSync(join(repo.dir, dirname(missingSource)), { recursive: true });
    writeFileSync(join(repo.dir, missingSource), sourceContent);
    if (requested.includes(trackedCompanion)) writeFileSync(join(repo.dir, trackedCompanion), companionAfter);
    if (requested.includes(manifest)) writeFileSync(join(repo.dir, manifest), manifestAfter);
    await saveScopeAmendmentWork({
      root: configRoot, worktreePath: repo.dir, taskId, prNumber: 7, amendmentNumber: 8, paths: requested,
    });
    unlinkSync(join(repo.dir, missingSource));
    if (requested.includes(trackedCompanion)) writeFileSync(join(repo.dir, trackedCompanion), companionBefore);
    if (requested.includes(manifest)) writeFileSync(join(repo.dir, manifest), manifestBefore);
    rows.push({ step: "fix.scope_amendment", task_id: taskId, pr_number: 7, head_sha: headSha,
      outcome: "created", paths: requested });
  }
  const scopeAmendmentWritePorts: ProofAmendmentWritePorts = {
    repoDir: repo.dir, findShard: () => undefined, probeExisting: () => undefined,
    lookupIdentity: () => mergedScope
      ? { amendmentNumber: 8, amendmentUrl: "https://github.com/acme/remudero/pull/8", merged: true }
      : undefined,
    worktreePathFor: () => assert.fail("unexpected amendment worktree"),
    worktreeAdd: () => assert.fail("unexpected amendment worktree"),
    worktreeRemove: () => assert.fail("unexpected amendment worktree"),
    writeFile: () => assert.fail("unexpected amendment write"),
    gitAdd: () => assert.fail("unexpected amendment write"),
    gitCommit: () => assert.fail("unexpected amendment write"),
    gitPush: () => assert.fail("unexpected amendment push"),
    createPr: () => assert.fail("unexpected amendment PR"),
    recordIdentity: () => assert.fail("unexpected amendment identity"),
    updateBranch: () => scopeConflict ? { ok: false, error: "HTTP 422" } : assert.fail("unexpected branch update"),
  };
  const linkProofDeps = (cwd: string) => symlinkSync(join(REPO_ROOT, "node_modules"), join(cwd, "node_modules"), "dir");
  if (semanticDowngrade) linkProofDeps(repo.dir);
  const review: ReviewVerdict & { headSha: string; reviewerOutcome: string } = {
    state: "failure", criteria: [{
      claim: "baseline matches source", proof: semanticDowngrade ? `unit test: ${scopeProof}` : "unit test: baseline",
      met: false, reason: semanticDowngrade
        ? "proof passes — NOTE: reviewer judged the proof non-responsive (semantic downgrade): missing source"
        : "red",
      proof_exec: semanticDowngrade ? "executed_pass" : "not_executable",
    }],
    summary: "red", testTheater: false, floorDegraded: false, capped: false, keywordOnly: false,
    planOnly: false, headSha, reviewerOutcome: "failure",
  };
  if (reviewFromLedger) rows.push({
    step: "review.posted", pr_url: "https://github.com/acme/remudero/pull/7", task_id: taskId,
    head_sha: headSha, state: "failure", decision_verdict: { criteria: review.criteria },
  });
  const result = await runFixRung({
    taskId, runId: "scope-fixture", task: { id: taskId, title: "repair baseline", files: [declared] },
    prUrl: "https://github.com/acme/remudero/pull/7", branch,
    worktreePath: repo.dir, initialSessionId: "initial", mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: configRoot, workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 1, strikeCap: 1,
    initialReview: reviewFromLedger ? { ...review, state: "pending", criteria: [] } : review,
    ...(reviewFromLedger ? { ciFailures: [{ name: "ci", logTail: "ci failed" }] } : {}),
    ...(unreachableRed ? { ciFailures: [{ name: "test-slow-shard", jobId: "77", logTail: `not ok 1 - ${independentTest}` }] } : {}),
    ...(semanticDowngrade ? {
      escalationJudge: async () => ({ decision: "deliver" as const, reason: "fixture" }),
      buildReproductionTree: async (...args: Parameters<typeof buildBaseProofDirAsync>) => {
        const tree = await buildBaseProofDirAsync(...args);
        if (tree.baseCheckoutDir) linkProofDeps(tree.baseCheckoutDir);
        return tree;
      },
    } : {}),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    deps: {
      spawn: async ({ prompt }) => {
        const checkingReproduction = prompt.includes("REPRODUCTION REQUIRED");
        if (mergedScope) assert.equal(readFileSync(join(repo.dir, missingSource), "utf8"), sourceContent);
        if (scopeConflict && !checkingReproduction) {
          assert.equal(repo.git("rev-parse", "MERGE_HEAD"), repo.git("rev-parse", "origin/main"));
          writeFileSync(join(repo.dir, importer), importerContent + "export const fromMain = true;\n");
        }
        if (replayConflict) {
          assert.equal(readFileSync(join(repo.dir, trackedCompanion), "utf8"), companionMain);
          writeFileSync(join(repo.dir, trackedCompanion), companionResolved);
        }
        if (workerStagesInstrument) {
          writeFileSync(join(repo.dir, instrument), '{"changedByWorker":true}\n');
          repo.git("add", "--", instrument);
        }
        for (const path of edits) {
          mkdirSync(join(repo.dir, dirname(path)), { recursive: true });
          writeFileSync(join(repo.dir, path), path === missingSource ? sourceContent : '{"repaired":true}\n');
        }
        return {
          sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${requested.join(",")}`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
          childEnvKeys: [], model: "sonnet", effort: "medium",
          tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        };
      },
      fetchPrDiffFiles: async () => [declared],
      readMainTip: () => mainSha,
      // These regressions exercise post-amendment recovery, not the catalog-main
      // scope judgment. Keep that new lookup unreadable in this isolated fixture.
      scopeDeclaredAtCatalogMain: async () => ({ unreadable: "fixture catalog is not the task catalog" }),
      requeueCheck: (failure) => { requeued.push(String(failure.jobId)); return true; },
      fetchPrBody: async () => "",
      scopeAmendmentWritePorts,
      waitForCiGreen: async () => "green",
      runReview: async () => ({ ...review, state: "success", criteria: [], headSha: repo.git("rev-parse", "HEAD"),
        reviewerOutcome: "success" }),
      readHeadShaForProvenance: () => repo.git("rev-parse", "HEAD"),
      push: (_dir, ref, sha) => {
        assert.ok(sha);
        if (mergedScope) repo.git("push", "-q", "origin", `${sha}:refs/heads/${ref}`);
        pushes.push(sha);
      },
      issues: {
        create: () => {
          assert.equal(semanticDowngrade, "unresponsive", "unexpected operator issue");
          return "https://github.com/acme/remudero/issues/1";
        },
        listOpen: () => [], comment: () => {},
      },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: result => result,
    },
  }, fixCommandHost());
  return { result, repo, headSha, rows, pushes, requeued };
}

test("W1-T10598 criterion 1: a saved registered baseline repair proceeds through the fix lane without a scope amendment", async t => {
  const { repo, headSha, rows, pushes } = await runRound(t, [baseline], [baseline]);
  const repairedHead = repo.git("rev-parse", "HEAD");
  assert.notEqual(repairedHead, headSha);
  assert.equal(repo.git("diff", "--name-only", headSha, repairedHead), baseline);
  assert.equal(repo.git("show", `HEAD:${baseline}`), '{"repaired":true}');
  assert.deepEqual(pushes, [repairedHead]);
  assert.equal(rows.some(row => row.step === "fix.scope_needed" || row.step === "fix.commit_refused"), false);
  assert.equal(rows.find(row => row.step === "fix.scope_amendment")?.outcome, "regenerable-admitted");
  assert.equal(rows.find(row => row.step === "fix.done")?.fix_outcome, "FIXED");
});

test("a mixed scope request still requires scope even when its registered baseline is saved", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [baseline, unrelated], [baseline, unrelated]);
  assert.equal(result.reason, "non-test paths need scope");
  assert.ok(rows.some(row => row.step === "fix.scope_needed"));
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a requested registered baseline without a saved change still requires scope", async t => {
  const { result, repo, headSha, pushes } = await runRound(t, [baseline], []);
  assert.equal(result.reason, "non-test paths need scope");
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a plan-only fix round keeps the scope boundary for registered documentation", async t => {
  const { result, repo, headSha, pushes } = await runRound(t, [baseline], [baseline], "MASTER-PLAN.md");
  assert.equal(result.reason, "non-test paths need scope");
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a saved generated repair cannot carry a protected instrument edit past scope review", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [baseline], [baseline, instrument]);
  assert.equal(result.reason, "non-test paths need scope");
  assert.equal(rows.some(row => row.outcome === "regenerable-admitted"), false);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("a registered instrument baseline still requires operator scope approval", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [instrument], [instrument]);
  assert.equal(result.reason, "instrument scope escalation undelivered");
  assert.equal(rows.some(row => row.outcome === "regenerable-admitted"), false);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});

test("W1-T10598 criterion 1: a missing source path lands after the scope amendment merges", async t => {
  const refused = await runRound(t, [missingSource], [missingSource], importer);
  assert.equal(refused.result.reason, "non-test paths need scope");
  assert.deepEqual(refused.pushes, []);
  assert.equal(refused.repo.git("ls-tree", refused.headSha, "--", missingSource), "");

  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer, { mergedScope: true });
  assert.equal(result.outcome, "fixed", JSON.stringify({result, rows: rows.filter(row => row.step === "fix.scope_amendment" || row.step === "fix.stood_down")}));
  assert.equal(repo.git("ls-tree", headSha, "--", missingSource), "");
  assert.equal(repo.git("ls-tree", "origin/main", "--", missingSource), "");
  assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
  const { ruleSuites } = await import(pathToFileURL(join(repo.dir, importer)).href);
  assert.deepEqual(ruleSuites, ["source-fixture"]);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);
  assert.equal(rows.find(row => row.outcome === "amendment_merged")?.recovery_status, "restored");
  assert.ok(rows.some(row => row.outcome === "merged-scope-admitted"));
  assert.equal(rows.some(row => row.step === "fix.commit_refused"), false);
});

test("W1-T10598 criterion 1: a missing source and its tracked companion land under the same merged amendment", async t => {
  const paths = [missingSource, trackedCompanion];
  const { result, repo, headSha, rows, pushes } = await runRound(t, paths, [], importer, { mergedScope: true });
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("ls-tree", headSha, "--", missingSource), "");
  assert.equal(repo.git("show", `${headSha}:${trackedCompanion}`), companionBefore.trim());
  assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
  assert.equal(repo.git("show", `HEAD:${trackedCompanion}`), companionAfter.trim());
  assert.deepEqual(rows.find(row => row.outcome === "amendment_merged")?.restored_paths, [...paths].sort());
  assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, paths);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);
});

test("W1-T10598 criterion 1: a missing source and its import-map edit land under the same merged amendment", async t => {
  const paths = [missingSource, manifest];
  const { result, repo, headSha, rows, pushes } = await runRound(t, paths, [], importer, { mergedScope: true });
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("ls-tree", headSha, "--", missingSource), "");
  assert.equal(repo.git("show", `${headSha}:${manifest}`), manifestBefore);
  assert.equal(repo.git("show", `HEAD:${manifest}`), manifestAfter);
  assert.deepEqual((await import(pathToFileURL(join(repo.dir, importer)).href)).ruleSuites, ["source-fixture"]);
  assert.deepEqual(rows.find(row => row.outcome === "amendment_merged")?.restored_paths, [...paths].sort());
  assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, paths);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);
});

test("W1-T10598 criterion 1: a companion already supplied by the scope merge does not hold the restored source", async t => {
  const paths = [missingSource, manifest];
  const { result, repo, headSha, rows, pushes } = await runRound(t, paths, [], importer, { mergedScope: true, mainHasManifest: true });
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("show", `${headSha}:${manifest}`), manifestBefore);
  assert.equal(repo.git("show", `HEAD^:${manifest}`), manifestAfter);
  assert.equal(repo.git("diff", "--name-only", "HEAD^", "HEAD"), missingSource);
  assert.deepEqual((await import(pathToFileURL(join(repo.dir, importer)).href)).ruleSuites, ["source-fixture"]);
  assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, paths);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);
});

test("W1-T10598 criterion 1: a resolved scope merge commits the restored source after NEEDS_SCOPE", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer,
    { mergedScope: true, scopeConflict: true });
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("rev-parse", "HEAD^1"), headSha);
  assert.equal(repo.git("rev-parse", "HEAD^2"), repo.git("rev-parse", "origin/main"));
  assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
  assert.match(repo.git("show", `HEAD:${importer}`), /fromMain/);
  assert.equal(rows.find(row => row.outcome === "conflict_repair_resumed")?.recovery_status, "restored");
  assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, [missingSource]);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);
});

test("W1-T10598 criterion 1: partial replay retains the clean companion while the worker repairs a different path", async t => {
  const paths = [missingSource, manifest, trackedCompanion];
  const { result, repo, rows, pushes } = await runRound(t, paths, [], importer,
    { mergedScope: true, mainHasManifest: true, replayConflict: true });
  assert.equal(result.outcome, "fixed", result.reason);
  const recovery = rows.find(row => row.outcome === "amendment_merged");
  assert.equal(recovery?.recovery_status, "partial");
  assert.deepEqual(recovery?.restored_paths, [manifest, missingSource].sort());
  assert.deepEqual(recovery?.conflicted_paths, [trackedCompanion]);
  assert.equal(repo.git("show", `HEAD^:${manifest}`), manifestAfter);
  assert.deepEqual(repo.git("diff", "--name-only", "HEAD^", "HEAD").split("\n").sort(), [missingSource, trackedCompanion].sort());
  assert.equal(repo.git("show", `HEAD:${trackedCompanion}`), companionResolved.trim());
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);
});

test("W1-T10598 criterion 1: the scope merge can carry an unchanged protected path from main", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer,
    { mergedScope: true, scopeConflict: true, mainUpdatesInstrument: true });
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("rev-parse", "HEAD^1"), headSha);
  assert.equal(repo.git("show", `HEAD:${instrument}`), repo.git("show", `origin/main:${instrument}`));
  assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
  assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, [missingSource]);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);

  const changed = await runRound(t, [missingSource], [], importer,
    { mergedScope: true, scopeConflict: true, mainUpdatesInstrument: true, workerStagesInstrument: true });
  assert.equal(changed.result.outcome, "stood_down");
  assert.equal(changed.repo.git("rev-parse", "HEAD"), changed.headSha);
  assert.deepEqual(changed.pushes, []);
  assert.equal(changed.rows.some(row => row.outcome === "merged-scope-admitted"), false);
});

test("W1-T10598 criterion 1: a clean verified merge is pushed when main supplied the requested source", async t => {
  const scope = { mergedScope: true, mainHasSource: true };
  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer, scope);
  assert.equal(result.outcome, "fixed", result.reason);
  assert.equal(repo.git("ls-tree", headSha, "--", missingSource), "");
  assert.equal(repo.git("rev-parse", "HEAD^1"), headSha);
  assert.equal(repo.git("rev-parse", "HEAD^2"), repo.git("rev-parse", "origin/main"));
  assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
  assert.equal(rows.find(row => row.outcome === "merged-scope-admitted")?.supplied_by_merge, true);
  assert.equal(rows.some(row => row.step === "implement.harness_commit"), false);
  assert.deepEqual(pushes, [repo.git("rev-parse", "HEAD")]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], pushes[0]);

  const dirty = await runRound(t, [missingSource], [unrelated], importer, scope);
  assert.equal(dirty.result.outcome, "stood_down");
  assert.deepEqual(dirty.pushes, []);
});

test("W1-T10598 criterion 1: a clean scope merge cannot push while the proof still passes on the reviewed head", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer,
    { mergedScope: true, mainHasSource: true, semanticDowngrade: "unresponsive" });
  assert.deepEqual(pushes, []);
  assert.equal(result.outcome, "escalated", result.reason);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], headSha);
  const mergeSha = repo.git("rev-parse", "HEAD");
  assert.equal(repo.git("rev-parse", "HEAD^1"), headSha);
  assert.equal(rows.find(row => row.outcome === "merged-scope-admitted")?.supplied_by_merge, true);
  const check = rows.find(row => row.step === "fix.reproduction_check");
  assert.equal(check?.state, "not-reproduced");
  assert.equal(check?.head_sha, mergeSha);
  assert.equal(check?.reviewed_head_sha, headSha);
  assert.deepEqual(check?.criteria, [{ index: 1, test: scopeProof, head: "pass", reviewed: "pass", base: "pass" }]);
  assert.equal(rows.some(row => row.step === "fix.done" && row.fix_outcome === "NEEDS_REPRODUCTION"), true);
});

test("W1-T10598 criterion 1: a clean scope merge pushes after the proof reproduces the missing source on the reviewed head", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer,
    { mergedScope: true, mainHasSource: true, semanticDowngrade: "responsive" });
  assert.equal(result.outcome, "fixed", result.reason);
  const mergeSha = repo.git("rev-parse", "HEAD");
  const check = rows.find(row => row.step === "fix.reproduction_check");
  assert.equal(check?.state, "reproduced");
  assert.equal(check?.head_sha, mergeSha);
  assert.equal(check?.reviewed_head_sha, headSha);
  assert.deepEqual(check?.criteria, [{ index: 1, test: scopeProof, head: "pass", reviewed: "fail", base: "fail" }]);
  assert.deepEqual(pushes, [mergeSha]);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], mergeSha);
});

test("W1-T10598 criterion 1: a scope conflict preserves the reviewed-head proof requirement", async t => {
  for (const semanticDowngrade of ["unresponsive", "responsive"] as const) {
    await t.test(semanticDowngrade, async t => {
      const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer,
        { mergedScope: true, scopeConflict: true, semanticDowngrade });
      const mergeSha = repo.git("rev-parse", "HEAD");
      assert.equal(repo.git("rev-parse", "HEAD^1"), headSha);
      assert.equal(repo.git("rev-parse", "HEAD^2"), repo.git("rev-parse", "origin/main"));
      assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
      assert.equal(rows.find(row => row.outcome === "conflict_repair_resumed")?.recovery_status, "restored");
      assert.deepEqual(rows.find(row => row.outcome === "merged-scope-admitted")?.paths, [missingSource]);
      const responsive = semanticDowngrade === "responsive";
      assert.deepEqual(pushes, responsive ? [mergeSha] : []);
      assert.equal(result.outcome, responsive ? "fixed" : "escalated", result.reason);
      assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], responsive ? mergeSha : headSha);
      const check = rows.find(row => row.step === "fix.reproduction_check");
      assert.equal(check?.head_sha, mergeSha);
      assert.equal(check?.reviewed_head_sha, headSha);
      assert.equal(check?.state, responsive ? "reproduced" : "not-reproduced");
      const oldTree = responsive ? "fail" : "pass";
      assert.deepEqual(check?.criteria, [{ index: 1, test: scopeProof, head: "pass", reviewed: oldTree, base: oldTree }]);
    });
  }
});

test("W1-T10598 criterion 1: scope recovery uses the exact-head review from the ledger while working on CI", async t => {
  const { repo, headSha, rows, pushes } = await runRound(t, [missingSource], [], importer, {
    mergedScope: true, mainHasSource: true, semanticDowngrade: "unresponsive", reviewFromLedger: true,
  });
  assert.equal(rows.find(row => row.step === "fix.dispatch")?.mode, "ci-log");
  assert.equal(rows.find(row => row.outcome === "merged-scope-admitted")?.supplied_by_merge, true);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("ls-remote", "origin", `refs/heads/${branch}`).split("\t")[0], headSha);
  const check = rows.find(row => row.step === "fix.reproduction_check");
  assert.equal(check?.state, "not-reproduced");
  assert.equal(check?.reviewed_head_sha, headSha);
  assert.deepEqual(check?.criteria, [{ index: 1, test: scopeProof, head: "pass", reviewed: "pass", base: "pass" }]);
});

test("W1-T10598 criterion 1: an unrelated red still reruns on the same head when the worker saves a generated repair", async t => {
  const { result, repo, headSha, rows, pushes, requeued } = await runRound(t, [baseline], [baseline], "src/surface.ts", { unreachableRed: true });
  assert.equal(result.reason, "flake-confirmed", JSON.stringify(rows.filter(row => row.step.startsWith("fix.scope") || row.step === "fix.stood_down")));
  assert.equal(result.strikes, 0);
  assert.equal(rows.find(row => row.step === "fix.scope_rerouted")?.attribution, "diff-cannot-reach");
  assert.equal(rows.some(row => row.step === "fix.scope_amendment"), false);
  assert.deepEqual(requeued, ["77"]);
  assert.deepEqual(pushes, []);
  assert.equal(repo.git("rev-parse", "HEAD"), headSha);
});
