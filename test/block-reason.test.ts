import assert from "node:assert/strict";
import { test } from "node:test";
import { INITIAL_RETRY_STATE, MAX_STRIKES, MAX_TRANSIENT_RETRIES, type RetryState } from "../src/lib/classify.js";
import { loadPlanFromYaml, type Plan } from "../src/lib/plan.js";
import * as blockReason from "#src/lib/block-reason.js";

const { reasonAboutBlock } = blockReason;

// A -> B -> C (chain); D independent (no dependents at all, no dependencies).
const YAML = `
- id: A
  title: a
  repo: remudero
  type: implement
  depends_on: []
  status: queued
- id: B
  title: b
  repo: remudero
  type: implement
  depends_on: [A]
  status: queued
- id: C
  title: c
  repo: remudero
  type: implement
  depends_on: [B]
  status: queued
- id: D
  title: d
  repo: remudero
  type: implement
  depends_on: []
  status: queued
`;

function plan(): Plan {
  return loadPlanFromYaml(YAML, "fixture");
}

test("W1-T19657 criterion 1: verdictFailureClass is private to block-reason", () => {
  assert.equal("verdictFailureClass" in blockReason, false);
});

test("W1-T19657 criterion 2: reasonAboutBlock preserves verdict dispositions", () => {
  const fixture = plan();
  assert.deepEqual(reasonAboutBlock(fixture, "A", "blocked_transient", INITIAL_RETRY_STATE), {
    kind: "retry_transient",
    state: { ...INITIAL_RETRY_STATE, transientRetries: 1 },
  });
  assert.deepEqual(reasonAboutBlock(fixture, "A", "task_already_merged", INITIAL_RETRY_STATE), {
    kind: "already_merged",
  });

  const verdicts = [
    "blocked",
    "blocked_ci",
    "blocked_review",
    "blocked_budget",
    "blocked_containment",
    "blocked_isolation",
    "blocked_inflight",
    "blocked_git_fetch",
    "blocked_illformed",
    "no_pr",
    "pr_attribution_failed",
    "failed",
  ] as const;
  for (const verdict of verdicts) {
    assert.deepEqual(reasonAboutBlock(fixture, "A", verdict, INITIAL_RETRY_STATE), {
      kind: "genuine_blocker",
      dependents: ["B", "C"],
    }, verdict);
  }
});

test("reasonAboutBlock: awaiting_merge is a non-failure disposition, not a strike or retry", () => {
  const disposition = reasonAboutBlock(plan(), "A", "awaiting_merge", INITIAL_RETRY_STATE);
  assert.deepEqual(disposition, { kind: "awaiting_merge" });
});

test("reasonAboutBlock: a freshness hand-off waits on its PR without a strike or retry", () => {
  const disposition = reasonAboutBlock(plan(), "A", "handed_off", INITIAL_RETRY_STATE);
  assert.deepEqual(disposition, { kind: "awaiting_merge" });
});

test("reasonAboutBlock: a task_already_merged verdict is terminal despite a dependent", () => {
  const plan = loadPlanFromYaml([
    "- id: A",
    "  title: a",
    "  repo: remudero",
    "  type: implement",
    "  depends_on: []",
    "- id: B",
    "  title: b",
    "  repo: remudero",
    "  type: implement",
    "  depends_on: [A]", // B transitively depends on A -- would be a genuine_blocker for any real failure verdict
    "",
  ].join("\n"), "fixture");
  const disposition = reasonAboutBlock(plan, "A", "task_already_merged", INITIAL_RETRY_STATE);
  assert.equal(disposition.kind, "already_merged");
});

// ── acceptance #1: TRANSIENT retries, no strike ─────────────────────────────

test("reasonAboutBlock: a first blocked_transient retries (no strike), bumping transientRetries", () => {
  const d = reasonAboutBlock(plan(), "D", "blocked_transient", INITIAL_RETRY_STATE);
  assert.equal(d.kind, "retry_transient");
  if (d.kind === "retry_transient") {
    assert.equal(d.state.transientRetries, 1);
    assert.equal(d.state.strikes, 0, "a transient never touches strikes");
  }
});

test("reasonAboutBlock: transient retries are BOUNDED — exhausting MAX_TRANSIENT_RETRIES falls through to DAG classification", () => {
  let state: RetryState = INITIAL_RETRY_STATE;
  for (let i = 0; i < MAX_TRANSIENT_RETRIES; i++) {
    const d = reasonAboutBlock(plan(), "D", "blocked_transient", state);
    assert.equal(d.kind, "retry_transient", `attempt ${i + 1}/${MAX_TRANSIENT_RETRIES}`);
    if (d.kind === "retry_transient") state = d.state;
  }
  // One more blocked_transient exhausts the bound — no longer safe to assume
  // transience, so it reclassifies via the DAG (D is a leaf: independent).
  const exhausted = reasonAboutBlock(plan(), "D", "blocked_transient", state);
  assert.equal(exhausted.kind, "independent_failure");
});

// ── acceptance #3: INDEPENDENT-FAILURE — a self-contained failure (zero
// transitive dependents) skips ONLY itself, never the rest of the plan ─────

test("reasonAboutBlock: a strike on a task with ZERO transitive dependents is INDEPENDENT-FAILURE", () => {
  const d = reasonAboutBlock(plan(), "D", "blocked_review", INITIAL_RETRY_STATE);
  assert.deepEqual(d, { kind: "independent_failure", dependents: [] });
});

test("reasonAboutBlock: a strike on C (a leaf of the chain, nothing depends on IT) is also INDEPENDENT-FAILURE", () => {
  const d = reasonAboutBlock(plan(), "C", "blocked_ci", INITIAL_RETRY_STATE);
  assert.deepEqual(d, { kind: "independent_failure", dependents: [] });
});

// ── acceptance #2: GENUINE BLOCKER — one or more transitive dependents ─────
// never silently skipped.

test("reasonAboutBlock: an UNFIXABLE strike on B (C transitively needs it) is GENUINE BLOCKER, naming C", () => {
  const d = reasonAboutBlock(plan(), "B", "blocked_budget", INITIAL_RETRY_STATE);
  assert.deepEqual(d, { kind: "genuine_blocker", dependents: ["C"] });
});

test("reasonAboutBlock: a strike on A (both B and C transitively need it) names BOTH dependents, sorted", () => {
  const d = reasonAboutBlock(plan(), "A", "failed", INITIAL_RETRY_STATE);
  assert.deepEqual(d, { kind: "genuine_blocker", dependents: ["B", "C"] });
});

test("reasonAboutBlock: a red check or a failed review with dependents is a genuine blocker, whose pull request the sweep repairs", () => {
  for (const verdict of ["blocked_ci", "blocked_review"] as const) {
    assert.deepEqual(reasonAboutBlock(plan(), "B", verdict, INITIAL_RETRY_STATE), { kind: "genuine_blocker", dependents: ["C"] });
  }
});
