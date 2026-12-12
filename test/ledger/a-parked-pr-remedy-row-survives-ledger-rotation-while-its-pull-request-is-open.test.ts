import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { test } from "node:test";
import { DECISION_RELEVANT_LEDGER_STEPS, MAX_RETAINED_LINES_PER_STEP, rotateLedger } from "#src/lib/ledger.js";
import {
  openEscalationRelease, PARKED_PR_REMEDY_STEP, standDownHoldCause, standDownHoldRemedied, takeParkedPrRemedy,
  type ParkedPrHost,
} from "#src/lib/parked-pr-remedy.js";
import { readLedgerLines } from "#src/lib/status.js";

const HEAD = "a".repeat(40);
const SITE = "rung.needs_design";

type Row = Record<string, unknown>;

const remedy = (pr: number, extra: Row = {}): Row => ({
  run_id: "r", task_id: `T${pr}`, step: PARKED_PR_REMEDY_STEP, pr_number: pr, head_sha: HEAD,
  cause: standDownHoldCause(SITE), remedy: "fix-on-pr", outcome: "taken", text: "held", ...extra,
});
const terminal = (pr: number, state: "merged" | "closed"): Row => ({
  step: "pr.terminal", task_id: "SWEEP", pr_url: `https://github.com/example/repo/pull/${pr}`, pr_number: pr, state,
});
const noise = (n: number): Row[] => Array.from({ length: n }, (_, i) => ({ step: "ci.polling", run_id: `noise-${i}`, detail: "x".repeat(80) }));

async function withLedger(rows: Row[], run: (path: string, dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-parked-remedy-rotation-"));
  try {
    const path = join(dir, "ledger.ndjson");
    writeFileSync(path, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    await run(path, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rotate = (path: string, ceilingBytes = 20_000) => {
  const result = rotateLedger(path, { ceilingBytes, smoothingWindowMs: 0 });
  assert.equal(result.rotated, true, "the fixture ledger crosses the ceiling");
  assert.ok(result.archivePath, "the rotation wrote an archive");
  return result;
};
const archiveText = (archivePath: string): string => {
  const bytes = readFileSync(archivePath);
  return (archivePath.endsWith(".gz") ? gunzipSync(bytes) : bytes).toString("utf8");
};
// ledger-read-intent: live — every reader under test reads the live tail only.
const live = (path: string): Row[] => readLedgerLines(path) as Row[];
const remedyRows = (path: string): Row[] => live(path).filter((r) => r.step === PARKED_PR_REMEDY_STEP);

test("W1-T13405 criterion 1: parked_pr.remedy is retained and its three readers answer the same after a rotation", async () => {
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(PARKED_PR_REMEDY_STEP), "the step is registered as decision-relevant");
  await withLedger([remedy(42), ...noise(400)], async (path) => {
    const answers = async (ledger: Row[]) => {
      const appended: Row[] = [];
      const outcome = await takeParkedPrRemedy(
        { prNumber: 42, prUrl: "https://github.com/example/repo/pull/42", headSha: HEAD, unmetCriteria: [] },
        { remedy: "fix-on-pr", reason: "again", inputCriteria: [] }, ledger, {} as ParkedPrHost,
        { runId: "r2", ledgerTaskId: "T42", nowIso: "2026-12-12T00:00:00Z", cause: standDownHoldCause(SITE), text: "held",
          append: (row) => appended.push(row) });
      return {
        remedied: standDownHoldRemedied(ledger, 42, HEAD, SITE),
        otherHead: standDownHoldRemedied(ledger, 42, "b".repeat(40), SITE),
        release: openEscalationRelease(undefined, ledger, 42, HEAD),
        appended: appended.length,
        outcome: outcome.remedy,
      };
    };
    const before = await answers(live(path));
    assert.deepEqual(before, { remedied: true, otherHead: false, release: {}, appended: 0, outcome: "fix-on-pr" });
    rotate(path);
    assert.equal(remedyRows(path).length, 1, "the open pull request's taken row is still in the live ledger");
    assert.deepEqual(await answers(live(path)), before, "the readers answer the same after the rotation");
  });
});

test("W1-T13405 criterion 2: only the newest taken row of each dedup key is carried, a merged or closed pull request's is not, and the cap holds", async () => {
  const digestA = "d".repeat(16);
  const digestB = "e".repeat(16);
  await withLedger([
    remedy(42, { text: "old duplicate" }), remedy(42, { text: "newest duplicate" }),
    remedy(42, { head_sha: "c".repeat(40), text: "other head" }),
    remedy(42, { cause: "needs-design", text: "other cause" }),
    remedy(42, { remedy: "close-and-rebuild", held_task_id: "W1-T1", text: "other remedy" }),
    remedy(42, { review_input_digest: digestA, text: "digest a" }), remedy(42, { review_input_digest: digestB, text: "digest b" }),
    remedy(42, { outcome: "refused", needs_human: true, text: "refused row" }),
    remedy(43, { text: "merged pull request" }), terminal(43, "merged"),
    remedy(44, { text: "closed before the row" }), terminal(44, "closed"),
    remedy(45, { text: "closed then reopened" }), terminal(45, "closed"), remedy(45, { text: "after the reopen" }),
    ...noise(400),
  ], (path) => {
    rotate(path);
    const texts = remedyRows(path).map((r) => r.text);
    assert.deepEqual(texts.sort(), ["after the reopen", "digest a", "digest b", "newest duplicate", "other cause", "other head",
      "other remedy"].sort(), "one row per dedup key, none of a merged pull request, none of a closed one before its close");
  });

  const keys = MAX_RETAINED_LINES_PER_STEP + 50;
  const heads = Array.from({ length: keys }, (_, i) => remedy(7, { head_sha: i.toString(16).padStart(40, "0"), text: `head ${i}` }));
  await withLedger([...heads, ...noise(1500)], (path) => {
    rotate(path, 200_000);
    const carried = remedyRows(path);
    assert.equal(carried.length, MAX_RETAINED_LINES_PER_STEP, "the per-step cap bounds the carry");
    assert.equal(carried.at(-1)?.text, `head ${keys - 1}`, "the cap keeps the newest rows");
  });
});

test("W1-T13405 criterion 3: a pull request with no merged or closed row keeps its row, and every row that leaves the live file is archived", async () => {
  await withLedger([
    remedy(50, { text: "no terminal row" }), remedy(51, { text: "merged away" }), terminal(51, "merged"),
    remedy(52, { text: "superseded" }), remedy(52, { text: "superseding" }), ...noise(400),
  ], (path) => {
    const result = rotate(path);
    const kept = remedyRows(path).map((r) => r.text);
    assert.ok(kept.includes("no terminal row"), "doubt carries the row");
    assert.ok(kept.includes("superseding"));
    assert.ok(!kept.includes("merged away") && !kept.includes("superseded"));
    const archived = archiveText(result.archivePath!);
    for (const text of ["no terminal row", "merged away", "superseded", "superseding"]) {
      assert.ok(archived.includes(JSON.stringify(text)), `"${text}" is in the archive, never deleted`);
    }
  });
});
