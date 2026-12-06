import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  DEP_REVIEW_ENGINE_REVISION, decideDepReview, depReviewRequiredReader, fitDependabotTitle, lightPassActionable,
  reconcileDependabotTitleForReview, retitleHoldsForRerun,
} from "#src/lib/dep-review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { runSweep, runSweepLightPass, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const original = "chore(deps): Bump lodash from 4.17.20 to 4.17.21";
const fitted = "chore(deps): bump lodash from 4.17.20 to 4.17.21";
const editedWorkflow = "on:\n  pull_request:\n    types: [opened, synchronize, edited]\n";
const diff = "diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1 +1 @@\n-4.17.20\n+4.17.21\n";

function scratch(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}dep-next-pass-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function workflows(root: string, texts: Record<string, string>): void {
  const directory = join(root, ".github", "workflows");
  mkdirSync(directory, { recursive: true });
  for (const [name, text] of Object.entries(texts)) writeFileSync(join(directory, name), text);
}

function retitleRequest(root: string, retitle: (title: string) => Promise<void> = async () => {}) {
  const events: Array<{ step: string; fields: Record<string, unknown> }> = [];
  return { events, args: {
    statePath: join(root, "hold.json"), prNumber: 16174, headSha: "head", title: original, body: "",
    retitle, log: (step: string, fields: Record<string, unknown>) => { events.push({ step, fields }); },
  } };
}

test("a retitle holds only where an edited event re-runs a workflow", async (t) => {
  for (const event of ["pull_request", "pull_request_target"]) {
    assert.equal(retitleHoldsForRerun([`on: {${event}: {types: [edited]}}`]), true);
    assert.equal(retitleHoldsForRerun([`on:\n  ${event}:\n    types:\n      - edited\n`]), true);
    assert.equal(retitleHoldsForRerun([`on: {${event}: {types: [opened, synchronize]}}`]), false);
    assert.equal(retitleHoldsForRerun([`on: ${event}`]), false);
    assert.equal(retitleHoldsForRerun([`on: [${event}]`]), false);
    assert.equal(retitleHoldsForRerun([`on: {${event}: {}}`]), false);
  }
  for (const text of ["on: push", "on: {issues: {types: [edited]}}", "# edited\non: pull_request", "on: {pull_request: {types: edited}}", ""]) {
    assert.equal(retitleHoldsForRerun([text]), false, text);
  }
  assert.equal(retitleHoldsForRerun([]), false);
  assert.equal(retitleHoldsForRerun(["on: push", editedWorkflow]), true);

  const root = scratch(t);
  workflows(root, { "ci.yml": "on: [push, pull_request]", "ignored.txt": editedWorkflow });
  const titles: string[] = [];
  const request = retitleRequest(root, async (title) => { titles.push(title); });
  assert.deepEqual(await reconcileDependabotTitleForReview(request.args, root), {
    outcome: "retitled", hold: false, title: fitted,
  });
  assert.deepEqual(titles, [fitted]);
  assert.equal(request.events[0].step, "dep-review.retitled");
  assert.equal(decideDepReview({ author: { login: "app/dependabot" }, title: fitted, body: "", diff,
    checks: [{ name: "ci", conclusion: "SUCCESS" }] }).decision, "arm");
  workflows(root, { "title.yaml": "on: {pull_request_target: {types: [edited]}}" });
  assert.equal((await reconcileDependabotTitleForReview(request.args, root)).hold, true);
});

test("workflow read failures hold with their reason, and an unsuccessful retitle never judges a fitted title", async (t) => {
  for (const fault of ["directory", "file", "yaml"] as const) {
    const root = scratch(t);
    if (fault === "file") mkdirSync(join(root, ".github", "workflows", "unreadable.yml"), { recursive: true });
    if (fault === "yaml") workflows(root, { "invalid.yml": "on: [" });
    const request = retitleRequest(root);
    assert.deepEqual(await reconcileDependabotTitleForReview(request.args, root), {
      outcome: "retitled", hold: true, title: fitted,
    });
    assert.equal(request.events[1].step, "dep-review.retitle_failed");
    assert.equal(request.events[1].fields.phase, "workflow-read");
    assert.match(String(request.events[1].fields.reason), fault === "yaml" ? /YAMLParseError/ : /ENOENT|EISDIR/);
  }
  const root = scratch(t);
  const request = retitleRequest(root, async () => { throw new Error("retitle denied"); });
  assert.deepEqual(await reconcileDependabotTitleForReview(request.args, root), {
    outcome: "failed", hold: true, title: original,
  });
  assert.match(String(request.events[0].fields.error), /retitle denied/);
  assert.deepEqual(await reconcileDependabotTitleForReview({ ...request.args, title: fitted }, root), {
    outcome: "fits", hold: false, title: fitted,
  });
});

function dependabot(overrides: Partial<OpenPrView> = {}): OpenPrView {
  return { prNumber: 16174, prUrl: "https://github.com/example/managed/pull/16174", headSha: "first-head",
    isDependabot: true, autoMergeArmed: true, reviewState: "none", checksState: "pending",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(), ...overrides };
}

function sweepDeps(root: string): { deps: SweepDeps; judged: string[] } {
  const judged: string[] = [];
  const deps: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP-T16174",
    arm: () => assert.fail("unexpected arm"), close: () => assert.fail("unexpected close"),
    dispatchFix: () => assert.fail("unexpected fix"), escalate: () => assert.fail("unexpected escalation"),
    actionable: () => false,
    depReview: (pr) => {
      judged.push(pr.headSha);
      appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: `dep-review-PR${pr.prNumber}`,
        step: "dep-review.decided", head_sha: pr.headSha, decision: "hold" });
      return "hold";
    },
  };
  return { deps, judged };
}

test("a light pass judges an armed dependabot head no dep-review has decided", async (t) => {
  const { deps, judged } = sweepDeps(scratch(t));
  const pr = dependabot();
  // buildSweepEffects.depReview reads the latest decision even when a retitle returned before deciding this head.
  appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: `dep-review-PR${pr.prNumber}`,
    step: "dep-review.decided", head_sha: "older-head", decision: "arm" });
  appendLedger(deps.ledgerPath, { run_id: deps.runId, task_id: "SWEEP", step: "sweep.disposed",
    pr_number: pr.prNumber, head_sha: pr.headSha, disposition: "dep-review", acted: true,
    dep_review_outcome: "arm", dep_review_engine_revision: DEP_REVIEW_ENGINE_REVISION });
  await runSweepLightPass([pr], deps);
  assert.deepEqual(judged, [pr.headSha]);
  await runSweepLightPass([pr], deps);
  assert.deepEqual(judged, [pr.headSha], "a decided hold is also deferred to the full sweep");
  assert.equal(readLedgerLines(deps.ledgerPath).findLast(row => row.step === "sweep.disposed")?.stand_down_reason,
    "deferred to full sweep (light pass)");
  await runSweepLightPass([{ ...pr, headSha: "next-head" }], deps);
  assert.deepEqual(judged, [pr.headSha, "next-head"]);

  for (const overrides of [{ isDependabot: false }, { autoMergeArmed: false }, { reviewState: "pending" as const },
    { reviewState: "failure" as const }, { reviewState: "success" as const }]) {
    assert.equal(lightPassActionable("dep-review", dependabot(overrides), []), false);
  }
  assert.equal(lightPassActionable("post-review", pr, []), false);
  assert.equal(lightPassActionable("dep-review", pr, [{ step: "other", task_id: "dep-review-PR16174", head_sha: pr.headSha }]), true);
  assert.equal(lightPassActionable("dep-review", pr, [{ step: "dep-review.decided", task_id: "dep-review-PR1", head_sha: pr.headSha }]), true);
  for (const overrides of [{ autoMergeArmed: false }, { reviewState: "pending" as const }, { reviewState: "failure" as const },
    { reviewState: "success" as const }]) {
    const held = sweepDeps(scratch(t));
    await runSweepLightPass([dependabot(overrides)], held.deps);
    assert.deepEqual(held.judged, []);
    assert.equal(readLedgerLines(held.deps.ledgerPath).findLast(row => row.step === "sweep.disposed")?.stand_down_reason,
      "deferred to full sweep (light pass)");
  }
});

test("W1-T16174 criterion 3: verdict-and-full-sweep-unchanged, including core's edited workflow", async (t) => {
  const request = retitleRequest(scratch(t));
  assert.deepEqual(await reconcileDependabotTitleForReview(request.args, REPO_ROOT), {
    outcome: "retitled", hold: true, title: fitted,
  });
  const source = depReviewRequiredReader({ repo: "managed", selfRepo: "remudero", selfRoot: REPO_ROOT,
    configRoot: scratch(t), readProtection: async () => ({ kind: "contexts", contexts: [] }) }).source;
  workflows(source.root, { "ci.yml": "on: pull_request" });
  assert.equal((await reconcileDependabotTitleForReview(request.args, source.root)).hold, false,
    "a managed repository never borrows core's edited trigger");

  const fit = fitDependabotTitle(original, "");
  assert.deepEqual(fit, { kind: "fitted", title: fitted });
  for (const conclusion of ["SUCCESS", "FAILURE"] as const) {
    const input = { author: { login: "app/dependabot" }, title: original, body: "", diff,
      checks: [{ name: "ci", conclusion }] };
    assert.deepEqual(decideDepReview(input), decideDepReview({ ...input, title: fitted }));
    assert.equal(decideDepReview(input).decision, conclusion === "SUCCESS" ? "arm" : "hold");
  }
  const { deps, judged } = sweepDeps(scratch(t));
  deps.actionable = undefined;
  const pr = dependabot({ autoMergeArmed: false });
  await runSweep([pr], deps);
  await runSweep([pr], deps);
  assert.deepEqual(judged, [pr.headSha, pr.headSha], "the full sweep still retries holds on an unarmed head");
});
