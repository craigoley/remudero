import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import type { RecoveryObservation } from "#src/lib/pr-recovery-record.js";
import { createPrRecoveryRecorder, PR_RECOVERY_HELD_STEP } from "#src/lib/pr-recovery-recorder.js";
import { prRecoveryHistory } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const nowMs = Date.now();
const observation: RecoveryObservation = {
  repo: "owner/repo", pr_number: 11, head_sha: "a".repeat(40), state: "open", evidence: "required checks pending",
  failures: [{ failureClass: "awaiting-ci", action: "recheck the blocker", sinceMs: nowMs, evidence: "checks pending" }],
};
// Two writers' rows run together, as a full disk left them: neither is a recovery row.
const spliced = '{"ts":"2026-09-20T00:00:00.000Z","step":"sweep.fix_capacity","slots":{"ts":"2026-09-20T00:00:00.001Z","step":"serve.error"}\n';
const rows = (dir: string, step: string) => readLedgerUnionRecordsSync(dir).rows.filter((row) => String(row.step).startsWith(step));

function damagedArchive(scope: TestContext, line: string) {
  const ledger = writeLedger([], { scope, rotations: [{ at: "2026-09-20T01:00:00.000Z", rows: [{ step: "daemon.boot" }] }] });
  const archive = readdirSync(ledger.dir).find((name) => /^ledger\..+\.ndjson$/.test(name));
  assert.ok(archive, "the fixture holds one plain archive");
  appendFileSync(join(ledger.dir, archive), line);
  return { ...ledger, archive: join(ledger.dir, archive) };
}

test("an archive line that another writer damaged does not hold the recovery record", async (t) => {
  const ledger = damagedArchive(t, spliced);
  assert.equal(readLedgerUnionRecordsSync(ledger.dir).torn, 1, "control: the archive holds one damaged line");
  const recorder = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  recorder.observe([observation]);
  await recorder.settled();
  assert.equal(rows(ledger.dir, "pr.recovery.opened").length, 1);
  assert.equal(rows(ledger.dir, PR_RECOVERY_HELD_STEP).length, 0);
});

test("a round kept back says why once, and the record resumes when the history reads whole", async (t) => {
  const ledger = damagedArchive(t, '{"ts":"2026-12-30T00:00:00.000Z","step":"pr.recovery.opened","key":{"repo"\n');
  const recorder = createPrRecoveryRecorder(ledger.path, prRecoveryHistory());
  for (let round = 0; round < 3; round++) {
    recorder.observe([observation]);
    await recorder.settled();
  }
  assert.equal(rows(ledger.dir, "pr.recovery.").length, 0, "a damaged recovery row could hold an older start");
  assert.deepEqual(rows(ledger.dir, PR_RECOVERY_HELD_STEP).map((row) => [row.reason, row.observations]), [["damaged-recovery-row", 1]]);
  writeFileSync(ledger.archive, '{"ts":"2026-12-30T00:00:00.000Z","step":"daemon.boot"}\n');
  recorder.observe([observation]);
  await recorder.settled();
  assert.equal(rows(ledger.dir, "pr.recovery.opened").length, 1);
});

test("each kind of unusable history names its own reason", async (t) => {
  t.mock.method(console, "error", () => {});
  const ledger = writeLedger([], { scope: t });
  const whole = readLedgerUnionRecordsSync;
  let shape: (read: ReturnType<typeof whole>) => ReturnType<typeof whole> = (read) => read;
  const recorder = createPrRecoveryRecorder(ledger.path, { read: async (dir) => shape(whole(dir)), current: whole });
  for (const next of [
    (read: ReturnType<typeof whole>) => ({ ...read, ok: false }),
    (read: ReturnType<typeof whole>) => ({ ...read, ok: false, coldExcluded: { count: 1, throughTs: "2026-12-01T00:00:00.000Z" } }),
    (read: ReturnType<typeof whole>) => ({ ...read, unclassified: ["ledger.unknown"] }),
    (read: ReturnType<typeof whole>) => ({ ...read, liveFileRead: false }),
    () => { throw new Error("disk gone"); },
  ]) {
    shape = next;
    recorder.observe([observation]);
    await recorder.settled();
  }
  assert.deepEqual(rows(ledger.dir, PR_RECOVERY_HELD_STEP).map((row) => row.reason),
    ["archive-unread", "archive-in-cold-storage", "unknown-ledger-file", "live-ledger-unread", "recording-failed"]);
  assert.match(String(rows(ledger.dir, PR_RECOVERY_HELD_STEP).at(-1)?.error), /disk gone/);
});

test("a hold that cannot be written down is tried again and never escapes the recorder", async (t) => {
  const errors = t.mock.method(console, "error", () => {});
  const ledger = writeLedger([], { scope: t });
  rmSync(ledger.path);
  mkdirSync(ledger.path);
  const recorder = createPrRecoveryRecorder(ledger.path, { read: async () => { throw new Error("no history"); }, current: () => { throw new Error("unused"); } });
  recorder.observe([observation]);
  await assert.doesNotReject(recorder.settled());
  assert.ok(errors.mock.calls.some((call) => String(call.arguments[0]).startsWith("pull request recovery hold not recorded")));
  rmSync(ledger.path, { recursive: true });
  writeFileSync(ledger.path, "");
  recorder.observe([observation]);
  await recorder.settled();
  assert.match(readFileSync(ledger.path, "utf8"), /"reason":"recording-failed"/);
});
