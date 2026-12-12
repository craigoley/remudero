// W1-T15703: a research follow-up that only asks to locate one task record is answered by the task lookup
// (findTaskInCatalogs, src/lib/task-lookup.ts) and is never minted as a proposal.
//
// OBSERVED: the architect harvested "Locate the W1-T14882 record in the ops catalog to recover its design and
// acceptance criteria." from W1-T14882's run and ratified it as this very task. The ops catalog holds about thirty
// such "Locate the W1-T<n> record" tasks; each would spend a build on a lookup the harness already answers.
// routeFollowupsToRegistry had five refusal arms and none of them asked whether a follow-up was only a lookup.

import assert from "node:assert/strict";
import { test } from "node:test";
import { routeFollowupsToRegistry, type FollowupCandidate, type FollowupHarvest } from "#src/lib/retro.js";
import type { Proposal } from "#src/lib/inbox.js";

function fakeRegistry() {
  let state: Proposal[] = [];
  let calls = 0;
  return {
    calls: () => calls,
    state: () => state,
    updateRegistry: (_path: string, update: (current: Proposal[]) => Proposal[] | null) => {
      calls += 1;
      const next = update(state);
      if (next !== null) state = next;
      return next;
    },
  };
}

let entry = 0;
function candidate(text: string, overrides: Partial<FollowupCandidate> = {}): FollowupCandidate {
  entry += 1;
  return { entryId: `W1-T15703-fixture:${entry}`, type: "research", text, runId: "run-fixture", taskId: "W1-T15000", ...overrides };
}

function route(candidates: FollowupCandidate[]) {
  const registry = fakeRegistry();
  const harvest: FollowupHarvest = { candidates, deduped: [], harvestLines: [] };
  const outcomes = routeFollowupsToRegistry(harvest, { registryPath: "/nonexistent/registry.json", updateRegistry: registry.updateRegistry });
  return { outcomes, registry };
}

// The occasioning follow-up, verbatim, and three more locate-only shapes the ops catalog holds as filed tasks.
const OCCASIONING = candidate("Locate the W1-T14882 record in the ops catalog to recover its design and acceptance criteria.",
  { taskId: "W1-T14882" });
const LOCATE_ONLY = [
  OCCASIONING,
  candidate("Locate W1-T13526's task YAML in the ops catalog and report its acceptance criteria"),
  candidate("Locate the W1-T14882 task YAML file in the ops catalog"),
  candidate("Locate the W1-T13459 task record in git history and record where it lives and what its acceptance criteria are"),
  candidate("Locate the missing W1-T14651 task record or establish that it has not landed"),
];

test("W1-T15703 criterion 1: a locate-only research follow-up is declined by the record-lookup arm and never minted as a proposal", () => {
  const { outcomes, registry } = route(LOCATE_ONLY);
  assert.equal(outcomes.length, LOCATE_ONLY.length);
  for (const outcome of outcomes) {
    assert.equal(outcome.routed, false, outcome.candidate.text);
    assert.equal(outcome.routed === false && outcome.arm, "record-lookup", outcome.candidate.text);
  }
  assert.equal(registry.calls(), 0, "a lookup is never written to the proposal registry");
  assert.deepEqual(registry.state(), []);
});

test("W1-T15703 criterion 2: the record-lookup decline reason carries the task id and no record content", () => {
  const { outcomes } = route([OCCASIONING]);
  const [outcome] = outcomes;
  assert.ok(outcome && outcome.routed === false);
  assert.deepEqual(Object.keys(outcome).sort(), ["arm", "candidate", "reason", "routed"], "no field beyond the decline itself");
  assert.equal(outcome.candidate, OCCASIONING, "the candidate is the harvested one, unchanged");
  assert.match(outcome.reason, /\bW1-T14882\b/);
  assert.match(outcome.reason, /src\/lib\/task-lookup\.ts/);
  assert.ok(!outcome.reason.includes(OCCASIONING.text), "the reason does not copy the follow-up's prose");
  assert.doesNotMatch(outcome.reason, /design and acceptance criteria/);
});

test("W1-T15703 criterion 3: a locate ask with a second action verb or a second task id still routes to the registry", () => {
  const routed = [
    candidate("Locate the W1-T13459 and W1-T13446 task records and report their acceptance criteria"),
    candidate("Locate the W1-T13459 task record and fix its acceptance proof"),
    candidate("Locate the W1-T13459 task record and implement it"),
    candidate("Locate the W1-T13459 task record and investigate why its acceptance proof fails"),
    candidate("Locate the W1-T13459 task record and file a follow-up about its missing proof"),
    candidate("Locate the W1-T13446 task record, or confirm it was never landed, and name the re-land path"),
  ];
  // Positive control in the same batch: the single-id, locate-only twin of these asks is declined, so the routing
  // above is the second id or second verb at work, not an arm that never fires.
  const twin = candidate("Locate the W1-T13459 task record and report its acceptance criteria");
  const { outcomes, registry } = route([...routed, twin]);
  const byText = new Map(outcomes.map((o) => [o.candidate.text, o.routed ? "routed" : o.arm]));
  assert.deepEqual(routed.map((c) => byText.get(c.text)), routed.map(() => "routed"));
  assert.equal(byText.get(twin.text), "record-lookup");
  assert.equal(registry.calls(), 1);
  assert.equal(registry.state().length, routed.length);
});

test("W1-T15703 criterion 4: a research follow-up with no locate-only shape still routes to the registry as before", () => {
  const plain = candidate("Measure how long the sweep holds a PR between its green checks and its review");
  const noId = candidate("Locate the serve views worker spawn and lifecycle code in views.ts, read-plane.worker.ts and worker-heaps.ts");
  const noRecord = candidate("Locate where W1-T14000's helper is called from the daemon loop");
  const action = candidate("Locate the W1-T13459 task record", { type: "action" });
  const settled = candidate("Change W1-T13459's status: from queued to merged in its shard");
  const selfAsk = candidate("implement W1-T15000 now that its record is located", { taskId: "W1-T15000" });
  // Both dispatch-only and locate-shaped: the earlier dispatch-only arm still answers it, so arm order is unchanged.
  const dispatchFirst = candidate("Locate the W1-T15000 task record and hand it off", { taskId: "W1-T15000" });
  // Positive control: a locate-only ask in the same batch is declined by the new arm, which therefore runs here.
  const control = candidate("Locate the W1-T14651 task record in the ops catalog");
  const { outcomes, registry } = route([plain, noId, noRecord, action, settled, selfAsk, dispatchFirst, control]);
  const byText = new Map(outcomes.map((o) => [o.candidate.text, o.routed ? "routed" : o.arm]));
  assert.equal(byText.get(plain.text), "routed");
  assert.equal(byText.get(noId.text), "routed");
  assert.equal(byText.get(noRecord.text), "routed");
  assert.equal(byText.get(action.text), "type-not-plan-shaped");
  assert.equal(byText.get(settled.text), "settled-question");
  assert.equal(byText.get(selfAsk.text), "self-referential");
  assert.equal(byText.get(dispatchFirst.text), "dispatch-only");
  assert.equal(byText.get(control.text), "record-lookup");
  assert.equal(registry.calls(), 1);
  assert.deepEqual(registry.state().map((p) => p.summary.includes(plain.text) || p.summary.includes(noId.text) || p.summary.includes(noRecord.text)),
    [true, true, true]);
});
