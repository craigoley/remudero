/**
 * W1-T19569: on 2026-12-26 and 12-27 thirteen builds committed what they could, said which criterion they refused and why,
 * and were then refused a pull request. Their verdict rows kept none of those words, so each task was rebuilt unchanged.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { preDispatchContractRevision, terminalPreDispatchRefusalRevisions } from "#src/lib/dispatch-repair.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { loadPlan, loadPlanFromYaml, type Plan, type Task } from "#src/lib/plan.js";
import { extractRefusal, holdTaskForRefusal, noPrVerdictRowsFromLedger, refusalExcerptFromFixReport, REFUSAL_AMENDMENT_STEP } from "#src/lib/refusal-amendment.js";
import { REFUSED_HEAD_KEPT_STEP } from "#src/lib/refused-build-head.js";
import { projectPlan, type GitHub } from "#src/lib/status.js";
import type { spawnWorker } from "#src/lib/worker.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import {
  buildRun, cleanIsolationExec, FIXTURE_OWNER, holdingContainmentExec, OFFLINE_GITHUB, planFor, readLedger, runTask, TASK_ID, workerResult,
} from "#test/helpers/pr-open-run.js";

const PROOF = "grep: NEVER_WRITTEN_MARK in README.md";
const refusing = (refusalClass: string) =>
  `REPORT\ncommitted the guard only\n\nREFUSED:\n1. [${refusalClass}] the mark is written by src/other.ts\n\n## Follow-ups\nnone\n`;

/** One real build that commits a change, ends with `report`, and is refused at open on its own failing proof. */
async function refusedOpen(t: TestContext, report: string, proof = { status: 1, stdout: "verdict:    fail\ncause:      grep finds no match" }) {
  const fx = buildRun(PROOF);
  t.after(() => fx.cleanup());
  let calls = 0;
  const spawn = (async (args: { cwd: string }) => {
    if (++calls === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
    writeFileSync(join(args.cwd, "README.md"), `seed\nthe worker's change ${calls}\n`);
    execFileSync("git", ["-C", args.cwd, "-c", "user.email=w@remudero.invalid", "-c", "user.name=w", "commit", "-qam", "fix: the worker's change"]);
    return workerResult({ text: report });
  }) as unknown as typeof spawnWorker;
  const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true, owner: FIXTURE_OWNER, planPath: fx.planPath, config: fx.config, github: OFFLINE_GITHUB, spawn,
    containmentExec: holdingContainmentExec, isolationExec: cleanIsolationExec, otherOpenPrReader: async () => [],
    prOpenProofRunner: async () => proof, prCreateExec: () => assert.fail("a refused open creates nothing"),
  }));
  assert.equal(result.verdict, "failed");
  const rows = readLedger(fx.root);
  const verdict = rows.findLast((row) => row.step === "verdict")!;
  assert.equal(verdict.stage, "pr_open.refused");
  return { rows, verdict, task: loadPlan(fx.planPath).byId.get(TASK_ID)!, kept: rows.some((row) => row.step === REFUSED_HEAD_KEPT_STEP) };
}

test("W1-T19569 criterion 1: a build that committed work and refused a criterion sends its reason to the amendment pass", async (t) => {
  const { rows, verdict, task, kept } = await refusedOpen(t, refusing("outside-declared-files"));
  assert.equal(verdict.report_excerpt, "REFUSED:\n1. [outside-declared-files] the mark is written by src/other.ts", "its words, and nothing else of the report");
  const [row, ...more] = noPrVerdictRowsFromLedger(rows, Date.now());
  assert.deepEqual(more, []);
  assert.deepEqual([row?.taskId, row?.runId, row?.contractRevision], [TASK_ID, verdict.run_id, preDispatchContractRevision(task)]);
  assert.deepEqual(extractRefusal(row?.reportExcerpt), [{ criterion: 1, refusalClass: "outside-declared-files", detail: "the mark is written by src/other.ts" }]);
  assert.equal(kept, false, "a build that left a criterion undone is not reopened as finished work");
});

const planWith = (files: string[]): Plan => loadPlanFromYaml(planFor(PROOF, { files }), "refused-build.yaml");
const only = (plan: Plan): Task => plan.tasks[0]!;
const github: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };

test("W1-T19569 criterion 2: the task waits for its record to change, and the changed record is offered at once", (t) => {
  const state = ownedFixtureDir(t, "refused-build-hold").dir;
  const ledgerPath = join(state, "ledger.ndjson");
  const old = planWith(["README.md"]), widened = planWith(["README.md", "src/other.ts"]);
  const RUN = `${TASK_ID}-1798143156403`, now = Date.now();
  const row = (extra: Record<string, unknown>) => ({ ts: new Date(now - 1000).toISOString(), task_id: TASK_ID, run_id: RUN, ...extra });
  const excerpt = "REFUSED:\n1. [outside-declared-files] the mark is written by src/other.ts";
  const write = (verdict: string) => writeFileSync(ledgerPath, [
    row({ step: "run.start" }),
    row({ step: "verdict", verdict: "failed", stage: "pr_open.refused", report_excerpt: excerpt, pre_dispatch_contract_revision: preDispatchContractRevision(only(old)) }),
    row({ step: "dispatch.blocked_independent", verdict }),
    row({ step: REFUSAL_AMENDMENT_STEP, run_id: "sweep", source_run_id: RUN, outcome: "drafted" }),
  ].map((line) => `${JSON.stringify(line)}\n`).join(""));
  write("failed");
  holdTaskForRefusal(state, only(old), extractRefusal(excerpt), RUN);
  assert.equal(terminalPreDispatchRefusalRevisions(state).get(TASK_ID), preDispatchContractRevision(only(old)));
  const project = (plan: Plan, at = now) => projectPlan(plan, { ledgerPath, github, skipUncreditedBuildWarning: true, now: () => at }).get(TASK_ID)!;
  assert.equal(project(old).independentFailureBlocked, true, "the unchanged record waits");
  assert.equal(project(old).categorizedRefusalRejoin, undefined);
  const offered = project(widened);
  assert.equal(offered.independentFailureBlocked, undefined, "the widened record is offered seconds later");
  assert.deepEqual(offered.categorizedRefusalRejoin, { sourceRunId: RUN, refusedContractRevision: preDispatchContractRevision(only(old)),
    contractRevision: preDispatchContractRevision(only(widened)), receiptRecorded: false, sourceVerdict: "failed" });
  // With no hold file the block's own releases still apply, so a task the amendment pass never reached is not stranded.
  writeFileSync(join(state, "dispatch-repair", `${TASK_ID}.json`), "{");
  assert.equal(project(old).independentFailureBlocked, true);
  assert.equal(project(old, now + 30 * 24 * 3_600_000).independentBlockRelease?.evidence, "waited_alone");
  write("no_pr");
  assert.equal(project(widened).categorizedRefusalRejoin, undefined, "a block of another kind is not this refusal's");
});

test("W1-T19569 criterion 3: a refused open whose worker refused nothing keeps today's path and its finished branch", async (t) => {
  // One real build: a second took this proof past the reviewer's two minutes on a busy host. Both reports hold no categorized
  // refusal, which is all that the refused open asks of one.
  const vague = "REPORT\nI refused to guess.\nREFUSED: it did not feel right\n";
  for (const report of ["REPORT\ncommitted, no PR opened\n", vague]) assert.equal(refusalExcerptFromFixReport(report), undefined);
  const { rows, verdict, kept } = await refusedOpen(t, vague);
  assert.equal("report_excerpt" in verdict, false);
  assert.equal(kept, true);
  assert.deepEqual(noPrVerdictRowsFromLedger(rows, Date.now()), []);
});

test("W1-T19569 criterion 4: a build whose only refusal is its proof stays finished, so the corrected proof reopens it", async (t) => {
  const { verdict, kept } = await refusedOpen(t, refusing("proof-unexecutable-at-head"));
  assert.match(String(verdict.report_excerpt), /\[proof-unexecutable-at-head\]/);
  assert.equal(kept, true);
});
