/**
 * W1-T16226 — A STALLED PULL REQUEST WHOSE HELD FOLLOW-UP OVERLAPS ITS OWN FILES IS CLOSED AND REBUILT.
 *
 * OBSERVED on wreckterra #63 (WRECK-T21), 2026-12-03 09:13Z to 12-06 13:41Z: the stall took the split-follow-up remedy
 * and filed held follow-up W1-T15938. Every later pass reused it and dispatched no round, and W1-T15938 never dispatched
 * either: it declared the files #63 changes, so dispatch saw #63 as its open sibling build. Neither side could move.
 * A split whose held follow-up would declare a path the pull request changes is not taken; the pull request is closed
 * and rebuilt as a held task. A follow-up apart from the pull request is split and reused as before.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { actOnParkedPr, PARKED_PR_REMEDY_STEP, remedyStalledCriterion, type HeldFollowUp, type ParkedPrContext,
  type ParkedPrDecision, type ParkedPrFacts, type ParkedPrHost, type ParkedPrRemedy, type ParkedPrSubject } from "#src/lib/parked-pr-remedy.js";

type Row = { step: string } & Record<string, unknown>;
type TaskFileInput = Parameters<ParkedPrHost["landTaskFiles"]>[0][number];

const TASK = "W1-T16226-FIXTURE";
const PR = 63;
const PR_URL = `https://github.com/o/wreckterra/pull/${PR}`;
const HEAD = "63a5bed".padEnd(40, "0");
const CLAIMS = ["the difficulty step holds", "the moved criterion needs an operator answer", "the styles hold"];
const SHARD_REL = `catalog/tasks.d/${TASK}-a-fixture-task.yaml`;
const TASK_FILES = ["src/App.tsx", "src/sim/difficulty.ts", "tests/unit/difficulty-step.test.tsx"];
const SHARD = [`- id: ${TASK}`, "  title: \"A fixture task\"", "  repo: wreckterra", "  files:", ...TASK_FILES.map(f => `    - ${f}`),
  "  status: queued", "  attempts: 0", "  acceptance:",
  ...CLAIMS.flatMap(c => [`    - claim: "${c}"`, `      proof: "grep: ${c} in src/App.tsx"`]), "  rationale: |", "    WHY: a fixture.", ""].join("\n");
const HELD: HeldFollowUp = { id: "W1-T15938", title: "A fixture task (held follow-up)", depends_on: [TASK], claims: [CLAIMS[1]!], parentId: TASK };

/** A remedy host: the task file above, the pull request's changed paths, and the held follow-ups on the plan. */
function host(opts: { prFiles?: readonly string[] | Error; held?: readonly HeldFollowUp[] } = {}) {
  const landed: TaskFileInput[][] = [];
  const closed: string[] = [];
  const prFilesRead: string[] = [];
  let next = 99000;
  const h: ParkedPrHost = {
    readTaskShard: async (id) => id === TASK
      ? { outcome: "read", shard: { relPath: SHARD_REL, text: SHARD }, target: { owner: "o", repo: "wreckterra", checkoutDir: "/unused" } }
      : { outcome: "refused", reason: "task-absent" },
    reserveTaskId: () => `W1-T${++next}`,
    landTaskFiles: async (files) => { landed.push([...files]); return { prUrl: "https://github.com/o/wreckterra/pull/900", staged: files.map(f => f.relPath) }; },
    closePr: async (prUrl) => { closed.push(prUrl); },
    readHeldFollowUps: () => opts.held ?? [],
    ...(opts.prFiles === undefined ? {} : {
      readPrFiles: async (prUrl: string) => {
        prFilesRead.push(prUrl);
        if (opts.prFiles instanceof Error) throw opts.prFiles;
        return opts.prFiles!;
      },
    }),
  };
  return { h, landed, closed, prFilesRead };
}

const subject: ParkedPrSubject = { prNumber: PR, prUrl: PR_URL, headSha: HEAD, taskId: TASK,
  unmetCriteria: [{ claim: CLAIMS[1]!, reason: "the review fails it" }] };
const input = { claim: CLAIMS[1]!, needsInput: true, ladderSpent: true };
const facts: ParkedPrFacts = { unmetCriteria: [input], redChecks: [], isPlanFiling: false, taskCriteria: CLAIMS.length };
const split: ParkedPrDecision = { remedy: "split-follow-up", inputCriteria: [input],
  reason: "1 of the task's 3 criteria need operator input; they move to a held follow-up task and the pull request merges on the rest" };

function context(rows: Row[]): ParkedPrContext {
  return { runId: "t16226", ledgerTaskId: TASK, nowIso: "2026-12-06T13:41:00.000Z", cause: "stall:review:x",
    text: "the review still fails the moved criterion", append: (row) => { rows.push(row); } };
}

const remedyRows = (rows: readonly Row[]) => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP);
const heldTitle = (files: readonly TaskFileInput[]) => /title: (.*)/.exec(files.find(f => f.newFile === true)!.content)?.[1] ?? "";

test("W1-T16226 criterion 1: a split follow-up that overlaps its parent pull request closes and rebuilds it", async () => {
  // A new split: the follow-up would declare src/App.tsx and src/sim/difficulty.ts, which the pull request changes.
  {
    const rows: Row[] = [];
    const remedy = host({ prFiles: ["src/App.tsx", "src/sim/difficulty.ts", "src/styles.css"] });
    const outcome = await actOnParkedPr(subject, split, facts, rows, remedy.h, context(rows));
    assert.equal(outcome.remedy, "close-and-rebuild");
    assert.deepEqual(remedy.closed, [PR_URL], "the pull request is closed");
    assert.equal(remedy.landed.length, 1);
    assert.match(heldTitle(remedy.landed[0]!), /\(held rebuild\)/, "the held task is a rebuild, not a follow-up");
    const [row] = remedyRows(rows);
    assert.equal(row?.remedy, "close-and-rebuild");
    assert.equal(row?.outcome, "taken");
    assert.equal(row?.closed, true);
    assert.match(String(row?.reason), /src\/App\.tsx, src\/sim\/difficulty\.ts/, "the row names the overlapping paths");
    assert.match(String(row?.reason), /W1-T16226/);
    assert.deepEqual(remedy.prFilesRead, [PR_URL]);
  }
  // A later PR revision can introduce overlap after a successful disjoint split. Its split row is not a rebuild result.
  {
    const rows: Row[] = [];
    const firstRemedy = host({ prFiles: ["README.md"] });
    const first = await actOnParkedPr(subject, split, facts, rows, firstRemedy.h, context(rows));
    assert.equal(first.remedy, "split-follow-up");
    assert.equal(firstRemedy.landed.length, 1);
    const earlierSplit = remedyRows(rows).find(r => r.remedy === "split-follow-up" && r.outcome === "taken");
    assert.equal(typeof earlierSplit?.held_task_id, "string", "the first pass leaves its successful split row in the ledger");

    const revisedSubject = { ...subject, headSha: "updated-63a5bed".padEnd(40, "0") };
    const revisedRemedy = host({ prFiles: ["src/App.tsx"] });
    const revised = await actOnParkedPr(revisedSubject, split, facts, rows, revisedRemedy.h, context(rows));
    assert.equal(revised.remedy, "close-and-rebuild");
    assert.deepEqual(revisedRemedy.closed, [PR_URL], "an earlier split cannot stand in for closing the revised PR");
    assert.equal(revisedRemedy.landed.length, 1, "the overlapping revision files a rebuild");
    assert.match(heldTitle(revisedRemedy.landed[0]!), /\(held rebuild\)/);
    assert.ok(remedyRows(rows).some(r => r.remedy === "split-follow-up" && r.outcome === "taken"));
    assert.ok(remedyRows(rows).some(r => r.remedy === "close-and-rebuild" && r.closed === true));
  }
  // Wreckterra #63's shape: the held follow-up is already on the plan, and the stall remedy would reuse it every pass.
  {
    const rows: Row[] = [];
    const remedy = host({ prFiles: TASK_FILES, held: [HELD] });
    const outcome = await remedyStalledCriterion(subject, `review:${CLAIMS[1]}`, "the review still fails it", rows, remedy.h,
      { runId: "t16226", ledgerTaskId: TASK, nowIso: "2026-12-06T13:41:00.000Z", append: (row) => { rows.push(row); } });
    assert.equal(outcome.remedy, "close-and-rebuild");
    assert.notEqual(outcome.heldTaskId, HELD.id, "the held follow-up is not reused");
    assert.deepEqual(remedy.closed, [PR_URL]);
    assert.ok(remedyRows(rows).every(r => r.remedy === "close-and-rebuild" && r.reused !== true), "no row reuses the split");
  }
});

test("W1-T16226 criterion 2: a split follow-up apart from its parent pull request is still reused", async () => {
  const apart = ["src/styles.css", "README.md"];
  // Filed: the pull request changes none of the follow-up's paths, so the split is taken as before.
  {
    const rows: Row[] = [];
    const remedy = host({ prFiles: apart });
    const outcome = await actOnParkedPr(subject, split, facts, rows, remedy.h, context(rows));
    assert.equal(outcome.remedy, "split-follow-up");
    assert.deepEqual(remedy.closed, [], "nothing is closed");
    assert.match(heldTitle(remedy.landed[0]!), /\(held follow-up\)/);
  }
  // Reused: the held follow-up on the plan carries the criterion.
  {
    const rows: Row[] = [];
    const remedy = host({ prFiles: apart, held: [HELD] });
    const outcome = await actOnParkedPr(subject, split, facts, rows, remedy.h, context(rows));
    assert.equal(outcome.remedy, "split-follow-up");
    assert.equal(outcome.heldTaskId, HELD.id);
    assert.match(outcome.reason, /this pass reuses it \(W1-T13944\)/);
    assert.deepEqual(remedy.closed, []);
    assert.equal(remedy.landed.length, 0);
  }
});

test("W1-T16226: with the pull request's paths unknown, a split is taken exactly as before", async () => {
  for (const prFiles of [undefined, new Error("gh: the diff could not be read")]) {
    const rows: Row[] = [];
    const remedy = host({ ...(prFiles === undefined ? {} : { prFiles }), held: [HELD] });
    const outcome = await actOnParkedPr(subject, split, facts, rows, remedy.h, context(rows));
    assert.equal(outcome.remedy, "split-follow-up", `${String(prFiles)}: the split is reused as before`);
    assert.equal(outcome.heldTaskId, HELD.id);
    assert.deepEqual(remedy.closed, []);
  }
  // A task file that cannot be read declares no path, so there is nothing to overlap.
  const rows: Row[] = [];
  const remedy = host({ prFiles: TASK_FILES });
  const unknownTask = { ...subject, taskId: "W1-T0-ABSENT" };
  const outcome = await actOnParkedPr(unknownTask, split, facts, rows, remedy.h, context(rows));
  assert.equal(outcome.remedy, "split-follow-up");
  assert.deepEqual(remedy.prFilesRead, [], "no path of the pull request is read for a task with no readable file");
  // A task file read that throws is no evidence of overlap: the split's own read fails too and records its refusal.
  const thrown: Row[] = [];
  const broken = host({ prFiles: TASK_FILES });
  broken.h.readTaskShard = async () => { throw new Error("the ops checkout cannot be read"); };
  const refused = await actOnParkedPr(subject, split, facts, thrown, broken.h, context(thrown));
  assert.equal(refused.remedy, "split-follow-up");
  assert.match(String(refused.error), /the ops checkout cannot be read/);
  assert.deepEqual(broken.closed, []);
  assert.deepEqual(remedyRows(thrown).map(r => [r.remedy, r.outcome]), [["split-follow-up", "refused"]]);
});

test("W1-T16226: an overlapping split with close-and-rebuild already spent takes the ladder's next remedy", async () => {
  const rows: Row[] = [];
  const remedy = host({ prFiles: TASK_FILES });
  const spent: ParkedPrRemedy[] = ["close-and-rebuild"];
  const outcome = await actOnParkedPr(subject, split, facts, rows, remedy.h, context(rows), spent);
  assert.equal(outcome.remedy, "fix-on-pr", "the ladder moves past the split and the spent rebuild");
  assert.deepEqual(remedy.closed, []);
  assert.equal(remedy.landed.length, 0);
  // With fix-on-pr spent too, no remedy is left: the person is asked, and nothing is split or closed.
  const asked: Row[] = [];
  const last = host({ prFiles: TASK_FILES });
  const none = await actOnParkedPr(subject, split, facts, asked, last.h, context(asked), ["close-and-rebuild", "fix-on-pr"]);
  assert.equal(none.remedy, "fix-on-pr");
  assert.match(none.reason, /no remedy is left/);
  assert.deepEqual(last.closed, []);
  assert.equal(last.landed.length, 0);
});
