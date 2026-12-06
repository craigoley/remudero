import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { classifyReviewOutcome, reviewReplayLedgerFields, type ReviewReplayInput } from "#src/lib/review-outcome-class.js";
import {
  deriveReviewReplaySample, REVIEW_REPLAY_SAMPLE_PATH, reviewReplayGardenSpec, serializeReviewReplaySample,
} from "#src/lib/review-replay-sample.js";
import { withTempDir } from "#src/lib/tmp.js";

const posted: ReviewReplayInput = {
  stage: "semantic", plan_only: false, required_semantic: true, criteria_count: 1, risk_present: true,
  budget_present: true, untasked: false, head_task_resolved: true, own_task_record_missing: false,
  reviewer_outcome: "success", verdict_lines: ["REVIEW_VERDICT 1: PASS"],
};

function replayRow(input: ReviewReplayInput, ts = "2026-11-17T10:00:00Z") {
  return {
    ts, step: "review.replay_input",
    ...reviewReplayLedgerFields(input, classifyReviewOutcome(input), {
      pr_url: "https://github.com/acme/remudero/pull/1", head_sha: "a".repeat(40), reviewer_code_sha: "b".repeat(40),
    }),
  };
}

const recorded = replayRow(posted);
const oldCapture = deriveReviewReplaySample([recorded], { generatorRevision: "old-revision" });
const oldContent = serializeReviewReplaySample(oldCapture);
const currentCapture = deriveReviewReplaySample([recorded], { generatorRevision: "current-revision" });
const currentContent = serializeReviewReplaySample(currentCapture);

function garden(root: string) {
  return reviewReplayGardenSpec({
    repoRoot: root, stateDir: join(root, "state"), log: () => {},
    openWorkspace: () => { throw new Error("candidate inspection does not open a workspace"); },
  }, () => "current-revision");
}

test("W1-T13394 criterion 1: a replay capture with only header changes proposes no refresh", async (t) => {
  const headerCases = [
    ["window end", { window: { ...oldCapture.header.window, through: "2026-11-17T11:00:00Z" } }],
    ["generator revision", { generator_revision: "another-revision" }],
    ["unattributed counts", { legacy_unattributed: 1, recorded_unattributed: 2 }],
  ] as const;
  for (const [label, metadata] of headerCases) await t.test(label, async () => {
    await withTempDir("review-replay-header", (root) => {
      const path = join(root, REVIEW_REPLAY_SAMPLE_PATH);
      mkdirSync(dirname(path), { recursive: true });
      const regenerated = serializeReviewReplaySample({
        ...oldCapture, header: { ...oldCapture.header, ...metadata },
      });
      assert.notEqual(regenerated, oldContent);
      writeFileSync(path, oldContent);
      assert.deepEqual(garden(root).candidates(regenerated, () => 0), []);
      assert.equal(readFileSync(path, "utf8"), oldContent);
    });
  });
});

test("W1-T13394 criterion 2: changed evidence or a missing or invalid capture refreshes the full file", async (t) => {
  const additionalPosted = replayRow({
    ...posted, criteria_count: 2, verdict_lines: ["REVIEW_VERDICT 1: PASS", "REVIEW_VERDICT 2: PASS"],
  });
  const additionalWithheld = replayRow({ ...posted, verdict_lines: [] });
  const regenerate = (...rows: ReturnType<typeof replayRow>[]) => serializeReviewReplaySample(
    deriveReviewReplaySample(rows, { generatorRevision: "current-revision" }),
  );
  const captures = [
    { label: "new distinct input in the same class", committed: oldContent, regenerated: regenerate(recorded, additionalPosted) },
    { label: "changed row with the same input", committed: oldContent,
      regenerated: regenerate(replayRow(posted, "2026-11-17T11:00:00Z")) },
    { label: "new outcome class", committed: oldContent, regenerated: regenerate(recorded, additionalWithheld) },
    { label: "missing capture", committed: undefined, regenerated: currentContent, reason: /^committed review capture is missing$/ },
    { label: "malformed capture", committed: "{torn\n", regenerated: currentContent, reason: /^invalid committed review capture: .+/ },
    { label: "capture with a mismatching digest",
      committed: oldContent.replace(oldCapture.header.digest, "0".repeat(64)), regenerated: currentContent,
      reason: /^invalid committed review capture: review replay header digest mismatch$/ },
  ];
  for (const { label, committed, regenerated, reason = /^new recorded review inputs$/ } of captures) await t.test(label, async () => {
    await withTempDir("review-replay-change", (root) => {
      const path = join(root, REVIEW_REPLAY_SAMPLE_PATH);
      if (committed !== undefined) {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, committed);
      }
      const spec = garden(root);
      const actions = spec.candidates(regenerated, () => 0);
      assert.equal(actions.length, 1);
      assert.match(actions[0]!.reason, reason);
      const change = spec.apply({
        root, dispose: () => {}, land: () => { throw new Error("the test does not publish"); },
      }, { actions, acting: ["refresh"] }, {});
      assert.deepEqual(change?.paths, [REVIEW_REPLAY_SAMPLE_PATH]);
      assert.equal(readFileSync(path, "utf8"), regenerated);
      assert.deepEqual(spec.candidates(regenerated, () => 0), []);
    });
  });
});
