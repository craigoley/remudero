import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { runGardenerOverseer } from "#src/lib/gardener-overseer.js";
import { classifyReviewOutcome, reviewReplayLedgerFields, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import { deriveReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH, serializeReviewReplaySample } from "#src/lib/review-replay-sample.js";
import { emptyReviewerHealthState, loadedReviewerCodeSha, reviewerHealthStatePath, saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import { gardenFailureObserver, gardenPassFailureLine, runRegisteredGardenPass, type GardenBuildContext } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";

function context(root: string, rows: Record<string, unknown>[], now: number): GardenBuildContext {
  return { config: { claudeBin: "/bin/true", root } as GardenBuildContext["config"], repoRoot: root, owner: "acme", repo: "remudero",
    log: (step, fields) => rows.push({ ts: new Date(now).toISOString(), step, ...fields }),
    raiseDuplicate: () => { throw new Error("this fixture must perform no external effect"); } };
}

test("a handled garden inventory failure exits nonzero and cannot clear overseer health", async t => {
  const repo = gitRepo({ scope: t }), now = Date.now(), rows: Record<string, unknown>[] = [];
  mkdirSync(join(repo.dir, "state"));
  const exit = await runRegisteredGardenPass("review-replay", [], context(repo.dir, rows, now));
  assert.ok(rows.some(row => row.step === "review-replay.gardener_failed"));
  assert.equal(exit, 1);
  rows.push({ step: "garden.pass", name: "review-replay", exit, ts: new Date(now + 1).toISOString() });
  const observed: Record<string, unknown>[] = [];
  runGardenerOverseer({ stateDir: join(repo.dir, "state"), clock: fixedClock(now + 1), readRows: () => rows,
    registeredGardenNames: () => ["review-replay"], stateMtime: () => undefined,
    log: (step, fields) => observed.push({ step, ...fields }),
    escalate: () => { throw new Error("first notice is not an escalation"); } });
  assert.ok(observed.some(row => row.step === "gardener_overseer.noticed" && row.gardener === "review-replay" && row.kind === "failure"));
});

test("a healthy garden with an unchanged replay sample still exits zero", async t => {
  const repo = gitRepo({ scope: t }), now = Date.now(), rows: Record<string, unknown>[] = [];
  const stateDir = join(repo.dir, "state"), ts = new Date(now).toISOString();
  mkdirSync(stateDir);
  const input: ReviewReplayInput = { stage: "semantic", plan_only: false, required_semantic: true, criteria_count: 1,
    risk_present: true, budget_present: true, untasked: false, head_task_resolved: true, own_task_record_missing: false,
    reviewer_outcome: "success", verdict_lines: ["REVIEW_VERDICT 1: PASS"] };
  const row = { ts, step: "review.replay_input", run_id: "fixture-review", ...reviewReplayLedgerFields(input,
    classifyReviewOutcome(input), { pr_url: "https://github.com/acme/remudero/pull/1", head_sha: "e".repeat(40), reviewer_code_sha: "f".repeat(40) }) };
  writeFileSync(join(stateDir, `ledger.${ts.replace(/[.:]/g, "-")}.ndjson.gz`), gzipSync(JSON.stringify(row) + "\n"));
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  const health = emptyReviewerHealthState(); health.seededAt = ts; health.cursor = { liveOffset: 0 };
  saveReviewerHealthState(reviewerHealthStatePath(stateDir), health);
  const sample = deriveReviewReplaySample([row], { generatorRevision: loadedReviewerCodeSha()! });
  const samplePath = join(repo.dir, REVIEW_REPLAY_SAMPLE_PATH);
  mkdirSync(join(repo.dir, "test/fixtures/review-replay"), { recursive: true });
  writeFileSync(samplePath, serializeReviewReplaySample(sample));
  assert.equal(await runRegisteredGardenPass("review-replay", [], context(repo.dir, rows, now)), 0);
  assert.equal(rows.some(row => row.step === "review-replay.gardener_failed"), false);
});

test("a stopped garden pass remains a successful no-op", async t => {
  const repo = gitRepo({ scope: t }), rows: Record<string, unknown>[] = [];
  assert.equal(await runRegisteredGardenPass("review-replay", [], context(repo.dir, rows, Date.now()), { stopped: true }), 0);
  assert.deepEqual(rows, []);
});

test("W1-T15726 criterion 1: a failed garden child writes its first failing step and reason as one GardenPassError line", async t => {
  const repo = gitRepo({ scope: t }), now = Date.now(), rows: Record<string, unknown>[] = [];
  mkdirSync(join(repo.dir, "state"));
  const written: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (written.push(String(chunk)), true)) as typeof process.stderr.write;
  let exit: number;
  try {
    exit = await runRegisteredGardenPass("review-replay", [], context(repo.dir, rows, now));
  } finally {
    process.stderr.write = write;
  }
  assert.equal(exit, 1);
  const failedRow = rows.find(row => row.step === "review-replay.gardener_failed")!;
  const said = String(failedRow.reason ?? failedRow.error).replace(/\s+/g, " ").slice(0, 400);
  const lines = written.join("").split("\n").filter(line => line.startsWith("GardenPassError: "));
  assert.deepEqual(lines, [`GardenPassError: review-replay.gardener_failed: ${said}`], written.join(""));
});

test("W1-T15726: the failure line carries the latest preflight refusal's checks, and a step with no reason stands alone", () => {
  assert.equal(gardenPassFailureLine("gate.garden_filing_failed", { reason: "the landing's PR\ndid not open" }, ["shard-census", "lint"]),
    "GardenPassError: gate.garden_filing_failed: the landing's PR did not open (preflight refused: shard-census, lint)");
  assert.equal(gardenPassFailureLine("machine_judge.failed", { error: "boom" }, []), "GardenPassError: machine_judge.failed: boom");
  assert.equal(gardenPassFailureLine("retro.error", undefined, []), "GardenPassError: retro.error");
  assert.equal(gardenPassFailureLine("x.gardener_failed", { reason: "r".repeat(500) }, []).length, "GardenPassError: x.gardener_failed: ".length + 400);
});

test("W1-T15726: the pass observer names the checks of a preflight refusal logged before its filing failed", () => {
  const rows: Array<{ step: string }> = [];
  const observer = gardenFailureObserver((step) => { rows.push({ step }); });
  observer.log("plan_pr.preflight_refused", { failures: [{ check: "shard-census" }, {}] });
  assert.equal(observer.cause(), undefined, "a refusal alone is not a failed pass");
  observer.log("gate.garden_filing_failed", { reason: "the landing's PR did not open" });
  observer.log("gate.gardener_failed", { reason: "a later failure" });
  assert.equal(observer.cause(), "GardenPassError: gate.garden_filing_failed: the landing's PR did not open (preflight refused: shard-census, ?)");
  assert.deepEqual(rows.map(row => row.step), ["plan_pr.preflight_refused", "gate.garden_filing_failed", "gate.gardener_failed"]);
  const overseer = gardenFailureObserver(() => {});
  overseer.log("gardener_overseer.overseer_failed", { error: "x" });
  assert.equal(overseer.cause(), "GardenPassError: gardener_overseer.overseer_failed: x");
});

test("W1-T12843: a pass that only ledgers a refused landing or a failed filing is a failed pass, and a clean one is not", () => {
  for (const step of ["flow.filing_failed", "flake_incident.filing_failed", "evidence_coverage.filing_failed", "host_resource.file_failed", "plan.ops_landing_failed",
    "issue_revalidation.failed", "issue_revalidation.action_failed", "config.landing_refused", "redesign.garden_dispose_failed"]) {
    const observer = gardenFailureObserver(() => {});
    observer.log(step, { error: "boom" });
    observer.log("config.scorecard", { landing_refused: true });
    assert.equal(observer.cause(), `GardenPassError: ${step}: boom`, step);
  }
  const clean = gardenFailureObserver(() => {});
  for (const step of ["config.scorecard", "flow.report", "flow.filing_deferred", "evidence_coverage.filed", "host_resource.filed", "issue_revalidation.pass", "plan.ops_landing",
    "queue_judge.row_refused", "scout.record_refused", "selector-shadow.cache_failed", "test.evidence_failed"]) clean.log(step, { error: "said" });
  assert.equal(clean.cause(), undefined, "a pass that writes only these exits 0");
});
