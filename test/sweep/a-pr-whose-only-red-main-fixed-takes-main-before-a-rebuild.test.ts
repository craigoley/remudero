import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";

import type { Config } from "#src/lib/config.js";
import type { Plan } from "#src/lib/plan.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { originWithClone } from "#test/helpers/git-repo.js";
import {
  HELD_REBUILD_RATIONALE_RE, heldRebuildOf, heldRebuildsOfTaskText, PARKED_PR_REMEDY_STEP, takeParkedPrRemedy,
  type HeldRebuild, type ParkedPrHost,
} from "#src/lib/parked-pr-remedy.js";
import {
  buildSweepEffects, DESIGN_HOLD_MAIN_ADOPTION_FIELD, designHoldMainAdoptionDeferred, HELD_ESCALATION_SLO_MS, runSweep, type OpenPrView, type SweepDeps,
  readMainHeldRebuilds, restMainInheritanceReads, type UpdateBranchOutcome,
} from "#src/lib/sweep.js";

// W1-T15108: core #21068 (W1-T14905) was green but for one red step main had already fixed. Its fix round stood down on
// "fix needs design at this exact head", and at 06:32:20Z on 2026-11-27 a pass whose main-adoption decision was
// "updater-unavailable" closed it and filed held rebuild W1-T15095; at 06:47:27Z another pass filed W1-T15101 for the same
// head. An unspent main adoption now waits for a pass that takes it, and one head gets one rebuild.

type Row = { step: string } & Record<string, unknown>;

const TASK = "W1-T15108-FIXTURE";
const PR = 21068;
const PR_URL = `https://github.com/o/remudero/pull/${PR}`;
const HEAD = "2106800".padEnd(40, "1");
const MAIN = "a".repeat(40);
const NOW = Date.parse("2026-11-27T06:32:20Z");
const CHECK = "comment-load-ratchet";
const CLAIMS = ["the first criterion holds", "the second criterion holds"];
const SHARD_REL = `plan/tasks.d/${TASK}-a-fixture-task.yaml`;
const shard = [`- id: ${TASK}`, "  title: \"A fixture task\"", "  repo: remudero", "  files:", "    - src/x.ts", "  status: queued",
  "  attempts: 0", "  acceptance:", ...CLAIMS.flatMap(c => [`    - claim: "${c}"`, `      proof: "grep: ${c} in src/x.ts"`]),
  "  rationale: |", "    WHY: a fixture.", ""].join("\n");

function parkedHost(rebuilds: () => readonly HeldRebuild[] = () => []) {
  const landed: { relPath: string; content: string }[][] = [];
  const closed: string[] = [];
  let next = 95000;
  const h: ParkedPrHost = {
    readTaskShard: async (id) => id === TASK
      ? { outcome: "read", shard: { relPath: SHARD_REL, text: shard }, target: { owner: "o", repo: "remudero", checkoutDir: "/unused/checkout" } }
      : { outcome: "refused", reason: "task-absent" },
    reserveTaskId: () => `W1-T${++next}`,
    landTaskFiles: async (files) => { landed.push(files.map(f => ({ relPath: f.relPath, content: f.content }))); return { prUrl: "https://github.com/o/remudero/pull/99998" }; },
    closePr: async (prUrl) => { closed.push(prUrl); },
    readHeldRebuilds: () => rebuilds(),
  };
  return { h, landed, closed };
}

const view = (over: Partial<OpenPrView> = {}): OpenPrView => ({
  prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD, checksState: "red", reviewState: "pending", unmetCriteria: [],
  priorStrikes: 1, autoMergeArmed: false, lastActivityAt: new Date(NOW).toISOString(),
  ciFailures: [{ name: CHECK, logTail: "expiring-fixture-census: 2 crossings [inherited from the base]" }], ...over,
});

/** The fix round that stood down on the design hold, `ageMs` before NOW; it covers the one red check. */
function designRows(ageMs = 2000): Row[] {
  const common = { task_id: TASK, head_sha: HEAD, run_id: "DESIGN-ROUND", host: "fixture-host", actor_pid: 777 };
  const round = { ...common, round_id: "DESIGN-ROUND:1", repair_pr_url: PR_URL };
  return [
    { ...round, step: "fix.dispatch", ts: new Date(NOW - ageMs - 2000).toISOString(), mode: "ci-log" },
    { ...common, step: "fix.needs_design", ts: new Date(NOW - ageMs).toISOString(), contract_revision: "contract-A",
      reason: "the remedy for this red is upstream, reachable only by taking main", covers_checks: [CHECK] },
    { ...round, step: "fix.done", ts: new Date(NOW - ageMs + 1000).toISOString(), fix_outcome: "NEEDS_DESIGN", subtype: "success" },
  ];
}

/** A pass; `light` has no branch updater, as the 06:32:20Z pass had none. */
function sweepWorld(rows: Row[], parked: ParkedPrHost, opts: { behind?: number; light?: boolean } = {}) {
  const state = { escalated: 0, dispatched: 0, refreshed: 0 };
  const deps: SweepDeps = {
    ledgerPath: "/unused/w1-t15108-ledger", runId: "W1-T15108-test", now: () => NOW,
    readLedger: () => rows, readHeadContractRefreshHistory: async () => ({ complete: true, lines: rows }),
    appendLine: (_path, row) => { rows.push(row as Row); },
    fixProgressJudge: async () => ({ verdict: "continue", reason: "the judge permits another round" }),
    readTaskContractRevision: () => "contract-A",
    readMainTip: async () => MAIN,
    behindMainByPr: new Map([[PR, opts.behind ?? 3]]),
    updateBranch: async (): Promise<UpdateBranchOutcome> => { state.refreshed++; return "updated"; },
    arm: () => {}, close: () => {},
    escalate: () => { state.escalated++; },
    dispatchFix: () => { state.dispatched++; },
    claimFixAdmission: () => ({ admitted: true }),
    parkedPr: parked,
  };
  // The production light pass: no updater, and the light repair surface (src/cli/commands/sweep.ts).
  if (opts.light === true) { delete deps.updateBranch; deps.repairAdmissionSurface = "light"; }
  return { deps, state, remedies: () => rows.filter(r => r.step === PARKED_PR_REMEDY_STEP) };
}

/**
 * The production main reads (buildSweepEffects wires restMainInheritanceReads on every pass) over a GitHub that answers the
 * head-to-main-tip compare with `status`; every other read is unanswered, as a read that fails.
 */
function mainReads(status: "ahead" | "identical" | "behind" | "diverged" | "unreadable", calls: string[] = []) {
  return restMainInheritanceReads("o", "remudero", async args => {
    calls.push(args.join(" "));
    if (status !== "unreadable" && args[1] === `repos/o/remudero/compare/${MAIN}...${HEAD}`) return { status };
    throw new Error(`no fixture answer for ${args.join(" ")}`);
  });
}

const lastDisposed = (rows: Row[]) => rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === PR)!;

test("W1-T15108 criterion 1: an unspent main adoption on a light pass files no close-and-rebuild", async () => {
  const parked = parkedHost();
  const rows = designRows();
  const light = sweepWorld(rows, parked.h, { light: true });
  await runSweep([view()], light.deps);
  assert.deepEqual(light.remedies(), [], "no parked-PR remedy runs on the pass that cannot take main");
  assert.deepEqual(parked.closed, [], "the pull request is not closed");
  assert.equal(parked.landed.length, 0, "no rebuild is filed");
  assert.equal(light.state.escalated, 0, "no person is asked while main is untaken");
  const disposed = lastDisposed(rows);
  assert.equal(disposed.disposition, "wait");
  assert.equal(disposed.design_hold_main_adoption_decision, "updater-unavailable");
  assert.match(String(disposed.reason), /is unspent but this pass cannot take it \(updater-unavailable\) — waiting for a pass that takes main/);

  // The next pass that has an updater takes main, the adoption that was unspent.
  const full = sweepWorld(rows, parked.h);
  await runSweep([view()], full.deps);
  assert.equal(full.state.refreshed, 1, "the following full pass takes main into the branch");
  assert.equal(lastDisposed(rows).design_hold_main_adoption_decision, "due");
  assert.deepEqual(parked.closed, []);

  for (const [decision, configure] of [
    ["main-tip-unavailable", (d: SweepDeps) => { d.readMainTip = async () => undefined; }],
    ["distance-unavailable", (d: SweepDeps) => { d.behindMainByPr = new Map(); }],
    ["updater-unavailable", (d: SweepDeps) => { delete d.updateBranch; }],
  ] as const) {
    for (const light of [true, false]) {
      const p = parkedHost();
      const r = designRows();
      const w = sweepWorld(r, p.h, { light });
      configure(w.deps);
      await runSweep([view()], w.deps);
      // A light pass has no updater, so it names that decision first whatever else is unavailable.
      assert.equal(lastDisposed(r).design_hold_main_adoption_decision, light ? "updater-unavailable" : decision);
      assert.equal(lastDisposed(r).disposition, "wait", `${decision} (${light ? "light" : "full"} pass) waits`);
      assert.match(String(lastDisposed(r).reason), new RegExp(light ? "updater-unavailable" : decision),
        "the wait names its transient decision");
      assert.deepEqual(w.remedies(), [], `${decision} (${light ? "light" : "full"} pass) takes no parked-PR remedy`);
      assert.deepEqual(p.closed, [], `${decision} (${light ? "light" : "full"} pass) closes nothing`);
    }
  }

  // A full pass whose one adoption went to another held pull request leaves this one open for a later pass.
  const second = { prNumber: PR + 1, prUrl: `https://github.com/o/remudero/pull/${PR + 1}`, taskId: TASK, headSha: "c".repeat(40) };
  const p = parkedHost();
  const r: Row[] = [...designRows(), ...designRows().map(row => ({ ...row, head_sha: second.headSha,
    ...(row.repair_pr_url === undefined ? {} : { repair_pr_url: second.prUrl }) }))];
  const w = sweepWorld(r, p.h);
  w.deps.behindMainByPr = new Map([[PR, 3], [PR + 1, 3]]);
  await runSweep([view(), view(second)], w.deps);
  assert.equal(w.state.refreshed, 1, "one adoption per pass");
  assert.equal(r.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR + 1)?.design_hold_main_adoption_decision,
    "pass-budget-spent");
  assert.equal(r.findLast(row => row.step === "sweep.disposed" && row.pr_number === PR + 1)?.disposition, "wait");
  assert.deepEqual(p.closed, [], "the pull request whose adoption the budget held back is not closed");
});

test("W1-T15108 criterion 2: close-and-rebuild waits for the main adoption, bounded by the held-escalation SLO", async () => {
  const young = parkedHost();
  const youngRows = designRows();
  await runSweep([view()], sweepWorld(youngRows, young.h, { light: true }).deps);
  assert.deepEqual(young.closed, [], "a hold younger than the SLO waits for the adoption");

  const old = parkedHost();
  const oldRows = designRows(HELD_ESCALATION_SLO_MS + 60_000);
  const w = sweepWorld(oldRows, old.h, { light: true });
  await runSweep([view()], w.deps);
  assert.deepEqual(w.remedies().map(r => [r.remedy, r.outcome]), [["close-and-rebuild", "taken"]],
    "past the SLO today's ladder acts");
  assert.deepEqual(old.closed, [PR_URL]);

  const attempted = parkedHost();
  const attemptedRows: Row[] = [...designRows(), { step: "sweep.disposed", pr_number: PR, [DESIGN_HOLD_MAIN_ADOPTION_FIELD]: "conflict" }];
  await runSweep([view()], sweepWorld(attemptedRows, attempted.h, { light: true }).deps);
  assert.deepEqual(attempted.closed, [PR_URL], "after the one adoption was attempted the pull request is closed for a rebuild");
});

test("W1-T15108 criterion 3: a head at main or with an attempted adoption keeps today's remedy", async () => {
  const atMain = parkedHost();
  const atMainRows = designRows();
  const m = sweepWorld(atMainRows, atMain.h, { behind: 0, light: true });
  await runSweep([view()], m.deps);
  assert.equal(lastDisposed(atMainRows).design_hold_main_adoption_decision, "updater-unavailable");
  assert.deepEqual(m.remedies().map(r => r.remedy), ["close-and-rebuild"], "a head at main has nothing to take");
  assert.deepEqual(atMain.closed, [PR_URL]);

  const fullAtMain = parkedHost();
  const fullRows = designRows();
  await runSweep([view()], sweepWorld(fullRows, fullAtMain.h, { behind: 0 }).deps);
  assert.equal(lastDisposed(fullRows).design_hold_main_adoption_decision, "not-behind");
  assert.deepEqual(fullAtMain.closed, [PR_URL]);

  const spent = { step: "sweep.disposed", pr_number: PR, [DESIGN_HOLD_MAIN_ADOPTION_FIELD]: "updated" };
  assert.equal(designHoldMainAdoptionDeferred("updater-unavailable", { prNumber: PR }, [], 3), true);
  assert.equal(designHoldMainAdoptionDeferred("pass-budget-spent", { prNumber: PR }, [], undefined), true);
  assert.equal(designHoldMainAdoptionDeferred("updater-unavailable", { prNumber: PR }, [spent], 3), false, "already attempted");
  assert.equal(designHoldMainAdoptionDeferred("updater-unavailable", { prNumber: PR }, [], 0), false, "at main");
  for (const decision of ["due", "not-behind", "already-attempted", "contract-amended"]) {
    assert.equal(designHoldMainAdoptionDeferred(decision, { prNumber: PR }, [], 3), false, decision);
  }
});

test("W1-T15108 criterion 4: one rebuild per closed pull request head", async t => {
  const pr = { prNumber: PR, prUrl: PR_URL, headSha: HEAD, taskId: TASK, unmetCriteria: [] };
  const decision = { remedy: "close-and-rebuild" as const, reason: "the design hold covers every red check", inputCriteria: [] };
  const ctx = (cause: string, rows: Row[]) => ({ runId: "W1-T15108-test", ledgerTaskId: TASK, nowIso: new Date(NOW).toISOString(),
    cause, text: "fix needs design at this exact head", append: (row: Row) => { rows.push(row); } });

  // The first pass files the rebuild; the held task's own text names the pull request and head.
  const first = parkedHost();
  const firstRows: Row[] = [];
  const filed = await takeParkedPrRemedy(pr, decision, firstRows, first.h, ctx("needs-design", firstRows));
  assert.equal(first.landed.length, 1);
  const held = heldRebuildsOfTaskText(first.landed[0]![0]!.content);
  assert.deepEqual(held, [{ id: filed.heldTaskId, prUrl: PR_URL, headSha: HEAD }]);

  // A second pass under another cause, with the first row in its ledger view, reuses it.
  const second = parkedHost();
  const secondRows = [...firstRows];
  const reused = await takeParkedPrRemedy(pr, decision, secondRows, second.h, ctx("escalated:refused-escalate", secondRows));
  assert.equal(second.landed.length, 0, "no second rebuild under another cause");
  assert.equal(reused.heldTaskId, filed.heldTaskId);

  // A merged landing is absent from the queue, so the production reader finds the held task on target origin/main.
  const fixture = ownedFixtureDir(t, "w1-t15108-main");
  const main = originWithClone(join(fixture.dir, "checkout"), { scope: t,
    seed: { [first.landed[0]![0]!.relPath]: first.landed[0]![0]!.content } });
  const third = parkedHost();
  third.h.readTaskShard = async () => ({ outcome: "read", shard: { relPath: SHARD_REL, text: shard },
    target: { owner: "o", repo: "remudero", checkoutDir: main.clone.dir } });
  third.h.readHeldRebuilds = async target => readMainHeldRebuilds(target!.checkoutDir);
  const thirdRows: Row[] = [];
  const found = await takeParkedPrRemedy(pr, decision, thirdRows, third.h, ctx("needs-design", thirdRows));
  assert.equal(third.landed.length, 0, "no second rebuild for the same head after its queue file merges");
  assert.equal(found.heldTaskId, filed.heldTaskId);
  assert.deepEqual(third.closed, [PR_URL], "reusing a main-held rebuild also closes its pull request");
  assert.equal(thirdRows.at(-1)?.reused, true);
  assert.deepEqual(await readMainHeldRebuilds(main.clone.dir), held, "the actual origin/main reader finds the held rebuild");

  // A close failure leaves the queued task available, but does not record a taken row that could suppress the retry.
  const closeRetry = parkedHost(() => held);
  const closeRetryRows: Row[] = [];
  const closePr = closeRetry.h.closePr;
  let closeAttempts = 0;
  closeRetry.h.closePr = async (url, comment) => {
    closeAttempts++;
    if (closeAttempts === 1) throw new Error("temporary close failure");
    await closePr(url, comment);
  };
  const refusedClose = await takeParkedPrRemedy(pr, decision, closeRetryRows, closeRetry.h, ctx("needs-design", closeRetryRows));
  assert.match(String(refusedClose.error), /temporary close failure/);
  assert.equal(closeRetryRows.at(-1)?.outcome, "refused", "a close failure stays retryable");
  const retriedClose = await takeParkedPrRemedy(pr, decision, closeRetryRows, closeRetry.h, ctx("needs-design", closeRetryRows));
  assert.equal(retriedClose.heldTaskId, filed.heldTaskId);
  assert.deepEqual(closeRetry.closed, [PR_URL], "the next pass retries closing the PR for the same held rebuild");

  // If landing errored after the held rebuild appeared in the queue, the next pass reuses it and closes the PR.
  const landingRetry = parkedHost();
  const landingRetryRows: Row[] = [];
  landingRetry.h.landTaskFiles = async () => ({ error: "temporary landing failure" });
  const landingError = await takeParkedPrRemedy(pr, decision, landingRetryRows, landingRetry.h, ctx("needs-design", landingRetryRows));
  assert.match(String(landingError.error), /temporary landing failure/);
  landingRetry.h.readHeldRebuilds = () => held;
  const recovered = await takeParkedPrRemedy(pr, decision, landingRetryRows, landingRetry.h, ctx("needs-design", landingRetryRows));
  assert.equal(recovered.heldTaskId, filed.heldTaskId);
  assert.deepEqual(landingRetry.closed, [PR_URL], "a queued rebuild after a landing error still closes the PR on retry");

  // A rebuild for another head files a new one.
  const other = parkedHost(() => held);
  await takeParkedPrRemedy({ ...pr, headSha: "b".repeat(40) }, decision, [], other.h, ctx("needs-design", []));
  assert.equal(other.landed.length, 1, "another head is another rebuild");

  // Both writers' rationales parse; a task without a rebuild title is not one.
  const plan = heldRebuildOf({ id: "W1-T1", title: "Rebuild the plan filing of pull request 7 (held rebuild)",
    rationale: `REBUILD of the plan filing ${PR_URL}, filed by the sweep (W1-T13047) at ${HEAD}: a reason.\n` });
  assert.deepEqual(plan, { id: "W1-T1", prUrl: PR_URL, headSha: HEAD });
  assert.equal(HELD_REBUILD_RATIONALE_RE.exec("not a rebuild rationale"), null);
  assert.equal(HELD_REBUILD_RATIONALE_RE.exec(`REBUILD of ${PR_URL}, filed by the sweep (W1-T12709) from ${PR_URL} at ${HEAD}: reason`)?.[2], PR_URL,
    "a held rebuild rationale with its pull request and head is recognized");
  assert.equal(heldRebuildOf({ id: "W1-T2", title: "Task (held rebuild)", rationale: "not a rebuild rationale" }), undefined,
    "a held rebuild task with a malformed rationale is refused");
  assert.equal(heldRebuildOf({ ...(parse(first.landed[0]![0]!.content) as Row[])[0], title: "A fixture task" }), undefined);
});

test("W1-T15108 criterion 4: the sweep's own host reads a held rebuild still waiting in the landing queue", async t => {
  // The first pass's rebuild waits in the task-files landing queue and its ledger row is outside this pass's view.
  const first = parkedHost();
  const decision = { remedy: "close-and-rebuild" as const, reason: "the design hold covers every red check", inputCriteria: [] };
  const filed = await takeParkedPrRemedy({ prNumber: PR, prUrl: PR_URL, headSha: HEAD, taskId: TASK, unmetCriteria: [] }, decision, [],
    first.h, { runId: "W1-T15108-test", ledgerTaskId: TASK, nowIso: new Date(NOW).toISOString(), cause: "needs-design",
      text: "fix needs design at this exact head", append: () => {} });
  const { relPath, content } = first.landed[0]![0]!;
  const root = ownedFixtureDir(t, "w1-t15108-queue").dir;
  const staged = join(root, "state", "task-files-landing-pending", relPath);
  mkdirSync(dirname(staged), { recursive: true });
  writeFileSync(staged, content);
  writeFileSync(`${staged}.meta.json`, JSON.stringify({ baseBlob: null }));
  const plan = { tasks: [], byId: new Map() } as unknown as Plan;
  const effects = buildSweepEffects({
    owner: "o", repo: "remudero", repoRoot: join(root, "not-cloned"), config: { root, claudeBin: "/bin/true" } as Config,
    plan, reloadPlanForFixImpl: () => plan, ledgerPath: join(root, "state", "ledger.ndjson"), runId: "W1-T15108-test", log: () => {},
    readJsonImpl: async args => { throw new Error(`the queue read makes no API call: ${args.join(" ")}`); },
  });
  // No checkout is cloned, so only the queue can name the rebuild.
  const read = await effects.parkedPr!.readHeldRebuilds!({ owner: "o", repo: "remudero", checkoutDir: join(root, "not-cloned") });
  assert.deepEqual(read, [{ id: filed.heldTaskId, prUrl: PR_URL, headSha: HEAD }]);
});

test("W1-T15108 criterion 1: an unspent main adoption on a light pass files no close-and-rebuild, read as production reads it", async () => {
  // The production light pass reads no distance for a red pull request (src/cli/commands/sweep.ts), so the hold's place
  // against main is the one compare of the head with the main tip this pass read.
  const parked = parkedHost();
  const rows = designRows();
  const light = sweepWorld(rows, parked.h, { light: true });
  light.deps.behindMainByPr = new Map();
  light.deps.mainInheritance = mainReads("diverged");
  await runSweep([view()], light.deps);
  assert.equal(lastDisposed(rows).design_hold_main_adoption_decision, "updater-unavailable");
  assert.equal(lastDisposed(rows).disposition, "wait", "a head that lacks the main tip waits for a pass that takes main");
  assert.deepEqual(parked.closed, []);
  assert.equal(parked.landed.length, 0);

  // A compare that cannot be read leaves the distance unknown: the claim's transient decision waits, it is never closed.
  const unread = parkedHost();
  const unreadRows = designRows();
  const u = sweepWorld(unreadRows, unread.h, { light: true });
  u.deps.behindMainByPr = new Map();
  u.deps.mainInheritance = mainReads("unreadable");
  await runSweep([view()], u.deps);
  assert.equal(lastDisposed(unreadRows).disposition, "wait");
  assert.match(String(lastDisposed(unreadRows).reason),
    /cannot take it \(updater-unavailable; the head's compare with main's tip could not be read: no fixture answer/);
  assert.deepEqual(unread.closed, []);
});

test("W1-T15108 criterion 1: an unspent main adoption on a light pass files no close-and-rebuild, and an amendment hold names it", async () => {
  // The fix lane routes a contract report to an amendment (src/cli/commands/fix.ts, needs_design_remedy "amendment-proposed").
  const parked = parkedHost();
  const rows = designRows().map(row => row.step === "fix.needs_design"
    ? { ...row, needs_design_kind: "contract", needs_design_remedy: "amendment-proposed" } : row);
  const light = sweepWorld(rows, parked.h, { light: true });
  light.deps.behindMainByPr = new Map();
  light.deps.mainInheritance = mainReads("diverged");
  await runSweep([view()], light.deps);
  const disposed = lastDisposed(rows);
  assert.equal(disposed.design_hold_main_adoption_decision, "updater-unavailable");
  assert.equal(disposed.disposition, "wait");
  assert.match(String(disposed.reason), /^fix needs a task contract amendment at this exact head .*a changed contract releases this head/,
    "the amendment hold keeps its own reason");
  assert.match(String(disposed.reason), /is unspent but this pass cannot take it \(updater-unavailable\)/,
    "the wait names the transient decision as well");
  assert.deepEqual(light.remedies(), []);
  assert.deepEqual(parked.closed, []);
});

test("W1-T15108 criterion 2: close-and-rebuild waits for the main adoption, bounded by the held-escalation SLO — on one main reading", async () => {
  // GitHub's symbolic compare (src/lib/tick-read-worker.ts) answered zero before a merge that this pass's main tip holds.
  const full = parkedHost();
  const rows = designRows();
  const calls: string[] = [];
  const w = sweepWorld(rows, full.h, { behind: 0 });
  w.deps.mainInheritance = mainReads("diverged", calls);
  await runSweep([view()], w.deps);
  assert.deepEqual(full.closed, [], "no close before the adoption");
  assert.equal(full.landed.length, 0, "no rebuild before the adoption");
  assert.equal(lastDisposed(rows).design_hold_main_adoption_decision, "due", "a head behind the newer main takes it");
  assert.equal(w.state.refreshed, 1);
  assert.ok(calls.includes(`api repos/o/remudero/compare/${MAIN}...${HEAD}`), "the head is compared with the main tip this pass read");

  const light = parkedHost();
  const lightRows = designRows();
  const l = sweepWorld(lightRows, light.h, { behind: 0, light: true });
  l.deps.mainInheritance = mainReads("diverged");
  await runSweep([view()], l.deps);
  assert.equal(lastDisposed(lightRows).disposition, "wait");
  assert.deepEqual(light.closed, [], "a light pass waits for the adoption too");
  assert.equal(light.landed.length, 0);
});

test("W1-T15108 criterion 3: a head at main or with an attempted adoption keeps today's remedy, with the light pass's own inputs", async () => {
  // The light pass supplies no distance for this red pull request; its head holds the main tip, so it is decided as on the base.
  const atMain = parkedHost();
  const rows = designRows();
  const m = sweepWorld(rows, atMain.h, { light: true });
  m.deps.behindMainByPr = new Map();
  m.deps.mainInheritance = mainReads("ahead");
  await runSweep([view()], m.deps);
  assert.equal(lastDisposed(rows).design_hold_main_adoption_decision, "updater-unavailable");
  assert.deepEqual(m.remedies().map(r => r.remedy), ["close-and-rebuild"], "a head at the main tip has nothing to take");
  assert.deepEqual(atMain.closed, [PR_URL]);

  const identical = parkedHost();
  const identicalRows = designRows();
  const i = sweepWorld(identicalRows, identical.h, { light: true });
  i.deps.behindMainByPr = new Map();
  i.deps.mainInheritance = mainReads("identical");
  await runSweep([view()], i.deps);
  assert.deepEqual(identical.closed, [PR_URL], "a head that is the main tip is decided as before");

  // A zero distance that the main tip agrees with is decided as before, too.
  const zero = parkedHost();
  const zeroRows = designRows();
  const z = sweepWorld(zeroRows, zero.h, { behind: 0 });
  z.deps.mainInheritance = mainReads("ahead");
  await runSweep([view()], z.deps);
  assert.equal(lastDisposed(zeroRows).design_hold_main_adoption_decision, "not-behind");
  assert.deepEqual(zero.closed, [PR_URL]);
});

test("W1-T15108 criterion 4: one rebuild per closed pull request head, across a task destination switch", async t => {
  // The first rebuild was filed in the ops catalog the switch named, merged and left the queue; an operator then took
  // "task" off the switch, so new tasks go public again while the first rebuild stays where it was filed.
  const first = parkedHost();
  const decision = { remedy: "close-and-rebuild" as const, reason: "the design hold covers every red check", inputCriteria: [] };
  const pr = { prNumber: PR, prUrl: PR_URL, headSha: HEAD, taskId: TASK, unmetCriteria: [] };
  const ctx = (rows: Row[]) => ({ runId: "W1-T15108-test", ledgerTaskId: TASK, nowIso: new Date(NOW).toISOString(),
    cause: "needs-design", text: "fix needs design at this exact head", append: (row: Row) => { rows.push(row); } });
  const filed = await takeParkedPrRemedy(pr, decision, [], first.h, ctx([]));
  const { relPath, content } = first.landed[0]![0]!;
  const root = ownedFixtureDir(t, "w1-t15108-destination").dir;
  mkdirSync(join(root, "state"), { recursive: true });
  originWithClone(join(root, "repos", "remudero-ops"), { scope: t, seed: { [relPath]: content } });
  const switchFile = join(root, "state", "plan-destination.json");
  writeFileSync(switchFile, JSON.stringify({ repository: "o/remudero-ops", kinds: ["task"] }));
  const plan = { tasks: [], byId: new Map() } as unknown as Plan;
  const effects = buildSweepEffects({
    owner: "o", repo: "remudero", repoRoot: join(root, "not-cloned"), config: { root, claudeBin: "/bin/true" } as Config,
    plan, reloadPlanForFixImpl: () => plan, ledgerPath: join(root, "state", "ledger.ndjson"), runId: "W1-T15108-test", log: () => {},
    readJsonImpl: async args => { throw new Error(`the held-rebuild read makes no API call: ${args.join(" ")}`); },
  });
  const publicTarget = { owner: "o", repo: "remudero", checkoutDir: join(root, "not-cloned") };
  const expected = [{ id: filed.heldTaskId, prUrl: PR_URL, headSha: HEAD }];
  assert.deepEqual(await effects.parkedPr!.readHeldRebuilds!(publicTarget), expected, "found while the switch sends tasks to ops");

  for (const edited of [{ repository: "o/remudero-ops", kinds: ["decision"] }, { repository: "o/remudero-ops", kinds: [] }]) {
    writeFileSync(switchFile, JSON.stringify(edited));
    assert.deepEqual(await effects.parkedPr!.readHeldRebuilds!(publicTarget), expected,
      `found after the switch is edited to ${JSON.stringify(edited.kinds)}`);
    // The second pass, whose ledger view lacks the first row, reuses the first rebuild.
    const second = parkedHost();
    second.h.readHeldRebuilds = target => effects.parkedPr!.readHeldRebuilds!(target);
    const rows: Row[] = [];
    const reused = await takeParkedPrRemedy(pr, decision, rows, second.h, ctx(rows));
    assert.equal(second.landed.length, 0, "no second rebuild for the same head after the switch");
    assert.equal(reused.heldTaskId, filed.heldTaskId);
  }
});
