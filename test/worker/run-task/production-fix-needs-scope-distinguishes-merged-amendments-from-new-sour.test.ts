import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

const taskId = "W1-T15884";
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
  { asked = requested, refuseNew = false, mergedScope = false, unreachableRed = false, mainHasManifest = false, scopeConflict = false, replayConflict = false, mainUpdatesInstrument = false, workerStagesInstrument = false, mainHasSource = false, semanticDowngrade = undefined as "responsive" | "unresponsive" | undefined, reviewFromLedger = false } = {}) {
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
    repoDir: repo.dir, findShard: () => refuseNew ? { path: `plan/tasks.d/${taskId}-fixture.yaml`, text: `- id: ${taskId}\n  title: drifted\n` } : undefined, probeExisting: () => undefined,
    // The merged amendment was opened for exactly the paths the round first asked for; any other ask is a new one.
    lookupIdentity: key => mergedScope && key.endsWith(`:${createHash("sha256").update([...requested].sort().join("\0")).digest("hex").slice(0, 20)}`)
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
          sessionId: "fix", costUsd: 0, numTurns: 1, text: `FIX_OUTCOME: NEEDS_SCOPE ${asked.join(",")}`,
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
          assert.ok(refuseNew, "unexpected operator issue");
          return "https://github.com/acme/remudero/issues/1";
        },
        listOpen: () => [], comment: () => {},
      },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, fields) => { rows.push({ step, ...fields }); }, say: () => {}, account: result => result,
    },
  }, fixCommandHost());
  return { result, repo, headSha, rows, pushes, requeued, scopeRows: () => rows.filter(row => row.step === "fix.scope_amendment") };
}

const newSource = "src/lib/brand-new.ts";
const mixed = [missingSource, newSource];

test("W1-T15884 criterion 1: production fix NEEDS_SCOPE applies a merged scope amendment before retrying", async t => {
  const { result, rows, scopeRows } = await runRound(t, [missingSource], mixed, importer, { mergedScope: true, asked: mixed });
  const applied = scopeRows().find(row => row.outcome === "merged-amendment-applied");
  assert.deepEqual(applied?.paths, [missingSource], "the merged path is the amended contract's, not a new ask");
  assert.deepEqual(applied?.held_paths, [newSource]);
  assert.deepEqual(rows.find(row => row.step === "fix.scope_needed")?.paths, [newSource],
    "only the path the amendment did not merge is asked for");
  assert.equal(result.outcome, "stood_down");
});

test("W1-T15884 criterion 2: production fix NEEDS_SCOPE keeps a newly refused source path held", async t => {
  const { result, repo, headSha, rows, pushes } = await runRound(t, [missingSource], mixed, importer,
    { mergedScope: true, asked: mixed, refuseNew: true });
  assert.equal(result.reason, "non-test paths need scope");
  const refusal = rows.find(row => row.step === "fix.commit_refused");
  assert.equal(refusal?.scope_amendment_detail, `NEEDS_SCOPE ${newSource}`);
  assert.equal(repo.git("ls-tree", "HEAD", "--", newSource), "", "the refused source never lands");
  assert.equal(pushes.length, 1, "the merged path lands without waiting on the refused one");
  assert.equal(repo.git("show", `HEAD:${missingSource}`), sourceContent.trim());
  assert.notEqual(repo.git("rev-parse", "HEAD"), headSha);
});

test("W1-T15884 criterion 3: production fix NEEDS_SCOPE keeps a newly refused source path held until the task contract admits it", async t => {
  const held = await runRound(t, [missingSource], mixed, importer, { mergedScope: true, asked: mixed, refuseNew: true });
  assert.equal(held.repo.git("ls-tree", "HEAD", "--", newSource), "");
  assert.equal(held.result.reason, "non-test paths need scope");
  assert.deepEqual(held.rows.find(row => row.step === "fix.scope_needed")?.paths, [newSource], "only the unadmitted path is held");
  const admitted = await runRound(t, mixed, [newSource], importer, { mergedScope: true, asked: mixed });
  assert.equal(admitted.result.outcome, "fixed", "the amendment that declares both paths admits both");
  assert.equal(admitted.repo.git("show", `HEAD:${newSource}`), '{"repaired":true}');
});
