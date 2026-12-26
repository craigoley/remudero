// W1-T15717. A parked verify:human task's ask read as READY while the task's own depends_on had not merged, so the
// operator was offered a release that dispatch would then hold.
import assert from "node:assert/strict";
import { test } from "node:test";
import { anchorFingerprint, classifyProposal, type DraftedCandidate, type Proposal, type ReadinessContext } from "#src/lib/inbox.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";

const ID = "W1-T9950";
const DEP = "W1-T9951";
const SECOND = "W1-T9952";
const RETIRED = "W1-T9953";

const ASKS = [`verify-human:${ID}`, `machine-judge:${ID}`];
const ask = (id: string): Proposal => ({ id, summary: "A high-risk release still needs human verification", evidenceAnchors: [] });
const releaseDraft = (proposalId: string): DraftedCandidate =>
  ({ proposalId, releaseTaskId: ID, fragmentYaml: "", stampLine: "", anchorFingerprint: anchorFingerprint([]) });

const record = (id: string, fields: string) => `
- id: ${id}
  title: "A record ${id}"
  repo: remudero
  type: implement
  attempts: 0
  ${fields}
`;

function context(merged: string[], extra: Partial<ReadinessContext> = {}): ReadinessContext {
  const plan = loadPlanFromYaml([
    record(ID, `depends_on: [${DEP}, ${SECOND}, ${RETIRED}]\n  verify: human\n  status: queued`),
    record(DEP, "depends_on: []\n  verify: auto\n  status: queued"),
    record(SECOND, "depends_on: []\n  verify: auto\n  status: queued"),
    record(RETIRED, "depends_on: []\n  verify: auto\n  status: blocked\n  retirement: retired"),
  ].join(""), "parked-dependency-fixture");
  return { plan, isMerged: (t) => merged.includes(t.id), grepAnchorTrue: () => true, openProposalIds: new Set(),
    isRatified: () => false, isReleasedHumanTask: () => false, ...extra };
}

/** Both release surfaces of each parked ask: no draft (the approve path) and a RELEASE draft. */
const surfaces = ASKS.flatMap((id) => [
  { name: `${id} without a draft`, id, draft: undefined },
  { name: `${id} with a RELEASE draft`, id, draft: releaseDraft(id) },
]);

test("a parked task with an unmerged dependency is not READY to release", () => {
  for (const { name, id, draft } of surfaces) {
    const result = classifyProposal(ask(id), draft, context([SECOND]));
    assert.equal(result.state, "not_ready", name);
    assert.equal(result.releaseTaskId, undefined, name);
    assert.deepEqual(result.reasons, [{ predicate: "deps_merged", detail: `dep-unmet: ${ID}->${DEP} not merged` }], name);

    const both = classifyProposal(ask(id), draft, context([]));
    assert.deepEqual(both.reasons.map((r) => r.detail), [`dep-unmet: ${ID}->${DEP}, ${ID}->${SECOND} not merged`], name);

    const absent = context([DEP, SECOND]);
    absent.plan.byId.delete(DEP);
    assert.deepEqual(classifyProposal(ask(id), draft, absent).reasons.map((r) => r.detail), [`dep-unmet: ${ID}->${DEP} not merged`], name);
  }
});

test("an unreadable dependency of a parked task is not reported as unmerged", () => {
  const depsUnobservable = (taskId: string) => (taskId === DEP ? "rate_limit" as const : undefined);
  for (const { name, id, draft } of surfaces) {
    const only = classifyProposal(ask(id), draft, context([SECOND], { depsUnobservable }));
    assert.equal(only.state, "not_ready", name);
    assert.deepEqual(only.reasons.map((r) => r.predicate), ["deps_observable"], name);
    assert.match(only.reasons[0].detail, new RegExp(`^deps-unobservable: ${DEP} \\(rate_limit\\)`), name);

    const mixed = classifyProposal(ask(id), draft, context([], { depsUnobservable }));
    assert.deepEqual(mixed.reasons.map((r) => r.predicate), ["deps_merged", "deps_observable"], name);
    assert.equal(mixed.reasons[0].detail, `dep-unmet: ${ID}->${SECOND} not merged`, name);
  }
});

test("a parked task whose dependencies are all merged is still READY to release", () => {
  for (const id of ASKS) {
    const proposal = ask(id);
    // RETIRED is never merged: a retired dependency counts as satisfied.
    assert.deepEqual(classifyProposal(proposal, undefined, context([DEP, SECOND])),
      { proposalId: id, state: "ready", reasons: [], releaseTaskId: ID, proposal }, id);
    assert.equal(classifyProposal(proposal, undefined, context([DEP])).state, "not_ready", `${id}: contrast`);
  }
});

test("a RELEASE draft for a parked task whose dependencies are all merged is still READY", () => {
  for (const id of ASKS) {
    const proposal = ask(id);
    assert.deepEqual(classifyProposal(proposal, releaseDraft(id), context([DEP, SECOND])),
      { proposalId: id, state: "ready", reasons: [], releaseTaskId: ID, proposal }, id);
    assert.equal(classifyProposal(proposal, releaseDraft(id), context([DEP])).state, "not_ready", `${id}: contrast`);
  }
});
