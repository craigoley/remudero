// W1-T15425: at the 2026-11-30 14:48Z handover the retiring daemon released its drain lock, yet its light pass, already
// running, refilled and started four reviews before the process exited, and the reviews were lost. A pass running at
// the release now refills no review and ledgers why, once; an unretired pass keeps refilling.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";
import { createDaemonRetirement, inDaemonSpawnScope, type DaemonRetirement } from "#src/cli/commands/daemon.js";
import {
  DEFAULT_SWEEP_POLICY, drainInFlightReviews, inFlightReviewCount, runSweepLightPass,
  type OpenPrView, type SweepDeps,
} from "#src/lib/sweep.js";
import type { LightPassScope } from "#src/lib/daemon.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { runSweep } from "#test/helpers/sweep-test.js";

const RETIRED_DETAIL = "drain lock released; the successor owns this work";
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function eventually(predicate: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (predicate()) return;
    await settle();
  }
  assert.fail(`${what} did not arrive`);
}

/** Four green PRs, two review lanes; each started review waits for its gate, as a long in-process review does. */
function fixture(t: TestContext) {
  const state = join(ownedFixtureDir(t, "retired-refill").dir, "state");
  mkdirSync(state);
  const now = Date.now();
  const prs: OpenPrView[] = [1, 2, 3, 4].map((n) => ({
    prNumber: n, prUrl: `https://github.com/o/r/pull/${n}`, taskId: `W1-T${n}`,
    headSha: `head-${n}`, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: new Date(now - (10 - n) * 60_000).toISOString(),
    lastActivityAt: new Date(now - n * 60_000).toISOString(),
  }));
  const releases = new Map<number, () => void>();
  const gates = new Map(prs.map((pr) => [pr.prNumber,
    new Promise<void>((resolve) => releases.set(pr.prNumber, resolve))]));
  const started: number[] = [];
  const finished: number[] = [];
  const rows: Record<string, unknown>[] = [];
  const daemonRows: Array<{ step: string } & Record<string, unknown>> = [];
  const deps: SweepDeps = {
    ledgerPath: join(state, "ledger.ndjson"), runId: "retired-refill", now: () => now,
    readLedger: () => [], appendLine: (_path, row) => { rows.push(row); },
    readActiveWorkerCount: () => 0,
    arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
    postReview: async (pr) => {
      started.push(pr.prNumber);
      await gates.get(pr.prNumber);
      finished.push(pr.prNumber);
    },
  };
  t.after(async () => {
    for (const release of releases.values()) release();
    await drainInFlightReviews({ boundMs: 1000 });
    assert.equal(inFlightReviewCount(), 0);
  });
  // daemonCommand runs runDaemon, and so every pass, in its retirement's spawn scope.
  let retirement: DaemonRetirement | undefined;
  return {
    deps, prs, started, finished, rows, daemonRows,
    retire: () => retirement!.retire(),
    release: (n: number) => releases.get(n)!(),
    refilled: () => rows.filter((row) => row.step === "sweep.review_refilled").map((row) => row.pr_number),
    held: () => rows.filter((row) => row.step === "sweep.review_refill_held"),
    /** A pass already running at the release, whose first review admission reads after it. */
    startRetired: async (surface: "light" | "full") => {
      // A full pass awaits its reviews inline: open every gate, so a review the fix fails to hold ends instead of hanging.
      for (const release of releases.values()) release();
      await inDaemonSpawnScope(async () => {
        retirement = createDaemonRetirement((step, extra = {}) => { daemonRows.push({ step, ...extra }); });
        retirement.retire();
        const policy = { ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 1, reviewLaneMax: 2 };
        await retirement.inSpawnScope(() => surface === "light" ? runSweepLightPass(prs, deps, policy) : runSweep(prs, deps, policy));
      });
      for (let i = 0; i < 5; i++) await settle();
    },
    start: async () => {
      await inDaemonSpawnScope(async () => {
        retirement = createDaemonRetirement((step, extra = {}) => { daemonRows.push({ step, ...extra }); });
        await retirement.inSpawnScope(() => runSweepLightPass(prs, deps, {
          ...DEFAULT_SWEEP_POLICY, reviewLanes: 2, reviewLaneMin: 1, reviewLaneMax: 2,
        }));
      });
      await eventually(() => started.length === 2, "the pass's first two reviews");
      assert.deepEqual(started, [1, 2], "the pass admitted its reviews before the release");
    },
  };
}

describe("test/daemon/a-retired-daemon-starts-no-review-refill.test.ts", () => {
  test("a retired daemon's running light pass starts no review refill and names why once", async (t) => {
    const h = fixture(t);
    await h.start();
    h.retire();
    h.release(1);
    await eventually(() => h.held().length > 0, "the retired hold row");
    h.release(2);
    await eventually(() => h.finished.length === 2 && inFlightReviewCount() === 0, "the two running reviews settling");
    for (let i = 0; i < 5; i++) await settle();
    assert.deepEqual(h.started, [1, 2], "no freed lane takes a new reviewer after the release");
    assert.deepEqual(h.refilled(), [], "no sweep.review_refilled row after the release");
    const held = h.held();
    assert.equal(held.length, 1, "two freed lanes write one hold row per pass");
    assert.equal(held[0]!.reason, "retired");
    assert.equal(held[0]!.detail, RETIRED_DETAIL);
    assert.equal(held[0]!.run_id, h.deps.runId);
  });

  test("a retirement landing during the refill's live head read puts the candidate back unstarted", async (t) => {
    const h = fixture(t);
    let reads = 0;
    h.deps.readLiveHeadSha = async (pr) => {
      reads++;
      await settle();
      h.retire();
      return pr.headSha;
    };
    await h.start();
    h.release(1);
    await eventually(() => h.held().length > 0, "the retired hold row");
    assert.equal(reads, 1, "the refill had a candidate and read its live head");
    assert.deepEqual(h.started, [1, 2], "the candidate read before the release is not started after it");
    assert.deepEqual(h.refilled(), []);
    assert.deepEqual(h.rows.filter((row) => row.step === "sweep.review_refill.skipped"), [],
      "the candidate is put back, not consumed as skipped");
  });

  for (const surface of ["light", "full"] as const) {
    test(`a ${surface} pass still running when its daemon retired admits no review and names why`, async (t) => {
      const h = fixture(t);
      await h.startRetired(surface);
      assert.deepEqual(h.started, [], "no review starts after the release");
      assert.deepEqual(h.rows.filter((row) => row.step === "sweep.review_admitted"), [], "no review is admitted");
      const disposed = h.rows.filter((row) => row.step === "sweep.disposed" && row.disposition === "post-review");
      assert.deepEqual(disposed.map((row) => row.pr_number).sort(), [1, 2, 3, 4], "every review head is still disposed");
      for (const row of disposed) assert.equal(row.acted, false);
      // A light pass selects its two widest heads before their per-PR walk; the walk's admission is where it retires.
      const named = disposed.filter((row) => row.stand_down_reason === `retired: ${RETIRED_DETAIL}`).map((row) => row.pr_number).sort();
      assert.deepEqual(named, surface === "light" ? [1, 2] : [1, 2, 3, 4], "each head that reached admission names the retirement");
    });
  }

  test("an unretired daemon's running light pass still refills its freed lane", async (t) => {
    const h = fixture(t);
    await h.start();
    h.release(1);
    await eventually(() => h.started.includes(3), "the refill of the freed lane");
    assert.deepEqual(h.started, [1, 2, 3], "the next head takes the freed lane");
    assert.deepEqual(h.refilled(), [3]);
    assert.deepEqual(h.held(), []);
    assert.deepEqual(h.daemonRows, [], "an unretired daemon refuses nothing");
  });

  test("an unlatched pass is still given no admit, so its closed refills stay as they were", () => {
    const retirement = createDaemonRetirement(() => {});
    retirement.retire();
    assert.equal(retirement.lightPassScope(undefined), undefined);
    assert.equal(retirement.lightPassScope<LightPassScope>({ reviewOnly: true }).admit, undefined);
  });
});
