import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { createDetachedWorkHost, readWorkSpec, runDetachedReview, type DetachedWorkSpec } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { reviewLanePr } from "#src/lib/review.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, installDetachedWorkHost, installedDetachedWorkHost,
  restartDrainInventory, runSweepLightPass, type OpenPrView, type RestartDrainInventoryEntry,
} from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

async function withHostedReview(t: TestContext, check: (review: {
  work: DetachedWorkSpec | undefined;
  registration: RestartDrainInventoryEntry | undefined;
  admittedAtMs: number;
  registeredAtMs: number;
}) => void): Promise<void> {
  const { dir } = ownedFixtureDir(t, "child-review-admission");
  const admittedAtMs = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: admittedAtMs });
  const ledgerPath = join(dir, "ledger.ndjson");
  const runId = basename(dir);
  const pr: OpenPrView = {
    prNumber: 17, prUrl: "https://github.com/acme/fixture/pull/17", taskId: "PR-17", reviewState: "none",
    checksState: "green", unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(),
    headSha: "a".repeat(40), autoMergeArmed: false,
  };
  let settleChild!: (result: RunResult) => void;
  const settled = new Promise<RunResult>((resolve) => { settleChild = resolve; });
  let work: DetachedWorkSpec | undefined;
  const previousHost = installedDetachedWorkHost();
  installDetachedWorkHost(createDetachedWorkHost({
    stateRoot: dir, repoDir: dir, root: dir, repo: "fixture", log: () => {}, readMode: () => "on",
    readLedger: () => [{ step: "daemon.freshness_drain.completed", duration_ms: 1_000,
      waited_on: [{ what: "review", kind: "review", settled_after_ms: 1_000 }] }],
    spawn: async (input) => {
      work = input.work;
      t.mock.timers.tick(5_000);
      return { started: true, runId, dir, pid: process.pid, settled, abort: async () => assert.fail("unexpected abort") };
    },
  }));
  const effects = buildSweepEffects({
    owner: "acme", repo: "fixture", config: { root: dir } as Config, ledgerPath, runId: "sweep-admission",
    plan: { tasks: [], byId: new Map() }, log: () => {},
    contributorAdmissionImpl: async () => { t.mock.timers.tick(1_000); },
    reviewRunner: async () => assert.fail("expected a hosted review"),
  });
  let trackDispatch!: (work: Promise<void>) => void;
  const dispatched = new Promise<void>((resolve) => { trackDispatch = resolve; });
  try {
    await runSweepLightPass([pr], {
      arm: () => {}, close: () => {}, dispatchFix: () => {}, escalate: () => {},
      ledgerPath, runId: "sweep-admission", now: () => Date.now(),
      postReview: (...args) => {
        const dispatch = Promise.resolve(effects.postReview!(...args));
        trackDispatch(dispatch);
        return dispatch;
      },
    }, DEFAULT_SWEEP_POLICY);
    await dispatched;
    check({ work, registration: restartDrainInventory({ children: true }).find((entry) => entry.run_id === runId),
      admittedAtMs, registeredAtMs: Date.now() });
  } finally {
    const registration = restartDrainInventory({ children: true }).find((entry) => entry.run_id === runId);
    settleChild({ taskId: pr.taskId!, runId, merged: false, verdict: "no_pr", costUsd: 0 });
    await registration?.settled;
    installDetachedWorkHost(previousHost);
  }
}

test("a child-hosted review's work spec records the admission time the sweep stamped", async (t) => {
  await withHostedReview(t, ({ work, admittedAtMs }) => {
    assert.equal(work?.kind, "review");
    assert.equal(work.admittedAtMs, admittedAtMs);
  });
});

test("a child-hosted review registers with its admission time, not its registration time", async (t) => {
  await withHostedReview(t, ({ registration, admittedAtMs, registeredAtMs }) => {
    assert.equal(registeredAtMs - admittedAtMs, 6_000);
    assert.ok(registration);
    assert.equal(registration.admitted_at_ms, admittedAtMs);
  });
});

test("readWorkSpec returns the admission time a child-hosted review's spec carries", async (t) => {
  const { dir } = ownedFixtureDir(t, "read-review-admission");
  const spec = join(dir, "spec.json");
  const admittedAtMs = Date.now();
  writeFileSync(spec, JSON.stringify({ work: { kind: "review", prNumber: 17, admittedAtMs } }));
  const work = readWorkSpec(dir);
  assert.deepEqual(work, { kind: "review", prNumber: 17, admittedAtMs });
  assert.ok(work && work !== "malformed");
  await runDetachedReview(work, { taskId: "PR-17", runId: "read-review-admission" }, async () => {
    assert.equal(reviewLanePr.admittedAtMs(), admittedAtMs);
    return 0;
  });

  for (const fields of ["", ',"admittedAtMs":1e309', ',"admittedAtMs":null', ',"admittedAtMs":"123"']) {
    writeFileSync(spec, `{"work":{"kind":"review"${fields}}}`);
    assert.deepEqual(readWorkSpec(dir), { kind: "review" });
  }
});
