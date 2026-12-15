import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { rotateLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "#src/lib/status.js";
import { coverageLedgerCancellationOnly, LEDGER_CANCEL_CLAIM_STEP, LEDGER_CANCEL_RERUN_FIELD, type CiFailure } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";

// W1-T11164: a coverage-ledger job cancelled at its 1-minute ceiling skips the shard matrix, and
// coverage-ratchet's red then names the cancellation, not a test. The text below is what ci.yml's
// coverage-ratchet-required step prints (W1-T13175) and what ci-gate printed on core PR 22065.
type Row = Record<string, unknown>;
const HEAD = "a".repeat(40);
const PR = 22065;
const TASK = "W1-T16628";
const RUN = 48922522138;
const NOW = Date.parse("2026-12-12T03:30:00Z");
const RATCHET: CiFailure = {
  name: "coverage-ratchet", conclusion: "FAILURE", jobId: "150469562000",
  logTail: `2026-12-12T03:14:31.1Z ##[error]coverage-ratchet: coverage-ledger-cancelled — the coverage ledger job was cancelled at its ceiling at ${HEAD}; the matrix never ran (W1-T11164)`,
};
// Production's ciFailuresSteps retains the cancelled required check beside coverage-ratchet.
const LEDGER_CANCELLED: CiFailure = {
  name: "coverage-ledger", conclusion: "CANCELLED", jobId: "150469561999", logTail: "",
};
const GATE: CiFailure = {
  name: "ci-gate", conclusion: "FAILURE", jobId: "150469562231",
  logTail: [
    "2026-12-12T03:24:45.8142527Z   cancelled\tcoverage-ledger",
    "2026-12-12T03:24:45.8142801Z   failure\tcoverage-ratchet",
    "2026-12-12T03:24:45.8168839Z ##[error]ci-gate: required check(s) FAILED — holding merge:",
    "2026-12-12T03:24:45.8172997Z   - coverage-ratchet",
    "2026-12-12T03:24:45.8209590Z ##[error]Process completed with exit code 1.",
  ].join("\n"),
};

function fixture(opts: { artifacts?: unknown; behind?: number; roundHolds?: boolean } = {}) {
  const ledger: Row[] = [];
  const pr: OpenPrView = {
    prNumber: PR, prUrl: `https://github.com/acme/remudero/pull/${PR}`, taskId: TASK,
    headSha: HEAD, headRefName: "run-W1-T16628-1", reviewState: "none", checksState: "red",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(NOW).toISOString(), autoMergeArmed: false,
    ciFailures: [RATCHET, LEDGER_CANCELLED, GATE],
    cancelledRequiredChecks: [{ name: "coverage-ledger", jobId: LEDGER_CANCELLED.jobId }],
    redRequiredChecks: ["ci-gate", "coverage-ledger"],
  };
  const writes: string[][] = [];
  const updates: number[] = [];
  const dispatched: OpenPrView[] = [];
  let artifacts: unknown = opts.artifacts ?? { total_count: 1, artifacts: [{ name: `coverage-ledger-choice-${RUN}`, expired: false }] };
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", config: { root: "/dev/null/w1-t11164" } as Config,
    ledgerPath: "/dev/null/w1-t11164", runId: "test", log: () => {},
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    issuesImpl: { create: () => "unused" }, registeredWorktreeOwnerImpl: () => undefined,
    readJsonImpl: async args => {
      const path = args[1]!;
      if (path.endsWith(`/pulls/${PR}`)) return { state: "open", head: { sha: HEAD } };
      if (path.endsWith(`/actions/jobs/${RATCHET.jobId}`)) return { id: Number(RATCHET.jobId), run_id: RUN };
      if (path.includes(`/actions/runs/${RUN}/artifacts?name=coverage-ledger-choice-${RUN}`)) {
        if (artifacts instanceof Error) throw artifacts;
        return artifacts;
      }
      if (path.includes("actions/runs?head_sha=")) return { total_count: 1, workflow_runs: [{
        id: RUN, head_sha: HEAD, status: "completed", conclusion: "failure", event: "pull_request" }] };
      throw new Error(`unexpected read ${path}`);
    },
    ghRunImpl: (_file, args) => {
      assert.equal(ledger.some(row => row[LEDGER_CANCEL_RERUN_FIELD] === true), true, "the receipt precedes the rerun");
      writes.push([...args]);
    },
  });
  const deps: SweepDeps = {
    arm: () => {}, close: () => {}, escalate: () => {},
    dispatchFix: view => { dispatched.push(view); },
    readLiveState: () => ({ ok: true, state: "OPEN", headSha: HEAD }),
    rerunFailedChecks: effects.rerunFailedChecks,
    readCoverageLedgerChoice: effects.readCoverageLedgerChoice,
    updateBranch: () => {
      assert.equal(ledger.some(row => row[LEDGER_CANCEL_RERUN_FIELD] === true), true, "the receipt precedes the update");
      updates.push(PR);
      return "updated";
    },
    ...(opts.behind === undefined ? {} : { behindMainByPr: new Map([[PR, opts.behind]]) }),
    ...(opts.roundHolds === undefined ? {} : { fixRoundHoldsBranch: () => opts.roundHolds! }),
    ledgerPath: "/dev/null/w1-t11164", runId: "test", now: () => NOW, log: () => {},
    readLedger: () => ledger.map(row => ({ ...row })), appendLine: (_path, row) => { ledger.push(row); },
  };
  return {
    ledger, pr, deps, writes, updates, dispatched,
    setArtifacts: (value: unknown) => { artifacts = value; },
    pass: async () => {
      await runSweep([pr], deps, DEFAULT_SWEEP_POLICY);
      return ledger.findLast(row => row.step === "sweep.disposed")!;
    },
  };
}

const RERUN = ["api", "-X", "POST", `repos/acme/remudero/actions/runs/${RUN}/rerun-failed-jobs`];

test("W1-T11164 criterion 2: a named coverage-ledger cancellation is re-run once before any fix worker", async () => {
  const f = fixture();
  const row = await f.pass();
  assert.deepEqual(f.writes, [RERUN]);
  assert.deepEqual(f.dispatched, [], "no fix worker is dispatched for a cancellation");
  assert.deepEqual(f.updates, []);
  const claims = f.ledger.filter(r => r[LEDGER_CANCEL_RERUN_FIELD] === true && r.head_sha === HEAD && r.pr_number === PR);
  assert.ok(claims.length >= 1);
  assert.equal(claims[0]!.ledger_cancel_remedy, "rerun");
  assert.equal(claims[0]!.ledger_cancel_choice, "present");
  assert.equal(row.ledger_cancel_outcome, "rerun");
  assert.match(String(row.reason), /coverage-ledger was cancelled at its ceiling/);
  assert.equal(coverageLedgerCancellationOnly([RATCHET, LEDGER_CANCELLED, GATE],
    ["ci-gate", "coverage-ledger"], ["coverage-ledger"]), RATCHET,
  "the producer's companion cancelled check does not hide the named ratchet cancellation");
});

test("W1-T11164 criterion 2: concurrent passes claim only one rerun", async () => {
  const f = fixture();
  await Promise.all([f.pass(), f.pass()]);
  assert.deepEqual(f.writes, [RERUN]);
  assert.deepEqual(f.dispatched, []);
});

test("W1-T11164 criterion 3: a second cancellation at the same head is not re-run; the ordinary path decides", async () => {
  const f = fixture();
  await f.pass();
  assert.deepEqual(f.writes, [RERUN]);
  await f.pass();
  assert.deepEqual(f.writes, [RERUN], "one rerun per head");
  assert.deepEqual(f.updates, []);
  assert.equal(f.dispatched.length, 1, "the ordinary blocked-CI path runs");
  assert.ok(f.dispatched[0]!.ciFailures?.some(c => /coverage-ledger-cancelled/.test(c.logTail)),
    "the cancellation reaches the round named");
});

test("W1-T11164 criterion 4: a run that published no ledger choice is never re-run; a branch behind main is updated", async () => {
  for (const artifacts of [
    { total_count: 0, artifacts: [] },
    { total_count: 1, artifacts: [{ name: `coverage-ledger-choice-${RUN}`, expired: true }] },
    new Error("HTTP 502"),
    undefined as unknown,
  ]) {
    const f = fixture({ behind: 3, roundHolds: false });
    f.setArtifacts(artifacts);
    const row = await f.pass();
    assert.deepEqual(f.writes, [], "a rerun cannot resolve a lost choice");
    assert.deepEqual(f.updates, [PR]);
    assert.deepEqual(f.dispatched, []);
    assert.equal(row.ledger_cancel_remedy, "update-branch");
    assert.equal(row.ledger_cancel_outcome, "updated");
  }
});

test("W1-T11164 criterion 4: a lost choice stands down naming it when the head is current or a round holds it", async () => {
  for (const opts of [{ behind: 0, roundHolds: false }, { behind: 3, roundHolds: true }]) {
    const f = fixture({ ...opts, artifacts: { total_count: 0, artifacts: [] } });
    for (let pass = 0; pass < 2; pass++) {
      const row = await f.pass();
      assert.match(String(row.reason), new RegExp(`published no coverage-ledger-choice-${RUN}`));
      assert.match(String(row.reason), /no fix dispatched/);
    }
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.updates, []);
    assert.deepEqual(f.dispatched, [], "a stand-down holds every pass, never a fix worker");
    assert.equal(f.ledger.some(r => r[LEDGER_CANCEL_RERUN_FIELD] === true), false, "no remedy was spent");
  }
});

test("W1-T11164: only a red that is wholly the named cancellation is claimed", () => {
  assert.equal(coverageLedgerCancellationOnly([RATCHET, GATE], ["ci-gate"], []), RATCHET);
  assert.equal(coverageLedgerCancellationOnly([RATCHET], ["coverage-ratchet"], ["coverage-ledger"]), RATCHET);
  assert.equal(coverageLedgerCancellationOnly([RATCHET, LEDGER_CANCELLED, GATE],
    ["ci-gate", "coverage-ledger"], ["coverage-ledger"]), RATCHET);
  assert.equal(coverageLedgerCancellationOnly([RATCHET, { ...LEDGER_CANCELLED, conclusion: "FAILURE" }, GATE],
    ["ci-gate", "coverage-ledger"], ["coverage-ledger"]), undefined,
  "a failed coverage-ledger companion is not explained by the cancellation");
  assert.equal(coverageLedgerCancellationOnly([RATCHET, LEDGER_CANCELLED, GATE],
    ["ci-gate", "coverage-ledger"], []), undefined,
  "the companion must also be named as cancelled by the rollup");
  const annotated = { ...RATCHET, logTail: "", annotations: [{ message:
    "coverage-ratchet: coverage-ledger-cancelled — the coverage ledger job was cancelled at its ceiling", from_passing_test: false }] };
  assert.equal(coverageLedgerCancellationOnly([annotated], [], []), annotated);
  // Not named: the ordinary shard-never-ran text.
  assert.equal(coverageLedgerCancellationOnly([{ ...RATCHET, logTail: "coverage-ratchet: the shard matrix never ran" }], [], []), undefined);
  // Another real failure rides along.
  assert.equal(coverageLedgerCancellationOnly([RATCHET, GATE, { name: "ci", logTail: "not ok 3 - x", conclusion: "FAILURE" }], [], []), undefined);
  // ci-gate names another failing check.
  assert.equal(coverageLedgerCancellationOnly([RATCHET, { ...GATE, logTail: `${GATE.logTail}\n  - unwired-gate` }], [], []), RATCHET,
    "the list ends at the exit line, so a later item is not part of it");
  const otherListed = { ...GATE, logTail: GATE.logTail.replace("  - coverage-ratchet", "  - coverage-ratchet\n  - lint") };
  assert.equal(coverageLedgerCancellationOnly([RATCHET, otherListed], [], []), undefined);
  // Another cancellation or another red required check.
  assert.equal(coverageLedgerCancellationOnly([RATCHET], [], ["ci-shard (1/8)"]), undefined);
  assert.equal(coverageLedgerCancellationOnly([RATCHET], ["lint"], []), undefined);
});

test("W1-T17017: the ledger-cancel remedy claim survives ledger rotation, so a repeat at that head takes the ordinary path", async (t) => {
  // A marker-free poll of the same head becomes its one pr@head sweep.disposed row at rotation (ledger.ts PASS 3), so a claim
  // carried only as a field on sweep.disposed was dropped and a repeated cancellation was re-run a second time.
  const f = fixture();
  await f.pass();
  assert.deepEqual(f.writes, [RERUN]);
  assert.ok(f.ledger.some(r => r.step === LEDGER_CANCEL_CLAIM_STEP && r.head_sha === HEAD && r.pr_url === f.pr.prUrl), "the claim is its own step");
  const poll = { step: "sweep.disposed", run_id: "poll", task_id: TASK, pr_number: PR, head_sha: HEAD, disposition: "wait", acted: false };
  const noise = Array.from({ length: 250 }, (_, n) => ({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) }));
  const ledgerPath = join(ownedFixtureDir(t, "ledger-cancel-rotation").dir, "ledger.ndjson");
  writeFileSync(ledgerPath, [...f.ledger, poll, poll, ...noise].map(row => JSON.stringify(row)).join("\n") + "\n");
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 2000 }).rotated, true);
  const live = readLedgerLines(ledgerPath);
  assert.equal(live.some(row => row.run_id === "noise-0"), false, "the rotation really archived rows");
  f.ledger.splice(0, f.ledger.length, ...live);

  await f.pass();
  assert.deepEqual(f.writes, [RERUN], "the claim outlived rotation: one rerun per head");
  assert.equal(f.dispatched.length, 1, "the ordinary blocked-CI path decides the repeat");
});
