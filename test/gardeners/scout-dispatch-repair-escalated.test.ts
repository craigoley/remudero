import assert from "node:assert/strict";
import { test } from "node:test";
import { handleDispatchRefusal } from "#src/cli/commands/run-task-verb.js";
import { preDispatchContractRevision, terminalPreDispatchRefusalRevisions } from "#src/lib/dispatch-repair.js";
import { runnableCandidates } from "#src/lib/drain.js";
import type { Task } from "#src/lib/plan.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const task: Task = {
  id: "W1-T19884", title: "repair dispatch fixture", type: "implement", repo: "remudero",
  status: "queued", verify: "auto", risk: "low", attempts: 0, depends_on: [],
};

test("W1-T19884: dispatch.repair.escalated no longer recurs", (t) => {
  const state = ownedFixtureDir(t, "stale-dispatch-proof").dir;
  const rows: unknown[] = [];
  let escalated = 0;
  const candidates = (record: Task) => {
    const held = terminalPreDispatchRefusalRevisions(state);
    return runnableCandidates({ tasks: [record], byId: new Map([[record.id, record]]) }, () => false, 1, {
      isTerminalPreDispatchRefusalHeld: (candidate) => held.get(candidate.id) === preDispatchContractRevision(candidate),
    });
  };
  assert.deepEqual(candidates(task), [task]);
  const staleProof = [{ check: "proof-grep-already-true", message: "proof already passes on main" }];
  const first = handleDispatchRefusal(task, staleProof, state,
    () => { rows.push({ step: "dispatch.repair.dispatched" }); },
    () => { escalated++; return "https://example.com/issues/stale-proof"; },
    (step, fields) => rows.push({ step, ...fields }),
  );
  assert.equal(first?.kind, "dispatch_repair");
  assert.equal(handleDispatchRefusal(task, staleProof, state,
    () => assert.fail("a stale proof gets only one repair lane"),
    () => { escalated++; return "https://example.com/issues/stale-proof"; },
    (step, fields) => rows.push({ step, ...fields }),
  )?.kind, "escalate");
  assert.equal(handleDispatchRefusal(task, staleProof, state,
    () => assert.fail("a terminal stale proof cannot dispatch twice"),
    () => assert.fail("a terminal stale proof cannot escalate twice"),
    (step, fields) => rows.push({ step, ...fields }),
  )?.kind, "held");
  assert.equal(escalated, 1);
  assert.deepEqual(rows, [{ step: "dispatch.repair.dispatched" }, {
    step: "dispatch.repair.escalated", taskId: task.id,
    verdict: "[proof-grep-already-true] proof already passes on main", attempts: 2,
    issue_url: "https://example.com/issues/stale-proof",
  }]);
  assert.deepEqual(candidates(task), []);
  const amended = { ...task, acceptance: [{ claim: "amended", proof: "grep: new message in src/example.ts" }] };
  assert.deepEqual(candidates(amended), [amended]);
});

test("W1-T19884: the symptom is still recorded when its failure occurs", (t) => {
  const state = ownedFixtureDir(t, "repeated-dispatch-refusal").dir;
  const rows: unknown[] = [];
  const issueUrl = "https://example.com/issues/42";
  let dispatched = 0;
  let escalated = 0;
  const refuse = () => handleDispatchRefusal(task, [{ check: "proof-dialect", message: "missing dialect" }], state,
    () => { dispatched++; },
    () => { escalated++; return issueUrl; },
    (step, fields) => rows.push({ step, ...fields }),
  );
  assert.equal(refuse()?.kind, "dispatch_repair");
  assert.equal(refuse()?.kind, "escalate");
  assert.equal(refuse()?.kind, "held");
  assert.equal(dispatched, 1);
  assert.equal(escalated, 1);
  assert.deepEqual(rows, [{
    step: "dispatch.repair.escalated", taskId: task.id, verdict: "[proof-dialect] missing dialect",
    attempts: 2, issue_url: issueUrl,
  }]);
});
