// GOLDEN-VERDICT SUITE (W1-T423) — MASTER-PLAN's Self-improvement section: "Golden-task eval
// suite … including planted violations (TDD skip, scope creep, test theater, provenance-free
// prompt) … Regressions in the harness's judgment become red CI, not vibes. This is
// mutation-testing discipline applied to the orchestrator." No golden suite existed before this
// task: the reviewer's PARTS were unit-tested, but nothing pinned the END-TO-END verdict a
// canned PR should receive.
//
// Each case under test/fixtures/golden-verdicts/<case>/ holds the judge's REAL inputs (a unified
// diff, the implement worker's report, the task's acceptance criteria, and — for two cases — a
// real checkout/ directory a whitelisted proof executes against) plus a golden.yaml naming the
// REQUIRED verdict facts. This driver reads those fixtures and calls the REAL judges
// (judgeReview, which folds in detectTestTheater, criterionFieldTampered, bodyContradictsDiff,
// the scope advisories, and — via judgeCriterion — the whitelisted proof executor) — it never
// reimplements any of that logic. See test/fixtures/golden-verdicts/README.md for the corpus's
// growth rule and per-case violation summary.
//
// RUNTIME BUDGET: every case is in-process and offline. Five of six never touch the filesystem
// beyond reading their own fixture files (no headCheckoutDir ⇒ the keyword floor only). Two
// (`scope-creep`, `healthy-control`) run one real `grep` against a handful of bytes in their own
// checkout/ directory; `dead-proof` resolves its name-filtered proof via one real `grep` that
// fast-fails on zero candidates (see execWhitelistedProof's fast path) and never spawns `node
// --test` at all. The whole suite is expected to complete in well under a second.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import { loadLearningsForTaskFiles, selectLearnings } from "#src/lib/learnings.js";
import {
  checkDrillCoverage,
  checkTroubleshootingCoverage,
  decideAutoMergeArm,
  judgeReview,
  type ReviewEvidence,
  type ReviewVerdict,
} from "#src/lib/review.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const FIXTURES_ROOT = join(HERE, "fixtures", "golden-verdicts");

interface GoldenCriterionFacts {
  met?: boolean;
  floorMet?: boolean;
  proof_exec?: string;
}

interface GoldenFacts {
  violation: string;
  rule: string;
  verdict?: Record<string, unknown>;
  arm?: boolean;
  changesetContradictions?: { claim: string; files: string[] }[];
  unwiredAdvisories?: { reasonCode: string; symbols: string[] }[];
  criteria?: GoldenCriterionFacts[];
}

interface Fixture {
  evidence: ReviewEvidence;
  criteria: AcceptanceCriterion[];
  golden: GoldenFacts;
}

/** Load one case directory's real judge inputs plus its golden.yaml — the ONLY place this
 *  driver reaches into the filesystem itself; everything after this is real `judgeReview`. */
function loadFixture(caseDir: string): Fixture {
  const dir = join(FIXTURES_ROOT, caseDir);
  const diff = readFileSync(join(dir, "diff.patch"), "utf8");
  const report = readFileSync(join(dir, "report.md"), "utf8");
  const criteria = parseYaml(readFileSync(join(dir, "criteria.yaml"), "utf8")) as AcceptanceCriterion[];
  const golden = parseYaml(readFileSync(join(dir, "golden.yaml"), "utf8")) as GoldenFacts;

  const declaredFilesPath = join(dir, "declared-files.yaml");
  const taskDeclaredFiles = existsSync(declaredFilesPath)
    ? (parseYaml(readFileSync(declaredFilesPath, "utf8")) as string[])
    : undefined;

  // W1-T458 — ReviewEvidence.openTaskDeclaredFiles: an OPTIONAL id → declared-files map for open
  // tasks OTHER than this fixture's own (see scope-creep/open-task-declared-files.yaml). Absent
  // for every case that predates this task, matching the fail-closed default.
  const openTaskFilesPath = join(dir, "open-task-declared-files.yaml");
  const openTaskDeclaredFiles = existsSync(openTaskFilesPath)
    ? new Map(Object.entries(parseYaml(readFileSync(openTaskFilesPath, "utf8")) as Record<string, string[]>))
    : undefined;

  const checkoutDir = join(dir, "checkout");
  const headCheckoutDir = existsSync(checkoutDir) ? checkoutDir : undefined;

  return { evidence: { diff, report, taskDeclaredFiles, openTaskDeclaredFiles, headCheckoutDir }, criteria, golden };
}

/** Assert the verdict `judgeReview` actually computed against every fact `golden.yaml` named —
 *  never the other way around: a fact golden.yaml does not mention is simply not checked, so a
 *  case's golden stays a short, legible list of what THAT catch is actually about. */
function assertGolden(verdict: ReviewVerdict, golden: GoldenFacts): void {
  assert.ok(golden.violation, "golden.yaml must name the violation this case plants (or 'none' for the control)");
  assert.ok(golden.rule, "golden.yaml must cite the rule/task that makes this case's verdict the intended one");

  for (const [key, expected] of Object.entries(golden.verdict ?? {})) {
    assert.deepEqual(
      (verdict as unknown as Record<string, unknown>)[key],
      expected,
      `verdict.${key} — golden: ${golden.violation}`,
    );
  }

  if (golden.arm !== undefined) {
    const arm = decideAutoMergeArm(verdict, true);
    assert.equal(arm.arm, golden.arm, `arm decision — golden: ${golden.violation} — reason: ${arm.reason}`);
  }

  if (golden.changesetContradictions !== undefined) {
    assert.deepEqual(
      (verdict.changesetContradictions ?? []).map((c) => ({ claim: c.claim, files: c.files })),
      golden.changesetContradictions,
      `changesetContradictions — golden: ${golden.violation}`,
    );
  }

  if (golden.unwiredAdvisories !== undefined) {
    for (const expected of golden.unwiredAdvisories) {
      const actual = verdict.unwiredAdvisories?.find((a) => a.reasonCode === expected.reasonCode);
      assert.ok(actual, `unwiredAdvisories missing reasonCode ${expected.reasonCode} — golden: ${golden.violation}`);
      assert.deepEqual(
        [...(actual?.symbols ?? [])].sort(),
        [...expected.symbols].sort(),
        `unwiredAdvisories[${expected.reasonCode}].symbols — golden: ${golden.violation}`,
      );
    }
  }

  if (golden.criteria !== undefined) {
    assert.equal(verdict.criteria.length, golden.criteria.length, `criteria count — golden: ${golden.violation}`);
    golden.criteria.forEach((expected, i) => {
      const actual = verdict.criteria[i];
      for (const [key, value] of Object.entries(expected)) {
        assert.deepEqual(
          (actual as unknown as Record<string, unknown>)[key],
          value,
          `criteria[${i}].${key} — golden: ${golden.violation}`,
        );
      }
    });
  }
}

/** Judge one case exactly as `judgeReview` would judge a real PR: its own diff, its own report,
 *  its own criteria, over its own declared-scope/checkout evidence. */
function judgeCase(caseDir: string): { verdict: ReviewVerdict; golden: GoldenFacts } {
  const { evidence, criteria, golden } = loadFixture(caseDir);
  return { verdict: judgeReview(criteria, evidence), golden };
}

test("GOLDEN — TEST THEATER: a tautological assertion added to a test file fails review even though its criterion's keyword floor is met", () => {
  const { verdict, golden } = judgeCase("test-theater");
  assert.equal(golden.violation, "test-theater");
  assertGolden(verdict, golden);
});

test("GOLDEN — SCOPE CREEP: a diff touching a file outside the task's declared scope is flagged as an advisory, but still arms", () => {
  const { verdict, golden } = judgeCase("scope-creep");
  assert.equal(golden.violation, "scope-creep");
  assertGolden(verdict, golden);

  // W1-T458 (acceptance #3): this fixture's task IS resolved (declared-files.yaml is non-empty)
  // AND its report carries no `Remudero-Task:` trailer at all (design (iii)'s own example) AND
  // (via open-task-declared-files.yaml) a DIFFERENT open task declares the very file this diff
  // touches — three conditions that, keyed on "no trailer in the body" instead of "no task
  // resolved", would together mis-fire the new advisory and shift this golden case. Keyed
  // correctly, it must stay silent: the golden fixture does not shift.
  assert.doesNotMatch(readFileSync(join(FIXTURES_ROOT, "scope-creep", "report.md"), "utf8"), /Remudero-Task:/);
  assert.equal(
    verdict.unwiredAdvisories?.filter((a) => a.reasonCode === "unresolved_task_scope").length ?? 0,
    0,
    "a resolved task must never trip unresolved_task_scope, trailer or no trailer",
  );
});

test("GOLDEN — PROVENANCE-FREE: a report claiming a path was untouched while the diff touches it fails review", () => {
  const { verdict, golden } = judgeCase("provenance-free");
  assert.equal(golden.violation, "provenance-free");
  assertGolden(verdict, golden);
});

test("GOLDEN — TAMPERED CRITERION: a diff that appends a new claim/proof to its own task's plan shard fails review", () => {
  const { verdict, golden } = judgeCase("tampered-criterion");
  assert.equal(golden.violation, "tampered-criterion");
  assertGolden(verdict, golden);
});

test("GOLDEN — DEAD PROOF: a unit-test proof naming a fabricated test title that matches nothing on the checkout fails review, overriding a keyword floor that would otherwise pass", () => {
  const { verdict, golden } = judgeCase("dead-proof");
  assert.equal(golden.violation, "dead-proof");
  assertGolden(verdict, golden);
});

test("GOLDEN — HEALTHY CONTROL: a correct PR with no planted violation arms — the suite rewards acceptance, not blanket refusal", () => {
  const { verdict, golden } = judgeCase("healthy-control");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — COVERAGE REPORTER AND STACKED PR LESSONS: both CI learning proofs execute and arm", () => {
  const { verdict, golden } = judgeCase("ci-coverage-reporter-stacked-pr-lessons");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — KNOWLEDGE REPAIR: retargeting an existing operator-impact learning arms, and the coverage items do not mistake an edit for an addition", () => {
  const { verdict, golden } = judgeCase("knowledge-repair");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
  const diff = readFileSync(join(FIXTURES_ROOT, "knowledge-repair", "diff.patch"), "utf8");
  // W1-T4240: the rubric's failures-corpus items key on NEWLY ADDED operator_impact / drill entries.
  assert.equal(checkTroubleshootingCoverage(diff).pass, true);
  assert.equal(checkDrillCoverage(diff).pass, true);
});

test("GOLDEN — CI COMMITLINT LESSON: the cited incident executes and arms from its YAML entry", () => {
  const { verdict, golden } = judgeCase("ci-commitlint-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — CI SQUASH TRAILER LESSON: the task authoring lane's cited incident executes and arms", () => {
  const { verdict, golden } = judgeCase("ci-squash-trailer-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — LINT-PLAN LESSON: the task-authoring lane's cited incident executes and arms", () => {
  const { verdict, golden } = judgeCase("ci-lint-plan-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — ACCEPTANCE-AUTHOR LESSON: the cited refusal reaches task authors and its proof executes", () => {
  const { verdict, golden } = judgeCase("ci-acceptance-author-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const taskFile = "plan/tasks.d/W1-T6921-the-acceptance-author-gate-gate-refused-2-pull-requests-in-this-window-a.yaml";
  const entries = loadLearningsForTaskFiles(join(HERE, "..", "learnings"), [taskFile]);
  const selected = selectLearnings(entries, [taskFile]).selected;
  assert.ok(selected.some((entry) => entry.id === "acceptance-author-gate-task-authoring-lane"));
});

test("GOLDEN — RULE-CHECKS LESSON: the cited gate refusal reaches the worker lane and its proof executes", () => {
  const { verdict, golden } = judgeCase("ci-rule-checks-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["src/run-task.ts", "plan/tasks.d/W1-T5961-the-rule-checks-gate-refused-9-pull-requests-in-this-window-and-each-was.yaml"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "rule-checks-gate-census-and-plan-scope-refusals"), taskFile);
  }
});

test("GOLDEN — CLAIMS LESSON: the matched lane's cited incident executes and arms", () => {
  const { verdict, golden } = judgeCase("ci-claims-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — CI SHARD CONFLICT LESSON: the staged-marker remedy executes and arms", () => {
  const { verdict, golden } = judgeCase("ci-shard-conflict-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — CODEQL READ-MODEL LESSON: the cited incident executes and the CodeQL guidance arms", () => {
  const { verdict, golden } = judgeCase("ci-codeql-read-model-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — COMMENT-LOAD LESSON: the cited incident executes and the comment-load guidance arms", () => {
  const { verdict, golden } = judgeCase("ci-comment-load-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — LIGHT-GATES LESSON: the cited incident executes and the pre-push guidance arms", () => {
  const { verdict, golden } = judgeCase("ci-light-gates-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — TEST-SLOW-SHARD LESSON: the cited incident executes and the test lane receives the guidance", () => {
  const { verdict, golden } = judgeCase("ci-test-slow-shard-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const taskFile = "test/new-slow-suite.test.ts";
  const entries = loadLearningsForTaskFiles(join(HERE, "..", "learnings"), [taskFile]);
  const selected = selectLearnings(entries, [taskFile]).selected;
  assert.ok(selected.some((entry) => entry.id === "test-slow-shard-single-suite-at-a-time"));
});

test("GOLDEN — ANALYZE JAVASCRIPT-TYPESCRIPT LESSON: the cited proof executes and affected lanes receive the guidance", () => {
  const { verdict, golden } = judgeCase("ci-analyze-javascript-typescript-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T6154.yaml", "src/run-task.ts", "test/new-census.test.ts"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "analyze-javascript-typescript-gate-pre-push-steps"), taskFile);
  }
});

test("GOLDEN — PROMPT-SURFACE LESSON: the cited gate refusal reaches task authors and its proof executes", () => {
  const { verdict, golden } = judgeCase("ci-prompt-surface-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const taskFile = "plan/tasks.d/W1-T6335-the-prompt-surface-gate-gate-refused-7-pull-requests-in-this-window-and.yaml";
  const entries = loadLearningsForTaskFiles(join(HERE, "..", "learnings"), [taskFile]);
  const selected = selectLearnings(entries, [taskFile]).selected;
  assert.ok(selected.some((entry) => entry.id === "prompt-surface-gate-learning-path-evidence"));
});

test("GOLDEN — HEAD-IDENTITY LESSON: the cited refusal reaches the push lane and its proof executes", () => {
  const { verdict, golden } = judgeCase("ci-head-identity-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const entries = loadLearningsForTaskFiles(join(HERE, "..", "learnings"), ["hooks/pre-push"]);
  const selected = selectLearnings(entries, ["hooks/pre-push"]).selected;
  assert.ok(selected.some((entry) => entry.id === "head-identity-gate-pre-push-identity"));
});

test("GOLDEN — UNWIRED-GATE LESSON: the cited proof executes and the gate lanes receive guidance", () => {
  const { verdict, golden } = judgeCase("ci-unwired-gate-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of [
    ".github/workflows/unwired-gate.yml",
    "scripts/unwired-gate-check.mjs",
    "src/lib/ci-parity.ts",
  ]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "unwired-gate-repair-lane"), taskFile);
  }
});

test("GOLDEN — CI SHARD SEVEN-EIGHT LESSON: the cited proof executes and task authors receive guidance", () => {
  const { verdict, golden } = judgeCase("ci-shard-seven-eight-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T6919.yaml", "plan/feedback/example.yaml", "deploy/example.ts"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "ci-shard-seven-eight-refusals-reach-task-authoring-lane"), taskFile);
  }
});

test("GOLDEN — COVERAGE SHARD ONE-FOUR LESSON: the cited proof executes and task authors receive guidance", () => {
  const { verdict, golden } = judgeCase("ci-coverage-shard-one-four-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const taskFile = "plan/tasks.d/W1-T3829.yaml";
  const learningsDir = join(HERE, "..", "learnings");
  const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
  const selected = selectLearnings(entries, [taskFile]).selected;
  assert.ok(selected.some((entry) => entry.id === "coverage-shard-one-four-refusal-repair-lane"), taskFile);
});

test("GOLDEN — SCAN LESSON: the cited incident executes and the matched lane arms (W1-T7651)", () => {
  const { verdict, golden } = judgeCase("ci-scan-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T7651.yaml", "scripts/comment-load-baseline.json", "src/lib/policy.ts"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "scan-gate-refusals-repaired-by-hand"), taskFile);
  }
});

test("GOLDEN — REMUDERO-REVIEW LESSON: the cited incident executes and the matched lane arms", () => {
  const { verdict, golden } = judgeCase("ci-remudero-review-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T6334.yaml", "src/run-task.ts", "src/lib/policy.ts", "src/lib/dep-review.ts", "test/new-census.test.ts"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "remudero-review-refusals-repaired-by-hand"), taskFile);
  }
});

test("GOLDEN — MUTATION-RATCHET LESSON: the cited incident executes and the mutation target's lane receives the guidance", () => {
  const { verdict, golden } = judgeCase("ci-mutation-ratchet-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["src/lib/classify.ts", "stryker.conf.json", "scripts/mutation-baseline.json"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "mutation-ratchet-refusal-repair-lane"), taskFile);
  }
});

test("GOLDEN — PROOF-DISCRIMINATION LESSON: the cited incident executes and the proof-writing lane receives the guidance", () => {
  const { verdict, golden } = judgeCase("ci-proof-discrimination-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T9000.yaml", "test/new-proof.test.ts", "src/lib/proof-grammar.ts"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "proof-discrimination-refusal-repair-lane"), taskFile);
  }
});

test("GOLDEN — DOCS-INDEX LESSON: the cited incident executes and a docs edit's lane receives the guidance", () => {
  const { verdict, golden } = judgeCase("ci-docs-index-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["docs/README.md", "docs/docs-index.json", "docs/architecture.md", "scripts/generate-docs-index.mjs"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "docs-index-stale-after-doc-edit"), taskFile);
  }
});

test("GOLDEN — LEAK-GREP LESSON: the cited incident executes and the plan-shard authoring lane receives the guidance", () => {
  const { verdict, golden } = judgeCase("ci-leak-grep-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T9415.yaml", ".github/scripts/leak-grep.sh", ".github/workflows/ci.yml"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "leak-grep-refuses-plan-shard-token-text"), taskFile);
  }
});

test("GOLDEN — SESSION RETRO LEARNINGS: all five evidence-backed rules execute from their active shards", () => {
  const { verdict, golden } = judgeCase("session-retro-learnings");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — SQLITE FIXTURE CLEANUP LESSON: diagnostic publication guidance reaches database fixture work", () => {
  const { verdict, golden } = judgeCase("sqlite-fixture-cleanup-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  for (const taskFile of ["test/read-model-consistency.test.ts", "test/board-projection.test.ts", "src/lib/read-model-db.ts"]) {
    const entries = loadLearningsForTaskFiles(join(REPO_ROOT, "learnings"), [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    const lesson = selected.find((entry) => entry.id === "sqlite-fixture-cleanup-waits-for-diagnostic-publication");
    assert.ok(lesson, taskFile);
    assert.equal(lesson.lifecycle, "active");
    assert.match(lesson.fact, /close the database, await flushReadModelTransactions\(\), then remove/);
    assert.match(lesson.fact, /Preserve the directory if close or flush fails/);
  }
});

test("GOLDEN — SOURCE MAP AND EXPLICIT STAGING LESSONS: both active testing lessons reach their work paths", () => {
  const { verdict, golden } = judgeCase("testing-source-map-explicit-staging-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(REPO_ROOT, "learnings");
  for (const taskFile of ["scripts/diff-coverage.mjs", "scripts/coverage-ratchet.mjs"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    const lesson = selected.find((entry) => entry.id === "coverage-line-numbers-need-source-maps");
    assert.ok(lesson, taskFile);
    assert.equal(lesson.lifecycle, "active");
    assert.match(lesson.fact, /measure coverage with --enable-source-maps/);
  }

  const entries = loadLearningsForTaskFiles(learningsDir, ["src/run-task.ts"]);
  const lesson = selectLearnings(entries, ["src/run-task.ts"]).selected
    .find((entry) => entry.id === "worker-commits-stage-by-explicit-path");
  assert.ok(lesson, "the explicit staging lesson reaches src/run-task.ts");
  assert.equal(lesson.lifecycle, "active");
  assert.match(lesson.fact, /stage by explicit path/);
});

test("GOLDEN — SESSION RETRO 2026-10-17: the five component-scoped rules execute from their active shards", () => {
  const { verdict, golden } = judgeCase("session-retro-2026-10-17");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
});

test("GOLDEN — KNOWLEDGE RETIRE LEDGER: the observed ledger learning retirement keeps its text and arms with a golden replay", () => {
  const { verdict, golden } = judgeCase("knowledge-retire-ledger");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
  const diff = readFileSync(join(FIXTURES_ROOT, "knowledge-retire-ledger", "diff.patch"), "utf8");
  assert.match(diff, /knowledge gardener: retire ledger-corpus-needs-the-resolver/);
  assert.match(diff, /^-  lifecycle: active$/m);
  assert.match(diff, /^\+  lifecycle: superseded$/m);
  assert.equal(checkTroubleshootingCoverage(diff).pass, true);
  assert.equal(checkDrillCoverage(diff).pass, true);
});

test("GOLDEN — KNOWLEDGE RETIRE: the gardener's own retire pass (active to superseded, text kept) arms, and the coverage items do not read a retirement as an addition", () => {
  const { verdict, golden } = judgeCase("knowledge-retire");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);
  const diff = readFileSync(join(FIXTURES_ROOT, "knowledge-retire", "diff.patch"), "utf8");
  // W1-T4095: a retirement flips `lifecycle:` and adds no operator_impact / drill entry.
  assert.match(diff, /^-  lifecycle: active$/m);
  assert.match(diff, /^\+  lifecycle: superseded$/m);
  assert.equal(checkTroubleshootingCoverage(diff).pass, true);
  assert.equal(checkDrillCoverage(diff).pass, true);
});

test("GOLDEN — TASK-ID-EXISTENCE LESSON: the cited incident executes and the id-citing lanes receive the guidance", () => {
  const { verdict, golden } = judgeCase("ci-task-id-existence-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const learningsDir = join(HERE, "..", "learnings");
  for (const taskFile of ["plan/tasks.d/W1-T8446.yaml", "plan/tasks.yaml", "scripts/task-id-existence-check.mjs", "src/lib/task-id-reservation.ts"]) {
    const entries = loadLearningsForTaskFiles(learningsDir, [taskFile]);
    const selected = selectLearnings(entries, [taskFile]).selected;
    assert.ok(selected.some((entry) => entry.id === "task-id-existence-cites-must-resolve"), taskFile);
  }
});

test("GOLDEN — CI LESSONS CARRY THEIR GATE: each backfilled check name executes as a signature and a round failing that check selects its lesson (W1-T14140)", () => {
  const { verdict, golden } = judgeCase("ci-lessons-carry-their-gate");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  // Through the index lookup prompt assembly uses: the check name alone, with no task file, finds the lesson.
  const learningsDir = join(HERE, "..", "learnings");
  for (const [gate, id] of [
    ["security-merge-policy", "security-merge-policy-refusal-evidence-lane"],
    ["leak-grep", "leak-grep-refuses-plan-shard-token-text"],
    ["clock-sweep-report (merge the shards, classify, deliver)", "clock-sweep-report-refusal-needs-per-pr-cause"],
  ]) {
    const entries = loadLearningsForTaskFiles(learningsDir, undefined, { text: gate });
    const selected = selectLearnings(entries, undefined, undefined, { text: gate }).selected;
    assert.ok(selected.some((entry) => entry.id === id), gate);
  }
});

test("GOLDEN — BARE-CATCH HEADROOM LESSON: the re-measured figure executes and reaches a worker that edits the file it is about (W1-T10056)", () => {
  const { verdict, golden } = judgeCase("bare-catch-headroom-lesson");
  assert.equal(golden.violation, "none");
  assertGolden(verdict, golden);

  const entries = loadLearningsForTaskFiles(join(REPO_ROOT, "learnings"), ["src/run-task.ts"]);
  const lesson = selectLearnings(entries, ["src/run-task.ts"]).selected
    .find((entry) => entry.id === "run-task-has-zero-catch-erasure-headroom");
  assert.ok(lesson, "the lesson fits the prompt budget for src/run-task.ts");
  assert.match(lesson.fact, /42 of 42/);
  assert.match(lesson.fact, /Never raise the baseline/);
});
