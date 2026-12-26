import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { opsReviewRecord, writeOpsReviewRecordAndLog } from "#src/cli/commands/review.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";

const roots: string[] = [];
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w18309-record-write-`));
  roots.push(root);
  const headSha = "ab".repeat(20);
  const record = opsReviewRecord({ taskId: "W1-T18309", prUrl: "https://github.com/fixture/repo/pull/12", headSha,
    state: "failure", decisionDigest: "digest", criteria: [], reasons: [], findings: [] });
  return { root, headSha, record, target: { owner: "fixture", repo: "repo", prNumber: 12, headSha } };
}

test("W1-T18309: review.record_write_failed no longer recurs", async () => {
  const f = fixture();
  const outcomes = await Promise.all(Array.from({ length: 32 }, () =>
    Promise.resolve(writeOpsReviewRecordAndLog(f.root, f.target, f.record, () => assert.fail("successful writes do not log a failure")))));
  assert.ok(outcomes.every(outcome => "path" in outcome));
  assert.equal(new Set(outcomes.map(outcome => "path" in outcome ? outcome.path : "")).size, 1,
    "concurrent writers all publish the same head record");
});

test("W1-T18309: the symptom is still recorded when its failure occurs", () => {
  const f = fixture();
  mkdirSync(join(f.root, "review-records"));
  writeFileSync(join(f.root, "review-records", "fixture"), "blocks directory creation");
  const ledgerPath = join(f.root, "ledger.ndjson");
  const result = writeOpsReviewRecordAndLog(f.root, f.target, f.record, (step, fields) => {
    appendLedger(ledgerPath, { run_id: "fixture", task_id: f.record.task_id, step, ...fields });
  });
  assert.ok("error" in result, "the file obstruction produces a real writer failure");
  const rows = readLedgerLines(ledgerPath).filter(row => row.step === "review.record_write_failed");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.head_sha, f.headSha);
  assert.match(String(rows[0]?.reason), /EEXIST|ENOTDIR/);
});
