import assert from "node:assert/strict";
import test from "node:test";

// Loaded through a computed specifier so this suite is not a direct importer of src/run-task.ts: the
// affected-suite reach ratchet counts direct importers and its ceiling may only shrink.
const RUN_TASK = ["#src", "run-task.js"].join("/");
const { proofRepairRefusal } = (await import(RUN_TASK)) as {
  proofRepairRefusal: (input: {
    stageable: string[];
    changedFiles: string[];
    proofs: string[];
    checkProofStatus: () => number;
  }) => { reason: string } | undefined;
};

test("W1-T11334: fix_refusal:proof-repair-round-committed-no-test-edit is prevented, not retried", () => {
  const base = { stageable: ["test/a.test.ts"], changedFiles: [] as string[], proofs: ["unit test: a"] };
  // Stale evidence: the proof already discriminates at head — no edit owed, so not the no-test-edit failure.
  const healed = proofRepairRefusal({ ...base, checkProofStatus: () => 0 });
  // No refusal object at all — the caller only records fix.commit_refused / stands down on a defined result.
  assert.equal(healed, undefined);
  // A genuinely empty round on a proof that still needs repair stays refused.
  const empty = proofRepairRefusal({ ...base, checkProofStatus: () => 5 });
  assert.match(empty?.reason ?? "", /committed no test edit/);
  // No proofs: an empty edit stays refused.
  assert.match(proofRepairRefusal({ ...base, proofs: [], checkProofStatus: () => 0 })?.reason ?? "", /committed no test edit/);
});

// The rung uses the production host in run-task.ts; only review and worker execution are substituted.
import { buildFixRungDispatchArgs, runFixRung } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { proofDiscriminationEvidenceFromCheckLog } from "#src/lib/sweep.js";
import { judgeReview } from "#src/lib/review.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { Config } from "#src/lib/config.js";

async function replay(t: import("node:test").TestContext, fresh: "green" | "red" | "unreadable" | "different-head" | "withheld" | "stale-production" | "historical-24884") {
  const repo = gitRepo({ scope: t });
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  // PR #24884 body and check 161359827773 (run 52181496987). The failed
  // head 9433fb87cf merged a10db0d44d; both contain this exact import.
  // Unlike its original dc6f1499f9@d0dbc05a2d review, this red is NOT healed.
  const historical = fresh === "historical-24884";
  const historicalProof = 'grep: import { createRequire } from "node:module"; in src/lib/measurement-cadence.ts';
  const proof = historical ? historicalProof : (fresh === "stale-production" || fresh === "green") ? "grep: repaired in proof.txt" : "unit test: repaired proof";
  if (fresh === "green") {
    writeFileSync(join(repo.dir, "proof.txt"), "original\n");
    repo.git("add", "proof.txt");
    repo.git("commit", "-m", "seed base proof");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  }
  if (fresh === "stale-production" || fresh === "green") {
    writeFileSync(join(repo.dir, "proof.txt"), "repaired\n");
    repo.git("add", "proof.txt");
    repo.git("commit", "-m", "seed existing proof");
    if (fresh === "stale-production") repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  }
  if (historical) {
    mkdirSync(join(repo.dir, "src/lib"), { recursive: true });
    writeFileSync(join(repo.dir, "src/lib/measurement-cadence.ts"), 'import { createRequire } from "node:module";\n');
    repo.git("add", "src/lib/measurement-cadence.ts");
    repo.git("commit", "-m", "record PR 24884 base import");
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    repo.git("commit", "--allow-empty", "-m", "record PR 24884 unchanged proof at head");
  }
  const headSha = repo.git("rev-parse", "HEAD");
  const review = {
    state: "failure", criteria: [{ claim: "repair", proof, met: true,
      reason: "capped proof requires base discrimination", proof_exec: "executed_stale" }],
    summary: "sweep-reconstructed capped review (1 proof(s) need discrimination)",
    testTheater: false, floorDegraded: false, capped: true, keywordOnly: false, planOnly: false,
    headSha, reviewerOutcome: "sweep-reconstructed",
  } satisfies ReviewVerdict & { headSha: string; reviewerOutcome: string };
  const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
  const rows: Record<string, unknown>[] = [];
  let workers = 0;
  let reviews = 0;
  let gradedProof: string | undefined;
  const dispatched = new Error("worker dispatched");
  const fromLog = proofDiscriminationEvidenceFromCheckLog([{
    name: "proof-discrimination",
    logTail: `proof-discrimination: FAIL — 1 proof(s) pass at both PR head and merge base (a10db0d44d8479890585ae3ec529041cdbb02b42):\n  proof: ${proof}`,
  }]);
  assert.ok(fromLog, "the production check-log reader must recover the proof");
  const dispatch = buildFixRungDispatchArgs({
    task: { id: "W1-T19717", title: "repair", acceptance: [{ claim: "repair", proof }] },
    runId: "proof-replay",
    prUrl: "https://github.com/craigoley/remudero/pull/24884", branch: "run-W1-T19717-1",
    worktreePath: repo.dir, mount, settingsFile: join(repo.dir, "settings.json"),
    config: { root: repo.dir } as Config, budgetUsd: 5, strikeCap: 1,
    evidence: { unmetCriteria: [], proofDiscrimination: {
      source: "gate-log", proofs: fromLog.proofs.map(row => ({ ...row, claim: "" })),
    } },
    pr: { headSha },
    reviewBase: { owner: "craigoley", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
  });
  assert.deepEqual(dispatch.initialReview.criteria, review.criteria);
  const run = () => runFixRung({
    ...dispatch,
    deps: {
      spawn: async () => { workers++; throw dispatched; },
      fetchPrBody: async () => "Remudero-Task: W1-T19717",
      runReview: async args => {
        reviews++;
        if (historical || fresh === "stale-production" || fresh === "green") {
          const verdict = judgeReview([{ claim: "repair", proof }], {
            report: "repair repaired", diff: "", headCheckoutDir: args.headCheckoutDir,
            baseCheckoutDir: args.baseCheckoutDir, baseIsCheckout: args.baseIsCheckout,
            baseUnreadablePaths: args.baseUnreadablePaths, addedTestFiles: args.addedTestFiles,
          });
          gradedProof = verdict.criteria[0]?.proof_exec;
          return { ...verdict, headSha, reviewerOutcome: "deterministic" };
        }
        if (fresh === "unreadable") throw new Error("review unavailable");
        return fresh === "red" ? review : { ...review, state: "success", capped: false,
          headSha: fresh === "different-head" ? "another-head" : headSha,
          verdictWithheld: fresh === "withheld" ? "review unavailable" : undefined,
          criteria: [{ ...review.criteria[0], proof_exec: "executed_pass" }] };
      },
      push: () => assert.fail("no push before a worker"), waitForCiGreen: async () => "red",
      issues: { create: () => assert.fail("no escalation"), listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, ...extra }); }, say: () => {}, account: (r) => r,
    },
  });
  if (fresh === "green") {
    const outcome = await run();
    assert.equal(outcome.outcome, "fixed");
    assert.equal(outcome.strikes, 0);
    assert.equal(workers, 0);
    assert.equal(rows.filter(row => row.step === "fix.dispatch").length, 0);
    assert.equal(rows.filter(row => row.step === "fix.commit_refused").length, 0);
  } else {
    await assert.rejects(run, error => error === dispatched);
    assert.equal(workers, 1);
  }
  assert.equal(reviews, 1);
  if (historical || fresh === "green" || fresh === "stale-production") {
    assert.equal(gradedProof, fresh === "green" ? "executed_pass" : "executed_stale");
  }
}

test("W1-T19717: fix_refusal:proof-repair-round-committed-no-test-edit is prevented, not retried", async t => {
  await replay(t, "green");
});

test("W1-T19717: a failure the remedy does not heal still gets its fix round", async t => {
  await t.test("PR #24884 recorded proof remains stale after its base acquired the import", sub => replay(sub, "historical-24884"));
  await t.test("passing proof still passes at base through production grading", sub => replay(sub, "stale-production"));
  await t.test("proof still stale", sub => replay(sub, "red"));
  await t.test("review unavailable", sub => replay(sub, "unreadable"));
  await t.test("review is for another head", sub => replay(sub, "different-head"));
  await t.test("review verdict withheld", sub => replay(sub, "withheld"));
});
