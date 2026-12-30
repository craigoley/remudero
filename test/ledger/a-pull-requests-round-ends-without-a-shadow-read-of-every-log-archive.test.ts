import assert from "node:assert/strict";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { rotateLedger } from "#src/lib/ledger.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

// 2026-12-30: a shadow record (W1-T11751) loaded every log archive at the end of each pull request's round, once per
// round and unshared. Each round then waited out its 20 minute limit, and core merged once every 20 minutes.
test("a pull request's round ends without a shadow read of every log archive", async (t) => {
  const ledger = writeLedger([{ ts: new Date().toISOString(), step: "daemon.boot", run_id: "BOOT", task_id: "DAEMON" }]);
  t.after(() => rmSync(ledger.dir, { recursive: true, force: true }));
  assert.equal(rotateLedger(ledger.path, { ceilingBytes: 1, retainedSteps: new Set() }).rotated, true);
  const nowMs = Date.now();
  const since = new Date(nowMs - 60_000).toISOString();
  const pr: OpenPrView = {
    prNumber: 17211, prUrl: "https://github.com/craigoley/remudero/pull/17211", headSha: "a".repeat(40),
    reviewState: "none", checksState: "pending", checksPendingSince: since, lastActivityAt: since,
    autoMergeArmed: false, unmetCriteria: [], priorStrikes: 0,
  };
  const unexpected = () => assert.fail("a round over a waiting pull request takes no action");
  const deps: SweepDeps = {
    ledgerPath: ledger.path, runId: "SWEEP-round-end", now: () => nowMs, actionable: () => false,
    arm: unexpected, close: unexpected, postReview: unexpected, dispatchFix: unexpected, escalate: unexpected,
  };

  const summary = await runSweep([pr], deps);

  assert.equal(summary.total, 1, "control: the round saw its pull request");
  const digests = join(ledger.dir, "cache", "rotation-digests");
  const readers = existsSync(digests) ? readdirSync(digests).map((name) => decodeURIComponent(name)) : [];
  assert.ok(readers.includes("sweep.repair-history"), `control: a reader of the archives leaves its digest here: ${readers.join(", ")}`);
  assert.deepEqual(readers.filter((name) => name.includes("recovery")), []);
  assert.equal(existsSync(join(ledger.dir, "pr-recovery.lock.sqlite")), false);
});
