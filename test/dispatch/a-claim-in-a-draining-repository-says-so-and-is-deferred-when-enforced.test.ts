import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { dispatchClaimRef, parseClaimAnchorMessage } from "#src/lib/dispatch-claim.js";
import { claimDrainAdvice, computeFlowAllocation, type FlowAllocationMode } from "#src/lib/flow-allocation.js";
import { defaultInstance } from "#src/lib/host-memory-ledger.js";
import { claimCommand, claimCommandWithCatalogs, claimHoldCommand } from "#test/dispatch/claim-command-test-api.js";
import { gitRepo, GIT_REPO_FIXTURE_IDENTITY } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const MINUTE = 60_000;
const TASK = "W1-T15015";
const REF = dispatchClaimRef(TASK);
const COUNTS = { open_pull_requests: 7, in_flight_target: 5, review_backlog: 4 };
const REASON = "restore the release pipeline";

function allocationAt(publishedAt: number, instance: string, mode: FlowAllocationMode, open = 7) {
  const published = new Date(publishedAt).toISOString();
  return computeFlowAllocation({ now: publishedAt, mode, hostWorkerBudget: 2, wipLimit: 5, snapshots: [{
    passIntervalMs: MINUTE,
    inFlight: null,
    snapshot: {
      schema: 1, instance, instanceHostUnique: false, publishedAt: published, historySince: published,
      open: { total: open, fleet: 3, operator: open - 3 }, runnableTasks: 2, runnableObservedAt: published,
      stages: {
        fleet: { checks_running: 0, awaiting_review: 3, failing: 0, ready: 0 },
        operator: { checks_running: 0, awaiting_review: 1, failing: 0, ready: open - 4 },
      },
      completions: { build: 0, review: 0, fix: 0, windowHours: 0 },
      merges: { count: 0, perHour: null, p50LeadTimeMs: null, leadTimeSamples: 0, windowHours: 0 },
    },
  }] });
}

test("W1-T15015 criterion 1: a fresh zero build share names the backlog and enforces a recorded override", () => {
  const now = Date.now();
  const instance = "core";
  const input = { allocation: allocationAt(now, instance, "enforce"), instance, now };
  assert.deepEqual(claimDrainAdvice(input), { action: "defer", counts: COUNTS });
  assert.deepEqual(claimDrainAdvice({ ...input, operatorOverrideReason: "  " }), { action: "defer", counts: COUNTS });
  assert.deepEqual(claimDrainAdvice({ ...input, operatorOverrideReason: REASON }), {
    action: "proceed", counts: COUNTS, override: { step: "claim.drain_override", instance, reason: REASON, ...COUNTS },
  });
  assert.deepEqual(claimDrainAdvice({ ...input, allocation: allocationAt(now, instance, "enforce", 4) }), { action: "proceed" });
});

function claimFixture(t: TestContext, onAdvice?: (ledger: string) => void) {
  const origin = gitRepo({ bare: true, scope: t, kind: "claim-flow-origin" });
  const checkout = gitRepo({ scope: t, kind: "claim-flow-client" });
  checkout.addRemote("origin", origin.dir);
  checkout.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  checkout.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const root = ownedFixtureDir(t, "claim-flow-instance").dir;
  const stateDir = join(root, "state");
  const owner = basename(dirname(origin.dir));
  const repo = basename(origin.dir);
  const repository = `${owner}/${repo}`;
  const now = Date.now();
  const instance = defaultInstance(root).name;
  mkdirSync(stateDir);
  const targetPath = join(stateDir, "daemon-target.json");
  writeFileSync(targetPath, JSON.stringify({ owner, repo, isSelf: false, checkoutRoot: checkout.dir }));
  const start = new Date(now - 4 * MINUTE);
  utimesSync(targetPath, start, start);
  const ledger = join(stateDir, "ledger.ndjson");
  const out = t.mock.method(console, "log", () => {});
  const err = t.mock.method(console, "error", (line: string) => {
    if (line.includes("has 0 build lanes")) onAdvice?.(ledger);
  });
  const opts = { stateDir, isPlanned: (id: string, path?: string) => id === TASK && path === checkout.dir };
  return {
    checkout, repository, instance, ledger, stateDir, opts,
    reserve: (...args: string[]) => claimCommandWithCatalogs([TASK, ...args], opts),
    record: (mode: FlowAllocationMode, { age = 0, open = 7 } = {}) => {
      const row = { ts: new Date(now).toISOString(), step: "flow.allocation", ...allocationAt(now - age, instance, mode, open) };
      writeFileSync(ledger, `${JSON.stringify(row)}\n`);
    },
    held: () => origin.git("for-each-ref", "--format=%(objectname)", REF),
    anchor: (sha: string) => parseClaimAnchorMessage(origin.git("show", "-s", "--format=%B", sha)),
    resetClaim: () => origin.git("update-ref", "-d", REF),
    stdout: () => out.mock.calls.map(call => call.arguments[0]),
    stderr: () => err.mock.calls.map(call => call.arguments[0]),
  };
}

test("W1-T15015 criterion 2: claim defers before taking a ref and records the reason before an override", async t => {
  const fixture = claimFixture(t);
  fixture.record("enforce");
  assert.equal(await fixture.reserve(), 1);
  assert.equal(fixture.held(), "");
  assert.deepEqual(fixture.stderr(), [
    `rmd claim: ${fixture.repository} has 0 build lanes (7 open pull requests, in-flight target 5, review backlog 4)`,
    'rmd claim: deferred by flow allocation. To proceed, pass --operator-override "<reason>".',
  ]);
  for (const args of [["--operator-override"], ["--operator-override", "  "], ["--operator-override", "--drop"]]) {
    assert.equal(await fixture.reserve(...args), 2);
    assert.equal(fixture.held(), "");
  }
  assert.equal(await fixture.reserve("--operator-override", REASON), 0);
  assert.match(fixture.held(), /^[a-f0-9]{40}$/);
  const rows = readFileSync(fixture.ledger, "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  const { step, task_id, repo, instance, reason, open_pull_requests, in_flight_target, review_backlog } = rows[1];
  assert.equal(rows.length, 2);
  assert.deepEqual({ step, task_id, repo, instance, reason, open_pull_requests, in_flight_target, review_backlog }, {
    step: "claim.drain_override", task_id: TASK, repo: fixture.repository, instance: fixture.instance, reason: REASON, ...COUNTS,
  });
});

test("W1-T15015 criterion 3: absent, stale, nonzero and shadow allocations preserve the normal claim", async t => {
  const fixture = claimFixture(t);
  const cases = [
    { prepare: () => {}, advice: false },
    { prepare: () => writeFileSync(fixture.ledger, `${JSON.stringify({
      ts: new Date().toISOString(), step: "flow.allocation", mode: "enforce", instances: [],
    })}\n`), advice: false },
    { prepare: () => fixture.record("enforce", { age: 3 * MINUTE }), advice: false },
    { prepare: () => fixture.record("enforce", { open: 4 }), advice: false },
    { prepare: () => fixture.record("shadow"), advice: true },
  ];
  for (const { prepare, advice } of cases) {
    prepare();
    const stderrBefore = fixture.stderr().length;
    assert.equal(await fixture.reserve(), 0);
    assert.equal(fixture.stdout().at(-1), `claimed ${REF}`);
    assert.equal(fixture.anchor(fixture.held())?.pid, process.pid);
    assert.equal(fixture.stderr().length - stderrBefore, Number(advice));
    if (advice) assert.match(String(fixture.stderr().at(-1)), /7 open pull requests, in-flight target 5, review backlog 4/);
    fixture.resetClaim();
  }
  // The daemon's allocation cannot defer a claim for a different origin.
  fixture.record("enforce");
  const different = gitRepo({ bare: true, scope: t, kind: "claim-flow-other-origin" });
  fixture.checkout.git("remote", "set-url", "origin", different.dir);
  assert.equal(await fixture.reserve(), 0);
  assert.match(different.git("for-each-ref", "--format=%(objectname)", REF), /^[a-f0-9]{40}$/);
  assert.equal(claimCommand([TASK], { stateDir: join(fixture.stateDir, "no-instance") }, fixture.checkout.dir), 1);
  assert.match(String(fixture.stderr().at(-1)), /already claimed by another lane/);
});

test("an override whose reason cannot be recorded never takes the claim", async t => {
  const fixture = claimFixture(t, ledger => {
    renameSync(ledger, `${ledger}.previous`);
    mkdirSync(ledger);
  });
  fixture.record("enforce");
  assert.equal(await fixture.reserve("--operator-override", REASON), 1);
  assert.match(String(fixture.stderr().at(-1)), /could not record the flow allocation override/);
  assert.equal(fixture.held(), "");
});

test("holding a new claim is deferred while renewal and release of an existing claim still work", async t => {
  const fixture = claimFixture(t);
  fixture.record("enforce");
  const signals = new EventEmitter();
  assert.equal(await claimHoldCommand([TASK, "--hold"], { ...fixture.opts, signals }), 1);
  assert.equal(fixture.held(), "");
  fixture.record("shadow");
  assert.equal(await fixture.reserve(), 0);
  const held = fixture.held();
  fixture.record("enforce");
  assert.equal(claimCommand([TASK, "--renew"], fixture.opts, fixture.checkout.dir), 0);
  assert.notEqual(fixture.held(), held);
  assert.equal(claimCommand([TASK, "--drop"], fixture.opts, fixture.checkout.dir), 0);
  assert.equal(fixture.held(), "");
});
