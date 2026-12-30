import assert from "node:assert/strict";
import { test } from "node:test";
import { routeReviewFindingNextActions, findingNextActionStates } from "#src/lib/review-finding-routes.js";
import type { FindingCapture } from "#src/lib/review-findings.js";
import { mineFollowups, buildGather, renderGather } from "#src/lib/retro.js";
import { pruneCarriedRows } from "#src/lib/ledger-carry.js";
import { retainedStepEnd } from "#src/lib/ledger.js";
import { promptFrom, task, prUrl, headSha } from "#test/helpers/review-finding-fix-prompt.js";

const id = "b".repeat(64);
const lineage = "d".repeat(64);
const ctx = { taskId: task.id, prUrl, headSha, decisionDigest: "decision" };
function capture(severity: "low" | "medium" | "high" = "medium"): FindingCapture {
  return { state: "captured", verifiedCount: 1, invalidCount: 0, droppedCount: 0, findings: [{
    id, lineageKey: lineage, criterion: 3, category: "wiring", severity,
    mechanism: "producer never reaches consumer", remedy: "connect the producer",
    anchor: { path: "src/changed.ts", line: 17, kind: "changed", status: "verified", evidenceDigest: "c".repeat(64) },
  }] };
}
const verdict = (met: boolean) => ({ criteria: [{ met: true }, { met: true }, { met }] });
const routed = (met = true) => routeReviewFindingNextActions(capture(), verdict(met), ctx, []).map(row => ({ step: "review.finding_routed", ...row }));
const receipt = () => ({ step: "review.finding", task_id: task.id, pr_url: prUrl, head_sha: headSha,
  review_decision_digest: ctx.decisionDigest, finding_id: id, lineage_key: lineage, criterion_index: 3,
  category: "wiring", severity: "medium", capture_state: "verified", mechanism: capture().findings[0]!.mechanism,
  remedy: "connect the producer", anchor: capture().findings[0]!.anchor });

test("W1-T11888: routed findings leave the live log only after a recorded merge", () => {
  const rows = routed().map(json => ({ step: json.step, json }));
  const terminal = (state: string) => ({ step: "pr.terminal", json: { step: "pr.terminal", pr_url: prUrl, state } });
  assert.equal(retainedStepEnd("review.finding_routed"), "merge");
  assert.deepEqual(pruneCarriedRows(rows), rows);
  assert.ok(pruneCarriedRows([...rows, terminal("closed")]).includes(rows[0]!));
  assert.ok(!pruneCarriedRows([...rows, terminal("merged")]).includes(rows[0]!));
  assert.equal(mineFollowups(rows.map(row => row.json)).candidates.length, 1);
});

test("W1-T11888: an unmet-criterion finding reaches the same-PR fix prompt with its id and lineage once", async () => {
  const rows = routed(false);
  assert.equal(rows[0]!.route, "same-pr-fix");
  assert.deepEqual(routeReviewFindingNextActions(capture(), verdict(false), ctx, rows), []);
  const prompt = await promptFrom([receipt(), receipt(), ...rows], false);
  for (const identity of [prUrl, headSha, id, lineage, "src/changed.ts:17", "connect the producer"]) assert.ok(prompt.includes(identity), identity);
  assert.equal(prompt.split(`finding ${id}`).length - 1, 1);
});

test("W1-T11888: a met-criterion finding becomes one evidence-linked follow-up candidate", async () => {
  const rows = routed();
  const first = mineFollowups([...rows, ...rows]);
  assert.equal(first.candidates.length, 1);
  const candidate = first.candidates[0]!;
  assert.equal(candidate.type, "task");
  assert.equal(candidate.entryId, `finding:${id}`);
  for (const evidence of [prUrl, headSha, id, "src/changed.ts:17", "producer never reaches consumer"]) assert.ok(candidate.text.includes(evidence));
  assert.equal(mineFollowups([...rows, ...first.harvestLines]).candidates.length, 0);
  assert.equal(mineFollowups(rows, [candidate.text]).deduped.length, 1);
  assert.ok(!(await promptFrom([receipt(), ...rows], false)).includes("connect the producer"));
});

test("W1-T11888: a passed review routes its verified findings to follow-up at every severity", () => {
  for (const severity of ["low", "medium", "high"] as const) {
    for (const state of ["pass", "fail"]) {
      const decision = { ...verdict(true), state };
      const rows = routeReviewFindingNextActions(capture(severity), decision, ctx, []).map(row => ({ step: "review.finding_routed", ...row }));
      assert.equal(rows[0]!.route, "follow-up");
      assert.equal(mineFollowups(rows).candidates.length, 1);
    }
  }
});

test("W1-T11888: the source PR stays owner until a linked task lands on origin/main", () => {
  const rows = routed();
  const pending = findingNextActionStates(rows, [{ id: "unrelated", origin: prUrl }])[0]!;
  assert.equal(pending.state, "follow-up-pending");
  assert.equal(pending.task_id, task.id);
  assert.equal(pending.pr_url, prUrl);
  const origins = [{ id: "W1-T999", origin: `followup:finding:${id}` }];
  const linked = findingNextActionStates(rows, origins)[0]!;
  assert.equal(linked.state, "follow-up-linked");
  assert.equal(linked.linkedTaskId, "W1-T999");
  assert.equal(linked.task_id, task.id);
  const gather = buildGather({ ledgerNdjson: "", learningsMd: "", followupLedgerNdjson: rows.map(row => JSON.stringify(row)).join("\n"), planOrigins: origins });
  assert.equal(gather.findingNextActions?.[0]?.state, "follow-up-linked");
  const rendered = renderGather(gather);
  assert.ok(rendered.includes(`Finding ${id}: follow-up-linked W1-T999; owner ${task.id} ${prUrl}`));
});

test("W1-T11888: stale, unverified, contradictory or unreadable evidence stays UNKNOWN with an owner and next action", async () => {
  const unsupported = capture(); unsupported.findings[0]!.anchor.status = "unsupported";
  const malformed = capture(); malformed.findings[0]!.criterion = 0;
  const partial = capture(); partial.state = "partial";
  const unavailable = capture(); unavailable.state = "unavailable";
  const variants = [
    routeReviewFindingNextActions(unsupported, verdict(false), ctx, []),
    routeReviewFindingNextActions(malformed, verdict(false), ctx, []),
    routeReviewFindingNextActions(partial, verdict(false), ctx, []),
    routeReviewFindingNextActions(unavailable, verdict(false), ctx, []),
    routeReviewFindingNextActions(capture(), null, ctx, []),
    routeReviewFindingNextActions(capture(), { ...verdict(false), cannotEvaluate: true }, ctx, []),
    routeReviewFindingNextActions(capture(), { criteria: [] }, ctx, []),
    routeReviewFindingNextActions(capture(), verdict(false), ctx, routed()),
  ];
  for (const routes of variants) {
    const rows = routes.map(row => ({ step: "review.finding_routed", ...row }));
    assert.equal(rows[0]!.route, "unknown");
    assert.equal(rows[0]!.task_id, task.id);
    assert.equal(rows[0]!.pr_url, prUrl);
    assert.ok(rows[0]!.next_action);
    const gather = buildGather({ ledgerNdjson: "", learningsMd: "", followupLedgerNdjson: rows.map(row => JSON.stringify(row)).join("\n") });
    assert.ok(renderGather(gather).includes(`Finding ${id}: unknown; owner ${task.id} ${prUrl}; next: ${rows[0]!.next_action}`));
    assert.equal(mineFollowups(rows).candidates.length, 0);
    const prompt = await promptFrom([receipt(), ...rows], false);
    assert.ok(!prompt.includes("connect the producer"));
  }
  const contradictory = variants.at(-1)!;
  assert.equal(contradictory[0]!.reason, "contradictory");
  assert.deepEqual(routeReviewFindingNextActions(capture(), verdict(false), ctx, [...routed(), ...contradictory]), []);
  assert.equal(mineFollowups([...routed(), ...contradictory.map(row => ({ step: "review.finding_routed", ...row }))]).candidates.length, 0);
  const stale = await promptFrom([receipt()], false, "e".repeat(40));
  assert.ok(!stale.includes("connect the producer"));
});

test("W1-T11888: routing changes no verdict, status, arm, merge or task file and ignores severity", () => {
  const input = capture(); const decision = verdict(true); const prior = routed();
  const before = JSON.stringify({ input, decision, prior, ctx });
  routeReviewFindingNextActions(input, decision, ctx, prior);
  assert.equal(JSON.stringify({ input, decision, prior, ctx }), before);
  const expected = routeReviewFindingNextActions(capture("low"), decision, ctx, []);
  for (const severity of ["medium", "high"] as const) assert.deepEqual(routeReviewFindingNextActions(capture(severity), decision, ctx, []), expected);
  assert.deepEqual(routeReviewFindingNextActions({ ...capture(), findings: [], state: "zero" }, decision, ctx, []), []);
});
