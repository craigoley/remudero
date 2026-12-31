/**
 * A restarted daemon does not read old log archives again.
 *
 * Four of its readers kept an archive's rows only in memory, or not at all, so each start unpacked a week of archives
 * for each of them. The rows are now kept on disk. A folder moved to a new path stands for the restart: nothing kept in
 * memory answers for it. Its archive no longer unpacks, so only a read that opens it again can tell.
 */
import assert from "node:assert/strict";
import { appendFileSync, readdirSync, renameSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock, systemClock } from "#src/lib/clock.js";
import { runDaemonAlertPoll } from "#src/lib/daemon.js";
import { sweepSilentDispatchClaims, type DispatchClaimListing, type DispatchClaimReserverAsync } from "#src/lib/dispatch-claim.js";
import { conflictGardenPass } from "#src/lib/garden-registry.js";
import { readReviewClaimHeartbeats } from "#src/lib/review.js";
import { runSweep, type OpenPrView } from "#src/lib/sweep.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const NOW = Date.UTC(2026, 10, 24, 12);
const CUT = "2026-11-24T11:00:00.000Z";
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

function archived(t: TestContext, rows: Row[]) {
  const { dir } = ownedFixtureDir(t, "restarted-reader");
  const before = join(dir, "before"), after = join(dir, "after");
  writeLedger([], { dir: before, rotations: [{ at: CUT, gz: true, rows }] });
  const archive = (stateDir: string) => join(stateDir, readdirSync(stateDir).find((name) => /^ledger\..+\.ndjson\.gz$/.test(name))!);
  // Whole milliseconds, so the same time can be set again below.
  utimesSync(archive(before), new Date(NOW), new Date(NOW));
  return {
    before,
    restart(): string {
      renameSync(before, after);
      writeFileSync(archive(after), Buffer.alloc(statSync(archive(after)).size, 0x2a));
      utimesSync(archive(after), new Date(NOW), new Date(NOW));
      return after;
    },
  };
}

test("a restarted daemon knows the conflict gardener's history without opening an old archive", async (t) => {
  const pr: OpenPrView = {
    prNumber: 1, prUrl: "https://github.com/acme/remudero/pull/1", headSha: "head-1", mergeableState: "dirty",
    checksState: "none", reviewState: "none", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: at(-900), lastActivityAt: at(-700), taskId: "W1-T1", headRefName: "run-W1-T1-1",
  };
  const pass = async (dir: string, main: string): Promise<Row> => {
    const rows: Row[] = [];
    const ledgerPath = join(dir, "ledger.ndjson");
    await runSweep([pr], {
      runId: "restarted-reader", ledgerPath, repairAdmissionSurface: "full", actionable: () => false,
      now: () => NOW, readMainTip: () => main, readLedger: () => rows,
      appendLine: (_path, row) => { rows.push(row); appendFileSync(ledgerPath, JSON.stringify(row) + "\n"); },
      continueReviewAdmissions: Object.assign(() => false, { conflictGarden: conflictGardenPass }),
      conflictGardenRepository: { prPrefix: "https://github.com/acme/remudero/pull/",
        ownerAtHead: async () => ({ headRepoFork: false }), hasFixClaim: () => false, reverted: async () => false },
      rereadPrAtAct: async () => pr, regenerateConflict: async () => assert.fail("merged"),
      arm: () => assert.fail("armed"), close: () => assert.fail("closed"),
      dispatchFix: () => assert.fail("dispatched"), escalate: () => assert.fail("escalated"),
    });
    return rows.find((row) => row.step === "conflict_garden.report")!;
  };
  const held = [{ pr_number: 1, reason: "already escalated at this head" }];
  const daemon = archived(t, [{ step: "conflict_garden.escalated", pr_number: 1, head_sha: "head-1", ts: at(-90) }]);
  assert.deepEqual((await pass(daemon.before, "main-1")).skipped, held);
  const restarted = await pass(daemon.restart(), "main-2");
  assert.equal(restarted.error, undefined);
  assert.deepEqual(restarted.skipped, held);
});

test("a restarted daemon knows the review heartbeats without opening an old archive", async (t) => {
  const daemon = archived(t, [{ step: "review.heartbeat", run_id: "review-1", head_sha: "head-1", phase: "judge", ts: at(-90) }]);
  const newest = async (dir: string) => (await readReviewClaimHeartbeats(join(dir, "ledger.ndjson"), [], NOW))?.newest.get("review-1|head-1");
  assert.equal(await newest(daemon.before), NOW - 90 * 60_000);
  assert.equal(await newest(daemon.restart()), NOW - 90 * 60_000);
});

test("a restarted daemon measures how long a claim may be silent without opening an old archive", async (t) => {
  const daemon = archived(t, [
    { step: "dispatch.claim", outcome: "created", run_id: "run-1", task_id: "W1-T2", ts: at(-180) },
    { step: "verdict", verdict: "merged", run_id: "run-1", task_id: "W1-T2", ts: at(-120) },
  ]);
  /** The claims the sweep went on to judge: with no measured build it asks for none. */
  const judged = async (stateDir: string): Promise<string[]> => {
    const asked: string[] = [];
    const reserver: DispatchClaimReserverAsync = { mintAnchor: () => "a", attempt: () => "taken", drop: () => false,
      holder: (taskId) => { asked.push(taskId); return undefined; } };
    const listing: DispatchClaimListing = { ok: true, claims: [{ taskId: "W1-T1", holder: "a".repeat(40) }] };
    await sweepSilentDispatchClaims(reserver, listing, { stateDir, clock: fixedClock(NOW), log: () => {},
      run: async () => assert.fail("a claim with no holder needs no git read") });
    return asked;
  };
  assert.deepEqual(await judged(daemon.before), ["W1-T1"]);
  assert.deepEqual(await judged(daemon.restart()), ["W1-T1"]);
});

test("a restarted daemon knows which security alerts it already asked about without opening an old archive", async (t) => {
  t.mock.method(systemClock, "now", () => NOW);
  const daemon = archived(t, [{ step: "ops.alert_inbox", run_id: "OPS-1", task_id: "OPS",
    proposal_id: "security-alert:acme-widget-code-scanning-7", source: "code-scanning", alert_id: 7, ts: at(-90) }]);
  const added = async (stateDir: string) => (await runDaemonAlertPoll(
    { repository: "acme/widget", inboxStateDir: stateDir, ledgerPath: join(stateDir, "ledger.ndjson") },
    { engine: () => ({ owner: "acme", repo: "other" }), engineRoot: stateDir,
      gh: async ([, path]) => path === "repos/acme/widget" ? '{"private":false}'
        : path!.includes("/code-scanning/") ? '[{"number":7,"state":"open"}]' : "[]" },
  )).inbox_added;
  assert.equal(await added(daemon.before), 0);
  assert.equal(await added(daemon.restart()), 0);
});
