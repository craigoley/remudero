import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { priorRoundHold } from "#src/lib/fix-progress-judge.js";

// W1-T15900: a NEEDS_SCOPE ruling waits on an amendment, but an amendment cannot grant scope the task's
// files already grant. Such a round's own scope check says so in the ledger, and its ruling holds nothing.
const TASK = "W1-T15900";
const RUN = "W1-T15900-fix-run";
const HEAD = "d".repeat(40);
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const DECLARED = "tests/unit/progress.test.ts";
const UNDECLARED = "src/lib/elsewhere.ts";
type Row = Record<string, unknown>;

const facts = { taskId: TASK, headSha: HEAD, contractRevision: "contract-A" };
const dispatch = (roundId: string, msAgo: number): Row =>
  ({ step: "fix.dispatch", task_id: TASK, run_id: RUN, round_id: roundId, head_sha: HEAD, ts: at(msAgo) });
const done = (roundId: string, msAgo: number, subtype: string): Row => ({ step: "fix.done", task_id: TASK, run_id: RUN,
  round_id: roundId, head_sha: HEAD, fix_outcome: "NEEDS_SCOPE", subtype, contract_revision: "contract-A", ts: at(msAgo) });
// The rows fix.ts writes when catalog main and the round's contract already declare every path the ruling asked for.
const alreadyDeclared = (roundId: string, msAgo: number, paths: string[]): Row[] => [
  dispatch(roundId, msAgo + 20_000),
  { step: "fix.scope_amendment", task_id: TASK, run_id: RUN, round_id: roundId, head_sha: HEAD, pr_number: 15900,
    paths, record_commit: "main-commit", catalog: "ops", outcome: "already-declared", ts: at(msAgo + 1_000) },
  done(roundId, msAgo, "scope_already_declared"),
];
// The rows of a scope-needed round whose amendment writer answered with a refusal.
const scopeNeeded = (roundId: string, msAgo: number, asked: string[], refusal: Row): Row[] => [
  dispatch(roundId, msAgo + 20_000),
  { step: "fix.scope_needed", task_id: TASK, run_id: RUN, paths: asked, head_sha: HEAD, ts: at(msAgo + 3_000) },
  { step: "fix.scope_amendment", task_id: TASK, run_id: RUN, head_sha: HEAD, pr_number: 15900, outcome: "refused",
    kind: "refused", ts: at(msAgo + 2_000), ...refusal },
  done(roundId, msAgo, "commit_refused"),
];

describe("test/fix-lane/a-needs-scope-ruling-for-declared-paths-holds-nothing.test.ts", () => {
  test("a NEEDS_SCOPE ruling for declared paths holds nothing", () => {
    assert.equal(priorRoundHold(alreadyDeclared("R1", 30_000, [DECLARED]), facts), undefined,
      "the round found every asked path already declared at catalog main and in its own contract");
    const writerRefused = scopeNeeded("R1", 30_000, [DECLARED],
      { reason: "already-declared", detail: "all requested paths are already in files", paths: [DECLARED] });
    assert.equal(priorRoundHold(writerRefused, facts), undefined,
      "the amendment writer refused the whole ask because the task's files already hold every path");
    // A later strike at the same head that rules on declared paths again releases on its own rows.
    const restruck = [...scopeNeeded("R1", 90_000, [UNDECLARED], { reason: "path-not-changed", paths: [UNDECLARED] }),
      ...alreadyDeclared("R2", 30_000, [DECLARED])];
    assert.equal(priorRoundHold(restruck, facts), undefined, "an earlier round's undeclared ask is that round's, not this one's");
  });

  test("a NEEDS_SCOPE ruling naming an undeclared path still holds", () => {
    const refused = scopeNeeded("R1", 30_000, [UNDECLARED], { reason: "path-not-changed", paths: [UNDECLARED] });
    assert.equal(priorRoundHold(refused, facts)?.hold, "NEEDS_SCOPE", "no row of the round says the path is declared");
    const partly = scopeNeeded("R1", 30_000, [DECLARED, UNDECLARED],
      { reason: "already-declared", paths: [DECLARED], dropped_paths: [UNDECLARED] });
    assert.equal(priorRoundHold(partly, facts)?.hold, "NEEDS_SCOPE",
      "the writer refused only the touched path; the dropped one was never shown declared");
    const droppedOnly = partly.filter(row => row.step !== "fix.scope_needed");
    assert.equal(priorRoundHold(droppedOnly, facts)?.hold, "NEEDS_SCOPE",
      "a path the writer was never asked for keeps the ruling standing on its own row");
    const earlierDeclared = [...alreadyDeclared("R1", 90_000, [DECLARED]),
      ...scopeNeeded("R2", 30_000, [UNDECLARED], { reason: "path-not-changed", paths: [UNDECLARED] })];
    const hold = priorRoundHold(earlierDeclared, facts);
    assert.equal(hold?.hold, "NEEDS_SCOPE", "an earlier strike's declared answer cannot release a later undeclared ruling");
    assert.equal(hold?.since, at(30_000));
    const otherTask = alreadyDeclared("R1", 30_000, [DECLARED]).map(row => row.step === "fix.scope_amendment"
      ? { ...row, round_id: "R-other", run_id: "another-run" } : row);
    assert.equal(priorRoundHold(otherTask, facts)?.hold, "NEEDS_SCOPE", "another round's declared answer releases nothing");
  });
});
