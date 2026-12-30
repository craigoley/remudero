import assert from "node:assert/strict";
import { test } from "node:test";
import { reviewerRegressionEscalation, type ReviewerIncident } from "#src/lib/reviewer-health.js";

const incident: ReviewerIncident = {
  id: "reviewer-regression-aaaaaaaaaaaa", openedAt: "2026-12-03T00:00:00.000Z",
  regressedSha: "a".repeat(40), regressedSeq: 2, bootHeadSha: null, lastHealthySha: "c".repeat(40),
  offending: { sha: "b".repeat(40), subject: "fix(review): a merge (#100)", pr: 100, reason: "touches src/lib/review.ts" },
  signature: ["head-task-metadata-unavailable"],
  evidence: { sha: "a".repeat(40), state: "regressed", reason: null, k: 3, n: 3, baseline: { k: 0, n: 500 },
    interval: { lower: 0.2, upper: 1 }, baselineInterval: { lower: 0, upper: 0.01 }, z: 4.36 },
  revertRefused: { reason: "git revert did not apply cleanly on origin/main", paths: ["src/lib/review.ts"] },
};
const conflict = { reason: "the revert does not apply cleanly on origin/main", paths: ["src/lib/review.ts"] };

test("W1-T14405 criterion 1: a conflict offers only self-close and false alarm, with no revert PR in option details", () => {
  for (const paths of [conflict.paths, []]) {
    const escalation = reviewerRegressionEscalation(incident, { ...conflict, paths });
    assert.deepEqual(escalation.options.map((option) => option.label), ["Let the incident close itself", "Close as a false alarm"]);
    for (const option of escalation.options) assert.doesNotMatch(option.detail, /revert PR/i);
    assert.equal(escalation.options[1]!.detail,
      "Close this issue; the detector keeps measuring and closes the incident itself once the reviewer reads healthy.");
  }
});

test("W1-T14405 criterion 2: a conflict still recommends the offered self-close option", () => {
  const escalation = reviewerRegressionEscalation(incident, conflict);
  assert.equal(escalation.recommendation, "Let the incident close itself");
  const recommended = escalation.options.find((option) => option.label === escalation.recommendation);
  assert.ok(recommended);
  assert.match(recommended.detail, /incident and this issue close on the next evaluation/);
  assert.match(recommended.detail, /not regressed on its own run \(W1-T13393\)/);
});

test("W1-T14405 criterion 3: invariant:a-buildable-heal-keeps-its-escalation — no conflict preserves origin/main exactly", () => {
  // Captured from origin/main c5301191c41429f91c2546068b89d89a98a8fbf2 before the change.
  for (const pr of [100, null]) {
    const buildable = { ...incident, offending: { ...incident.offending!, pr } };
    assert.deepEqual(reviewerRegressionEscalation(buildable), {
      class: "BLOCKED",
      taskId: "reviewer-regression-aaaaaaaaaaaa",
      summary: "Reviewer regression: reviewer code aaaaaaaaaaaa departed from its own history",
      detail: [
        "Reviewer code aaaaaaaaaaaa ended 3 of 3 code-PR reviews not posted though the reviewer ran or setup refused it (exact [20.0%, 100.0%] at the family tail, z=4.36), against 0 of 500 for the reviewer code before it ([0.0%, 1.0%]).",
        "Failure signature: head-task-metadata-unavailable.",
        "Boot head at onset: unknown; last healthy reviewer code: cccccccccccc.",
        "Offending merge: bbbbbbbbbbbb fix(review): a merge (#100) (touches src/lib/review.ts).",
        "",
        "Reviews now run from origin/main with the offending merge reverted on top (W1-T228 reads that tree fresh), and a revert PR goes through ordinary CI, review and branch protection.",
      ].join("\n"),
      options: [
        { label: "Let the revert PR merge", detail: "Its review runs on the healed tree; the incident closes once the reviewer's outcomes return to baseline.", kind: { type: "operator-only" } },
        { label: "Heal with a fix PR", detail: `Record the fix PR as \`operatorHeal\` in state/reviewer-health.json (reviewerHealCommand) to review from origin/main merged with it instead of the revert${pr === null ? "" : " of #100"}.`, kind: { type: "operator-only" } },
        { label: "Close as a false alarm", detail: "Close this issue and the revert PR; the detector keeps measuring and closes the incident itself once the reviewer reads healthy.", kind: { type: "operator-only" } },
      ],
      recommendation: "Let the revert PR merge",
      headDedup: "independent",
      consequence: "Reviews keep running from the healed tree until the incident closes; nothing merges without review.",
    });
  }
});
