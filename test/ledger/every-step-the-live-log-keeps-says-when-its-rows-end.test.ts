import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  AGE_SHED_LEDGER_STEPS, DECISION_RELEVANT_LEDGER_STEPS, ledgerCarriedPrefixPath, retainedStepEnd, rotateLedger,
} from "#src/lib/ledger.js";
import { carriedStepEnd, COUNT_ENDED_STEPS, LATEST_ROW_LEDGER_STEPS, MERGED_PR_SPENT_STEPS, OPEN_PR_RECEIPT_STEPS } from "#src/lib/ledger-carry.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/** How many steps the list held when it was made. */
const FROZEN_AT = 339;
const frozen = (JSON.parse(readFileSync(join(REPO_ROOT, "scripts/carried-step-ends-baseline.json"), "utf8")) as { steps: string[] }).steps;

/** The carried steps that say nothing about their end and are not on the frozen list. */
const undeclared = (steps: Iterable<string>): string[] =>
  [...steps].filter((step) => retainedStepEnd(step) === undefined && !frozen.includes(step));

test("W1-T19726: a new carried step without an end is named", () => {
  assert.deepEqual(undeclared(DECISION_RELEVANT_LEDGER_STEPS), [],
    "say when the rows end: MERGED_PR_SPENT_STEPS, LATEST_ROW_LEDGER_STEPS, OPEN_PR_RECEIPT_STEPS or COUNT_ENDED_STEPS " +
    "(ledger-carry.ts), or AGE_SHED_LEDGER_STEPS (ledger.ts); do not add it to scripts/carried-step-ends-baseline.json");
  assert.deepEqual(undeclared([...DECISION_RELEVANT_LEDGER_STEPS, "review.a_new_step"]), ["review.a_new_step"]);
});

test("W1-T19726: the list of older steps without an end only shrinks", () => {
  assert.ok(frozen.length <= FROZEN_AT, `${frozen.length} steps on a list that held ${FROZEN_AT}`);
  assert.equal(new Set(frozen).size, frozen.length);
  for (const step of frozen) {
    assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step} is no longer carried: take it off the list`);
    assert.equal(retainedStepEnd(step), undefined, `${step} has an end now: take it off the list`);
  }
});

test("W1-T19726: each kind of end is told apart", () => {
  assert.equal(retainedStepEnd("review.replay_input"), "merge");
  assert.equal(retainedStepEnd("sweep.disposed"), "merge");
  assert.equal(retainedStepEnd("automerge.direct_merge_updated"), "merge");
  assert.equal(retainedStepEnd("main.health.observed"), "newer_row");
  assert.equal(retainedStepEnd("inbox.draft_account"), "age");
  assert.equal(retainedStepEnd("daemon.boot"), "age");
  assert.equal(retainedStepEnd("escalation.issue_opened"), undefined);
  for (const [step, why] of COUNT_ENDED_STEPS) {
    assert.equal(carriedStepEnd(step, () => false), "count", `${step} has another end: take it out of COUNT_ENDED_STEPS`);
    assert.ok(why.trim().length > 20, `${step}: say why no merge, newer row or age may end its rows`);
  }
});

test("W1-T19726: a rotation says how many bytes it keeps for each kind of end", async (t) => {
  const path = join(ownedFixtureDir(t, "carried-step-ends").dir, "ledger.ndjson");
  const now = new Date();
  const row = (step: string, extra: object): string => JSON.stringify({ ts: now.toISOString(), step, ...extra }) + "\n";
  const pull = { pr_number: 7, pr_url: "https://github.com/o/r/pull/7" };
  const kept = {
    merge: row("review.replay_input", pull),
    newer_row: row("main.health.observed", { sha: "a" }),
    age: row("inbox.draft_account", { cost_usd: 1 }),
    undeclared: row("escalation.issue_opened", { issue: 3 }),
  };
  writeFileSync(path, Object.values(kept).join("") + row("noise.no_reader", { pad: "x".repeat(4000) }));
  assert.equal(rotateLedger(path, { ceilingBytes: 2048 }).rotated, true);
  const core = (JSON.parse(readFileSync(ledgerCarriedPrefixPath(path), "utf8")) as { core: { bytes_by_end: Record<string, number> } }).core;
  assert.deepEqual(core.bytes_by_end, Object.fromEntries(Object.entries(kept).map(([end, line]) => [end, line.length])));
});

test("W1-T19726 guard: the sets that end rows are the ones a rotation uses", () => {
  for (const steps of [MERGED_PR_SPENT_STEPS, LATEST_ROW_LEDGER_STEPS, OPEN_PR_RECEIPT_STEPS, AGE_SHED_LEDGER_STEPS]) {
    for (const step of steps.keys()) assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step} is carried`);
  }
});
