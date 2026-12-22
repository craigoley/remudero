import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock } from "#src/lib/clock.js";
import { hostResourceStatePath, runHostResourcePassAsync, type HostResourcePorts } from "#src/lib/host-resource-gardener.js";
import { LEDGER_FILENAME } from "#src/lib/ledger-path.js";
import { readLedgerUnionRecordsSync } from "#src/lib/ledger-union.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const firstNight = "2026-10-21T00:00:00Z";
const recoveredNight = "2026-10-22T00:00:00Z";
const nextFailure = "2026-10-23T00:00:00Z";
const nextRecovery = "2026-10-24T00:00:00Z";
const host = "azure";
const firstIssue = "https://github.com/example/ops/issues/12064";
const secondIssue = "https://github.com/example/ops/issues/12065";
const rotation = "ledger.2026-10-22T00-00-00-000Z.ndjson.gz";
const failedStep = "host_resource.state_backup_failed";
const clearedStep = "host_resource.state_backup_cleared";
const clearFailedStep = "host_resource.state_backup_clear_failed";

function fixture(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}backup-recovery-`));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const path = hostResourceStatePath(stateDir);
  const ledger = join(stateDir, LEDGER_FILENAME);
  const rows: Array<Record<string, unknown>> = [];
  const escalations: string[] = [];
  const closes: Array<{ url: string; comment: string }> = [];
  const closeIssue = async (url: string, comment: string) => {
    assert.ok(episode().escalatedAt, "the episode is still recorded when the close is delivered");
    closes.push({ url, comment });
  };
  const episode = () => JSON.parse(readFileSync(path, "utf8")).stateBackup[host];
  const makeLegacy = () => {
    const state = JSON.parse(readFileSync(path, "utf8"));
    delete state.stateBackup[host].issueUrl;
    writeFileSync(path, JSON.stringify(state));
  };
  const pass = (ts: string, verdict: string, overrides?: Partial<HostResourcePorts>) => runHostResourcePassAsync({
    stateDir,
    clock: fixedClock(Date.parse(nextRecovery)),
    readHeartbeats: () => [{ host, payload: `backup_ts=${ts}\nbackup_verdict=${verdict}\nbackup_offhost=${verdict === "ok" ? "ok" : "failed"}\n` }],
    readBackupCloseAttempts: (host, since) => readLedgerUnionRecordsSync(stateDir, {
      step: [clearedStep, clearFailedStep],
      since,
      where: (row) => row.host === host,
      refuseIncomplete: true,
    }),
    planOrigins: () => [],
    log: (step, extra) => {
      if (step === clearedStep) assert.ok(episode().escalatedAt, "the close is ledgered before the episode is reset");
      const row = { step, ts: nextRecovery, ...extra };
      rows.push(row);
      appendFileSync(ledger, JSON.stringify(row) + "\n");
    },
    escalate: (e) => {
      escalations.push(e.taskId);
      return escalations.length === 1 ? firstIssue : secondIssue;
    },
    closeIssue,
    ...overrides,
  });
  return { stateDir, path, ledger, rows, escalations, closes, episode, makeLegacy, pass };
}

test("W1-T10779: a recovered backup closes the issue its failure escalated to", async (t) => {
  for (const legacy of [false, true]) {
    await t.test(legacy ? "URL from the ledger union" : "URL from the saved episode", async (t) => {
      const f = fixture(t);
      await f.pass(firstNight, "FAILED: copy failed");
      if (legacy) {
        f.makeLegacy();
        writeFileSync(join(f.stateDir, rotation), gzipSync(readFileSync(f.ledger)));
        writeFileSync(join(f.stateDir, "ledger.2026-10-20T00-00-00-000Z.ndjson"),
          JSON.stringify({ step: failedStep, host, ts: "2026-10-19T00:00:00Z", issue_url: secondIssue }) + "\n");
        writeFileSync(f.ledger, JSON.stringify({ step: failedStep, host: "other", ts: recoveredNight, issue_url: secondIssue }) + "\n");
      } else {
        assert.equal(f.episode().issueUrl, firstIssue);
        writeFileSync(f.ledger, "");
      }

      const incident = readFileSync(f.path, "utf8");
      await f.pass(firstNight, "ok");
      assert.equal(f.closes.length, 0, "a receipt at the failure timestamp cannot authorize a close");
      await f.pass(recoveredNight, "ok");
      // The close was ledgered but the episode reset did not survive a stop.
      writeFileSync(f.path, incident);
      await f.pass(recoveredNight, "ok");
      await f.pass(nextRecovery, "ok");

      assert.deepEqual(f.closes.map((c) => c.url), [firstIssue]);
      assert.match(f.closes[0]!.comment, /azure/);
      assert.ok(f.closes[0]!.comment.includes(recoveredNight));
      assert.match(f.closes[0]!.comment, /off-host.*ok/i);
      assert.match(f.closes[0]!.comment, /reopen/i);
      assert.deepEqual(f.rows.filter((r) => r.step === clearedStep).map((r) => r.issue_url), [firstIssue]);
      assert.equal(f.episode().escalatedAt, undefined);
    });
  }
});

test("W1-T10779: an undelivered close waits and a later failure escalates again", async (t) => {
  for (const scenario of ["close_unavailable", "close_failed", "ledger_unreadable", "legacy_ledger_unreadable", "issue_url_unavailable"]) {
    await t.test(scenario, async (t) => {
      const f = fixture(t);
      await f.pass(firstNight, "FAILED: copy failed");
      const failureRow = readFileSync(f.ledger, "utf8");
      const legacy = scenario === "legacy_ledger_unreadable";
      const archive = join(f.stateDir, legacy ? rotation : "ledger.2026-10-24T00-00-00-000Z.ndjson.gz");
      const reason = legacy ? "ledger_unreadable" : scenario;
      if (legacy) f.makeLegacy();
      if (reason === "ledger_unreadable") {
        writeFileSync(archive, "an unreadable gzip rotation");
      }
      if (reason === "issue_url_unavailable") {
        f.makeLegacy();
        appendFileSync(f.ledger, JSON.stringify({ step: failedStep, host, ts: firstNight, issue_url: "" }) + "\n");
      }

      const overrides: Partial<HostResourcePorts> = {};
      if (reason === "close_unavailable") overrides.closeIssue = undefined;
      if (reason === "close_failed") overrides.closeIssue = async () => { throw new Error("gateway refused the close"); };
      await f.pass(recoveredNight, "ok", overrides);
      assert.equal(f.closes.length, 0);
      assert.equal(f.rows.some((r) => r.step === clearedStep), false);
      assert.ok(f.episode().escalatedAt);
      assert.deepEqual(f.rows.filter((r) => r.step === clearFailedStep).map((r) => r.reason), [reason]);

      if (reason === "ledger_unreadable") writeFileSync(archive, gzipSync(""));
      if (reason === "issue_url_unavailable") writeFileSync(f.ledger, failureRow);
      await f.pass(recoveredNight, "ok");
      assert.deepEqual(f.closes.map((c) => c.url), [firstIssue]);
      await f.pass(nextFailure, "FAILED: a new failure");
      assert.deepEqual(f.escalations, [`host-state-backup-${host}`, `host-state-backup-${host}`]);
      assert.equal(f.episode().issueUrl, secondIssue);
      await f.pass(nextRecovery, "ok");
      assert.deepEqual(f.closes.map((c) => c.url), [firstIssue, secondIssue]);
    });
  }
});
