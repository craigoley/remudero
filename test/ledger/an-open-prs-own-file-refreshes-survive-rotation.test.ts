import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { test } from "node:test";
import * as carry from "#src/lib/ledger-carry.js";
import { DECISION_RELEVANT_LEDGER_STEPS, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import { ownFilesRefreshCounts } from "#src/lib/plan-pr-merge-safety.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

type Row = Record<string, unknown>;
const PR = "https://github.com/example/repo/pull/42";
const OTHER_PR = "https://github.com/example/repo/pull/43";
const producers = [
  { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "overlap" },
  { step: "sweep.update_branch.updated", own_files_overlap: true },
  { step: "sweep.update_branch.updated", update_reason: "distance-overlap" },
];
const refresh = (producer: Row, head: string, prUrl = PR): Row => ({
  run_id: "refresh", task_id: "SWEEP", ...producer, pr_url: prUrl,
  ...(producer.step === "automerge.direct_merge_updated" ? { prior_head_sha: head } : { head_sha: head }),
});
const noise = (): Row[] => Array.from({ length: 100 }, (_, i) => ({ step: "ci.polling", i, detail: "x".repeat(200) }));

function rotate(path: string): Row[] {
  assert.equal(rotateLedger(path, { ceilingBytes: statSync(path).size - 1, smoothingWindowMs: 0 }).rotated, true);
  const rows = readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  assert.ok(!rows.some((row) => row.step === "ledger.rotation_shed"), "the byte backstop does not mask the carry rules");
  return rows;
}

test("an open PR's own-file refreshes survive rotation behind more than the step's newest 200 rows", async (t) => {
  for (const producer of producers) {
    await t.test(JSON.stringify(producer), (t) => {
      const receipts = ["first", "second", "third", "third"].map((head) => refresh(producer, head));
      const later = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 25 }, (_, i) => refresh(producer, `later-${i}`, OTHER_PR));
      const ordinary = later.map((row, i) => ({ ...row, own_files_cause: "baseline", own_files_overlap: false,
        update_reason: "distance-baseline", marker: i }));
      const fixture = writeLedger([...receipts, ...later, ...ordinary, ...noise()], { scope: t });
      const before = ownFilesRefreshCounts([...receipts, ...later]);
      assert.equal(before.get(PR), 3, "repeated receipts for one replaced head count once");
      assert.equal(before.get(OTHER_PR), later.length, "an open PR can have more than 200 receipts of its own");
      for (let pass = 0; pass < 2; pass++) {
        const live = rotate(fixture.path);
        assert.deepEqual(ownFilesRefreshCounts(live), before, "both old and high-volume open PR histories stay live");
        assert.deepEqual(live.filter((row) => typeof row.marker === "number").map((row) => row.marker),
          ordinary.slice(-MAX_RETAINED_LINES_PER_STEP).map((row) => row.marker), "other refresh rows keep the newest-N cap");
        assert.equal(live.filter((row) => row.pr_url === PR).length, receipts.length, "every receipt survives, including duplicates");
        fixture.append(noise());
      }
    });
  }
});

test("a merged or closed PR's own-file refreshes leave the live file at rotation", async (t) => {
  const terminalFacts: Row[] = [
    { step: "verdict.merged" }, { step: "verdict", verdict: "merged" },
    { step: "pr.terminal", state: "merged" }, { step: "pr.terminal", state: "closed" },
  ];
  for (const fact of terminalFacts) {
    await t.test(JSON.stringify(fact), (t) => {
      const before = producers.map((producer) => refresh(producer, "before-close"));
      const after = producers.map((producer) => refresh(producer, "after-reopen"));
      const open = producers.map((producer) => refresh(producer, "still-open", OTHER_PR));
      const fixture = writeLedger([
        ...before, { ...fact, pr_url: PR }, ...after, ...open,
        { step: "pr.terminal", state: "closed", pr_url: "https://github.com/another/repo/pull/43" }, ...noise(),
      ], { scope: t });
      const live = rotate(fixture.path);
      assert.deepEqual(live.filter((row) => row.pr_url === PR && row.step !== fact.step),
        fact.state === "closed" ? after : [], "a close covers earlier rows; a merge covers all rows");
      assert.deepEqual(live.filter((row) => row.pr_url === OTHER_PR), open, "the terminal fact is scoped to its repository and PR");
      assert.equal(ownFilesRefreshCounts(live).get(PR), fact.state === "closed" ? 1 : undefined);
    });
  }
});

test("the direct-merge refresh and clean-status merge steps are decision-relevant", (t) => {
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("automerge.direct_merge_updated"));
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("automerge.clean_status_direct_merge"));
  assert.ok(carry.OPEN_PR_RECEIPT_STEPS.size >= 2, "the receipt registry includes both own-file refresh producers");
  for (const step of carry.OPEN_PR_RECEIPT_STEPS.keys()) {
    assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(step), `${step} is retained before the cap pass`);
  }
  for (const producer of producers) {
    const row = refresh(producer, "head");
    assert.ok(carry.OPEN_PR_RECEIPT_STEPS.get(producer.step)?.(row));
    assert.ok(carry.isOwnFileRefreshRow(row));
    assert.equal(carry.isOwnFileRefreshRow({ ...row, pr_url: undefined }), false);
    assert.ok(carry.isOpenPrReceiptRow(row));
    assert.equal(carry.isOpenPrReceiptRow({ ...row, pr_url: undefined }), false, "an unkeyed row is not a PR receipt");
    assert.equal(carry.isOpenPrReceiptRow({ ...row, pr_url: 42 }), false);
  }
  const rows = [
    { step: "automerge.direct_merge_updated", reason: "plan_pr_behind" },
    { step: "automerge.direct_merge_updated", reason: "main_changed_own_files", own_files_cause: "baseline" },
    { step: "automerge.direct_merge_updated", reason: "ratchet_collision" },
    { step: "sweep.update_branch.attempted", own_files_overlap: true },
    { step: "sweep.update_branch.updated", update_reason: "distance-unread" },
  ].map((row) => refresh(row, "excluded"));
  for (const row of rows) {
    assert.equal(carry.isOwnFileRefreshRow(row), false);
    assert.equal(carry.isOpenPrReceiptRow(row), false);
  }
  assert.equal(ownFilesRefreshCounts(rows).size, 0, "unrelated refreshes do not spend the own-file budget");
  const unkeyed = Array.from({ length: MAX_RETAINED_LINES_PER_STEP + 25 }, (_, marker) => ({
    ...refresh(producers[1]!, "head"), pr_url: undefined, marker,
  }));
  const fixture = writeLedger([...unkeyed, { step: "automerge.clean_status_direct_merge", pr_url: PR }, ...noise()], { scope: t });
  const live = rotate(fixture.path);
  assert.deepEqual(live.filter((row) => typeof row.marker === "number").map((row) => row.marker),
    unkeyed.slice(-MAX_RETAINED_LINES_PER_STEP).map((row) => row.marker), "missing PR identity does not bypass the cap");
  assert.equal(live.filter((row) => row.step === "automerge.clean_status_direct_merge").length, 1);
});
