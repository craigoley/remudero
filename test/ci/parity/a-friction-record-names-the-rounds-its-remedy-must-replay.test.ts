/**
 * A friction record asks for a fix to failures the fleet keeps having. W1-T19389 listed five type-error rounds, claimed only
 * "a recorded round", and was built as a fix for one older cache-write failure it did not list. Its owner was the file that
 * runs the check, so a build could not reach the count a worker runs on its own edits, where a census failure is prevented.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { ciFrictionCauseKey, ciFrictionLadder, ciFrictionRecordVerdict, ciFrictionRoundsFromLedger, ciFrictionShardStem, ciFrictionShardYaml, priceCiFrictionCauses, remedyRoundsOf, type CiFrictionRound } from "#src/lib/ci-friction-gardener.js";
import { locateCiFrictionOwner, type OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const NOW = Date.parse("2026-12-27T12:00:00.000Z");
/** The real tree, so an owner this repository no longer holds fails here. */
const TREE: OwnerSearch = { filesContaining: () => [], fileExists: (file) => existsSync(join(REPO_ROOT, file)) };
const COUNT = "scripts/census-precheck.mjs", GATE = "src/lib/preopen-gate.ts";

/** Failed rounds of one pre-open step, given newest first, an hour apart. */
const failedRounds = (step: string, pulls: number[]): CiFrictionRound[] => pulls.map((pr, i) => ({
  pr, cause: { kind: "preopen", name: step }, minutes: 6, at: new Date(NOW - (i + 1) * 3_600_000).toISOString(), detail: `${step} failed in ${pr}`,
}));

/** The task the gardener files for the step's failures. */
function filedRecord(step: string, pulls: number[]) {
  const rounds = failedRounds(step, pulls);
  const { next } = ciFrictionLadder({ priced: priceCiFrictionCauses(rounds, undefined, NOW), rounds, tasks: [], receipts: new Set(), escalated: new Set(), ownerSearch: TREE, nowMs: NOW });
  assert.ok(next?.decision.kind === "draft", "the step's failures are drafted");
  const yaml = ciFrictionShardYaml({ price: next.price, rung: 1, owner: next.decision.owner, rounds: remedyRoundsOf(rounds) }, "W1-T990001");
  const stem = ciFrictionShardStem(`preopen:${step}`);
  assert.deepEqual(ciFrictionRecordVerdict(yaml, `plan/tasks.d/W1-T990001-${stem}.yaml`), { ok: true, reason: "" });
  const plan = loadPlanFromYaml(yaml, "friction record");
  const task = plan.tasks[0]!;
  const admission = { plan, releasedIds: new Set<string>(), pathExists: TREE.fileExists };
  assert.deepEqual(lintTask(task, { duplicateSlug: stem, machineFilingAdmission: admission }).violations.filter((v) => v.severity === "block"), []);
  return task;
}

test("a friction record's claim names the listed pull requests whose round the remedy must replay", () => {
  const task = filedRecord("typecheck", [24699, 24667, 24667, 24663, 24638, 24587, 10645]);
  assert.equal(task.acceptance![0]!.claim, "the preopen:typecheck round of pull request #24699 or #24667 or #24663 or #24638 or #24587, as recorded in the rationale, " +
    `replayed through the real code path in ${GATE}, is prevented or self-healed without spending another model round`);
  assert.doesNotMatch(task.rationale!, /#10645/, "a round the claim leaves out is not listed either");
  assert.deepEqual([...task.rationale!.matchAll(/PR #(\d+)/g)].map((m) => m[1]), ["24699", "24667", "24663", "24638", "24587"]);
});

test("a census that fails before the pull request opens is owned by the count a worker runs on its edits", () => {
  const task = filedRecord("catch-erasure-census", [24342, 24127]);
  assert.equal(task.files![0], COUNT);
  assert.match(task.acceptance![0]!.claim, /replayed through the real code path in scripts\/census-precheck\.mjs/);
  assert.match(task.rationale!, /scripts\/census-precheck\.mjs: the count a build worker runs on its saved edits/);
  assert.match(task.rationale!, /src\/lib\/preopen-gate\.ts: runs the check before the pull request opens/, "the gate stays named as the other candidate");
  // The gate's own name for that count, in both forms its rows carry, and a census whose name ends there.
  for (const step of ["census-precheck:counts", "census-precheck", "bound-kind-census"]) {
    const [round] = ciFrictionRoundsFromLedger([
      { step: "implement.preopen_gate", run_id: "r", result: "fail", failed: [step], ts: "2026-12-27T10:00:00.000Z" },
      { step: "implement.preopen_continued", run_id: "r", ts: "2026-12-27T10:06:00.000Z" },
      { step: "pr.opened", run_id: "r", pr_url: "https://github.com/a/b/pull/7", ts: "2026-12-27T11:00:00.000Z" },
    ]);
    assert.ok(round, `${step} is priced`);
    assert.deepEqual(locateCiFrictionOwner(ciFrictionCauseKey(round.cause), [], TREE)?.files, [COUNT, GATE], step);
  }
});

test("a pre-open step that is no census, or a tree without the count, keeps the gate as its owner", () => {
  for (const step of ["typecheck", "filed-proof", "lint-plan"]) {
    assert.deepEqual(locateCiFrictionOwner(`preopen:${step}`, [], TREE)?.files, [GATE], step);
  }
  const withoutCount: OwnerSearch = { ...TREE, fileExists: (file) => file !== COUNT };
  assert.deepEqual(locateCiFrictionOwner("preopen:catch-erasure-census", [], withoutCount)?.files, [GATE]);
});
