import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import type { IssueGateway, OpenIssue } from "#src/lib/escalate.js";
import type { Plan } from "#src/lib/plan.js";
import {
  blockerDeadlineMs, blockerDwellFromLedger, blockerFields, decideSloRung, PR_BLOCKER_OWNERS, PR_BLOCKERS, priorBlockersFromLedger,
  SLO_CLIMBING_BLOCKERS, type PrBlocker, type SloRungInput, type SloRungTaken,
} from "#src/lib/pr-blocker.js";
import {
  buildSweepEffects, DEFAULT_SWEEP_POLICY, DISPOSITION_RULES, postReviewFailureHistoryDisposition,
  runSweep, type OpenPrView, type SweepDeps,
} from "#test/helpers/sweep-test.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { deriveStuckOwnedCount } from "#src/lib/adaptive-wip.js";

const MIN = 60_000;
const NOW = Date.parse("2026-10-04T12:00:00.000Z");
const stamp = (offset = 0) => new Date(NOW + offset).toISOString();

/** W1-T15382: the deadline is measured, not fixed. Twenty cleared episodes of `blocker` lasting `first`..`first + 19`
 *  minutes, each on its own PR, ended by an awaiting-arm row; their nearest-rank p95 is `first + 18` minutes. */
function clearedDwell(blocker: PrBlocker, firstMin: number, firstPr = 7000): Record<string, unknown>[] {
  return Array.from({ length: 20 }, (_, i) => {
    const start = NOW - 30 * 24 * 60 * MIN + i * 24 * 60 * MIN;
    return [
      { step: "sweep.disposed", pr_number: firstPr + i, blocker, blocker_since: stamp(start - NOW), ts: stamp(start - NOW) },
      { step: "sweep.disposed", pr_number: firstPr + i, blocker: "awaiting-arm", blocker_since: stamp(start - NOW + (firstMin + i) * MIN),
        ts: stamp(start - NOW + (firstMin + i) * MIN) },
    ];
  }).flat();
}
/** The strike ladder's measured deadline in these fixtures: the p95 of 27..46 minutes. */
const DWELL = clearedDwell("strikes-exhausted", 27);
const DEADLINE = blockerDeadlineMs(blockerDwellFromLedger(DWELL), "strikes-exhausted")!;

const input = (over: Partial<SloRungInput> = {}): SloRungInput => ({
  blocker: "strikes-exhausted", owner: "strike-ladder", reasonClass: "other",
  blockerAgeMs: DEADLINE + MIN, deadlineMs: DEADLINE, rungHistory: [], nowMs: NOW, ...over,
});

test("every blocked-ambiguous source in DISPOSITION_RULES maps to a rung with a deadline", () => {
  assert.equal(DEADLINE, 45 * MIN, "the fixture's measured deadline is the p95 of its cleared dwell");
  const sources: Array<{ source: string; blocker: PrBlocker }> = [];
  DISPOSITION_RULES.forEach((rule, i) => {
    if (rule.disposition === "blocked-ambiguous") sources.push({ source: `DISPOSITION_RULES[${i}]`, blocker: rule.blocker });
  });
  assert.ok(sources.length >= 10, "the table still carries its blocked-ambiguous rows");
  // The deriveDisposition default is unreachable through the table; it is pinned by its own literal.
  sources.push({ source: "deriveDisposition default", blocker: "other" });
  // postReviewFailureHistoryDisposition: both rows, reached through a prior that always matches.
  class AllKeys extends Set<string> { override has(): boolean { return true; } }
  class ManyThrows extends Map<string, number> { override get(): number { return 99; } }
  const postPr = { ...basePr(), checksState: "green", reviewState: "none" } as OpenPrView;
  const ceiling = postReviewFailureHistoryDisposition(postPr,
    { reviewDiffCeilingRefused: new AllKeys(), reviewRetryableThrowCounts: new Map() }, DEFAULT_SWEEP_POLICY, NOW);
  const thrown = postReviewFailureHistoryDisposition(postPr,
    { reviewDiffCeilingRefused: new Set(), reviewRetryableThrowCounts: new ManyThrows() }, DEFAULT_SWEEP_POLICY, NOW);
  for (const [source, d] of [["post-review ceiling row", ceiling], ["post-review throw row", thrown]] as const) {
    assert.equal(d?.disposition, "blocked-ambiguous", source);
    sources.push({ source, blocker: d!.blocker });
  }
  for (const { source, blocker } of sources) {
    assert.ok(SLO_CLIMBING_BLOCKERS.includes(blocker), `${source} (${blocker}) has no SLO rung`);
    const owner = PR_BLOCKER_OWNERS[blocker];
    const over = decideSloRung(input({ blocker, owner }));
    assert.notEqual(over.rung, "none", `${source} (${blocker}) takes no rung past its deadline`);
    assert.equal(over.deadlineMs, DEADLINE, source);
    assert.equal(decideSloRung(input({ blocker, owner, blockerAgeMs: DEADLINE - 1 })).rung, "none", `${source} under SLO`);
  }
  // Every owner-NONE blocker climbs, whether or not it is in the explicit set.
  for (const blocker of PR_BLOCKERS) {
    if (PR_BLOCKER_OWNERS[blocker] === "NONE") assert.notEqual(decideSloRung(input({ blocker, owner: "NONE" })).rung, "none", blocker);
  }
  // A blocker owned by a live lane that no blocked-ambiguous source carries does not climb.
  assert.equal(decideSloRung(input({ blocker: "awaiting-review", owner: "review-lane" })).rung, "none");
});

test("a no-op hold older than 45 minutes rebuilds without refreshing", () => {
  const noOp = input({ reasonClass: "no-op-hold" });
  assert.equal(decideSloRung(noOp).rung, "rebuild");
  assert.equal(decideSloRung({ ...noOp, blockerAgeMs: DEADLINE - 1 }).rung, "none");
  // The same age with an ordinary blocker climbs from refresh.
  assert.equal(decideSloRung(input()).rung, "refresh");
  // A rebuild that cannot run falls to the digest, never back to refresh.
  assert.equal(decideSloRung({ ...noOp, unavailable: ["rebuild"] }).rung, "digest");
  // Rungs already taken at this head are skipped; a rung taken at another head is not.
  const taken = (rung: SloRungTaken["rung"], atThisHead: boolean): SloRungTaken => ({ rung, atThisHead, atMs: NOW - 90 * MIN });
  assert.equal(decideSloRung(input({ rungHistory: [taken("refresh", true)] })).rung, "rebuild");
  assert.equal(decideSloRung(input({ rungHistory: [taken("refresh", true), taken("rebuild", true)] })).rung, "digest");
  assert.equal(decideSloRung(input({ rungHistory: [taken("refresh", false)] })).rung, "refresh");
  assert.equal(decideSloRung(input({ rungHistory: [taken("digest", true), taken("refresh", true), taken("rebuild", true)] })).rung, "none");
});

test("a second rebuild for the same task on the same UTC day is refused", () => {
  const rebuild = (atMs: number): SloRungTaken => ({ rung: "rebuild", atMs, atThisHead: false });
  const noOp = input({ reasonClass: "no-op-hold" });
  const sameDay = decideSloRung({ ...noOp, rungHistory: [rebuild(NOW - 3 * 60 * MIN)] });
  assert.equal(sameDay.rung, "digest");
  assert.match(sameDay.reason, /one per task per day/);
  // 11:59 UTC the day before and 12:00 today are different UTC days.
  assert.equal(decideSloRung({ ...noOp, rungHistory: [rebuild(NOW - 24 * 60 * MIN)] }).rung, "rebuild");
  assert.equal(decideSloRung({ ...noOp, rungHistory: [rebuild(Date.parse("2026-10-03T23:59:59.000Z"))] }).rung, "rebuild");
  // The lifetime cap of 2 still holds when neither rebuild is from today.
  const spent = [rebuild(NOW - 3 * 24 * 60 * MIN), rebuild(NOW - 2 * 24 * 60 * MIN)];
  const lifetime = decideSloRung({ ...noOp, rungHistory: spent });
  assert.equal(lifetime.rung, "digest");
  assert.match(lifetime.reason, /lifetime cap of 2/);
});

test("a replay of #8954's hold rows yields a rung action within 45 minutes", () => {
  // 451 hold rows over 10.2 h (~1.36 min apart), each the `sweep.disposed` row a pass wrote.
  const rows: Record<string, unknown>[] = [];
  const start = Date.parse("2026-10-04T01:32:00.000Z");
  const span = 10.2 * 60 * MIN;
  const firstActionAt: { at?: number; rung?: string } = {};
  let actions = 0;
  for (let i = 0; i < 451; i++) {
    const now = start + Math.round((span * i) / 450);
    const fields = blockerFields("strikes-exhausted", priorBlockersFromLedger(rows).get(8954), now);
    const d = decideSloRung({
      blocker: fields.blocker, owner: fields.blocker_owner, reasonClass: "no-op-hold",
      blockerAgeMs: fields.blocker_age_ms, deadlineMs: DEADLINE, rungHistory: [], nowMs: now,
    });
    if (d.rung !== "none") { actions++; firstActionAt.at ??= now; firstActionAt.rung ??= d.rung; }
    rows.push({ step: "sweep.disposed", pr_number: 8954, acted: false, ts: new Date(now).toISOString(), ...fields });
  }
  assert.ok(firstActionAt.at !== undefined, "the replay yields no rung action at all");
  assert.equal(firstActionAt.rung, "rebuild");
  assert.ok(firstActionAt.at - start <= DEADLINE + 2 * MIN, `first action ${(firstActionAt.at - start) / MIN} min in`);
  assert.ok(firstActionAt.at - start > DEADLINE, "only past the SLO");
  assert.ok(actions > 400, "once over the SLO every pass has a rung to take until one is recorded");
});

// ---- runSweep: the rung is applied and logged -------------------------------------------------

const MAIN = { sha: "main-tip", committedAt: stamp(-1000) };

function basePr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 8954, prUrl: "https://github.com/acme/remudero/pull/8954", taskId: "W1-T4270",
    headSha: "old-head", headRefName: "run-W1-T4270-1", currentMergeBaseSha: "old-main",
    checksState: "red", reviewState: "success", unmetCriteria: [],
    priorStrikes: DEFAULT_SWEEP_POLICY.strikeCap, lastActivityAt: stamp(), autoMergeArmed: false,
    ciFailures: [{ name: "coverage-shard (2/8)", logTail: "not ok 3 - a shard invariant\n" }],
    strikeHistory: [{ strike: 1, round: "fresh", unmetCount: 1, ciGreen: false }],
    ...over,
  };
}

function fixture(t: { after: (fn: () => void) => void }, ageMin: number, extraRows: Record<string, unknown>[] = [],
  dwell: Record<string, unknown>[] = DWELL) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}slo-rung-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const rows: Record<string, unknown>[] = [
    ...dwell,
    { step: "fix.dispatch", task_id: "W1-T4270", head_sha: "old-head", ts: stamp(-2000), strike: 1 },
    { step: "sweep.disposed", pr_number: 8954, blocker: "strikes-exhausted", blocker_since: stamp(-ageMin * MIN), ts: stamp(-MIN) },
    ...extraRows,
  ];
  const calls: string[] = [];
  const logs: Array<{ step: string; extra: Record<string, unknown> }> = [];
  const open: OpenIssue[] = [];
  const closed = new Set<number>();
  const issues: IssueGateway = {
    ensureLabel: () => true, listOpen: () => open,
    create: (title, body) => {
      calls.push("create");
      const url = `https://github.com/acme/remudero/issues/${open.length + 1}`;
      open.push({ number: open.length + 1, url, title, body });
      return url;
    },
    comment: () => { calls.push("comment"); },
  };
  const effects = buildSweepEffects({
    owner: "acme", repo: "remudero", repoRoot: root,
    config: { root, claudeBin: "/bin/true" } as Config,
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    ledgerPath: join(root, "ledger.ndjson"), runId: "slo-test",
    log: () => undefined, issuesImpl: issues, ghRunImpl: () => undefined, nowMsImpl: () => NOW,
    readJsonImpl: async () => ({ user: { login: "remudero-fleet[bot]" } }),
  });
  const deps: SweepDeps = {
    strikeLadder: effects.strikeLadder,
    arm: () => { calls.push("arm"); },
    close: (candidate) => { calls.push("close"); closed.add(candidate.prNumber); },
    updateBranch: () => { calls.push("refresh"); return "updated"; },
    dispatchFix: () => { calls.push("fix"); }, escalate: () => { calls.push("escalate"); },
    readLiveState: (candidate) => ({ ok: true, state: closed.has(candidate.prNumber) ? "CLOSED" : "OPEN", headSha: candidate.headSha }),
    readMainRepair: () => MAIN, readMainTip: () => MAIN.sha,
    ledgerPath: join(root, "ledger.ndjson"), runId: "slo-test",
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: stamp(), ...row }); }, now: () => NOW,
    log: (step: string, extra: Record<string, unknown>) => { logs.push({ step, extra }); },
  } as SweepDeps;
  return { rows, calls, logs, open, deps, sweep: (prs: OpenPrView[]) => runSweep(prs, deps) };
}

test("runSweep: an aged no-op hold is closed and requeued without a refresh, and logs sweep.slo_rung", async (t) => {
  // Main has moved since the last attempt, so the plain ladder would refresh this head first.
  const f = fixture(t, 50);
  await f.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.deepEqual(f.calls, ["close"], "rebuild without a refresh");
  assert.ok(f.rows.some(r => r.step === "sweep.strike_ladder.requeued" && r.pr_number === 8954));
  assert.equal(f.rows.some(r => r.step === "sweep.strike_ladder.refreshed"), false);
  const slo = f.logs.filter(l => l.step === "sweep.slo_rung");
  assert.equal(slo.length, 1);
  assert.deepEqual(slo[0].extra, { pr: 8954, blocker: "strikes-exhausted", age_min: 50, rung: "rebuild" });
});

test("runSweep: the same no-op hold inside its SLO takes the ordinary ladder and logs no slo rung", async (t) => {
  const f = fixture(t, 10);
  await f.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.deepEqual(f.calls, ["refresh"]);
  assert.equal(f.logs.some(l => l.step === "sweep.slo_rung"), false);
});

test("W1-T15382 criterion 1: each blocker class's deadline is the p95 of its own cleared dwell — runSweep reads it from the pass's ledger lines", async (t) => {
  // The same 50-minute no-op hold: past a strike ladder whose cleared dwell runs 27..46 minutes, inside one whose runs
  // 2..21 hours, and the slow history of another class leaves the strike ladder's own deadline where it was.
  const slow = clearedDwell("strikes-exhausted", 120);
  const fast = fixture(t, 50, [], [...DWELL, ...clearedDwell("conflict", 120, 8000)]);
  await fast.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.deepEqual(fast.calls, ["close"], "past its own class's p95, the hold rebuilds");
  assert.equal(fast.logs.find(l => l.step === "sweep.slo_rung")?.extra.rung, "rebuild");
  const atDeadline = fixture(t, DEADLINE / MIN, [], [...DWELL, ...clearedDwell("conflict", 120, 8000)]);
  await atDeadline.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.deepEqual(atDeadline.calls, ["refresh"], "at p95 the ordinary ladder still acts");
  assert.equal(atDeadline.logs.some(l => l.step === "sweep.slo_rung"), false, "at p95 no SLO rung is taken");
  const patient = fixture(t, 50, [], slow);
  await patient.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.deepEqual(patient.calls, ["refresh"], "inside its own class's p95, the ordinary ladder acts");
  assert.equal(patient.logs.some(l => l.step === "sweep.slo_rung"), false);
  // The pass records each cleared episode durably, so rotation cannot take its dwell away: a class change ends the
  // earlier episode when the new blocker began, and a PR's end ends its open episode. A second pass adds no copy.
  const conflictRow = { step: "sweep.disposed", pr_number: 8954, blocker: "conflict", blocker_since: stamp(-20 * MIN), ts: stamp(-30_000) };
  const endedRows = [
    { step: "sweep.disposed", pr_number: 9100, blocker: "awaiting-ci", blocker_since: stamp(-90 * MIN), ts: stamp(-80 * MIN) },
    { step: "pr.terminal", pr_number: 9100, state: "merged", merged_at: stamp(-60 * MIN), ts: stamp(-59 * MIN) },
  ];
  const recording = fixture(t, 50, [conflictRow, ...endedRows]);
  await recording.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  const clearedRows = () => recording.rows.filter(r => r.step === "sweep.blocker_cleared");
  const disposedNow = recording.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === 8954)!;
  assert.notEqual(disposedNow.blocker, "conflict", "setup sanity: the pass moved the PR to another blocker");
  const atChange = clearedRows().find(r => r.pr_number === 8954);
  assert.deepEqual({ blocker: atChange?.blocker, blocker_since: atChange?.blocker_since, cleared_at: atChange?.cleared_at },
    { blocker: "conflict", blocker_since: stamp(-20 * MIN), cleared_at: disposedNow.blocker_since },
    "the conflict episode is recorded, ending when the new blocker began");
  const atEnd = clearedRows().find(r => r.pr_number === 9100);
  assert.deepEqual({ blocker: atEnd?.blocker, dwell_ms: atEnd?.dwell_ms }, { blocker: "awaiting-ci", dwell_ms: 30 * MIN },
    "a merged PR's open episode is recorded, ending at its merge");
  const recorded = clearedRows().length;
  await recording.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.equal(clearedRows().filter(r => r.pr_number === 9100).length, 1, "a recorded episode is not written again");
  assert.ok(clearedRows().length >= recorded);
});

test("W1-T15382 criterion 2: a cold class falls back to the pooled p95, never a literal — runSweep takes no rung by age on an unmeasured deadline", async (t) => {
  const f = fixture(t, 24 * 60, [], []);
  const result = await f.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.equal(f.logs.some(l => l.step === "sweep.slo_rung"), false, "a day-old hold with no cleared dwell anywhere is not ruled stuck by age");
  assert.match(result.actions[0]!.reason, /deadline is unmeasured/);
  assert.match(String(f.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === 8954)?.reason), /deadline is unmeasured/);
  const pooled = fixture(t, 50, [], clearedDwell("conflict", 27, 8000));
  await pooled.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.equal(pooled.logs.find(l => l.step === "sweep.slo_rung")?.extra.rung, "rebuild",
    "a strike ladder with no history of its own reads the pooled p95");
});

test("runSweep: a second rebuild for the same task on the same UTC day opens the digest instead", async (t) => {
  const earlier = { step: "sweep.strike_ladder.requeued", task_id: "W1-T4270", pr_number: 8900,
    head_sha: "other-head", ts: stamp(-3 * 60 * MIN), rebuild: 1 };
  const f = fixture(t, 50, [earlier]);
  await f.sweep([basePr({ repeatedFixRefusal: "the worker changed nothing" })]);
  assert.equal(f.calls.includes("close"), false, "no second close today");
  assert.deepEqual(f.calls, ["create"]);
  assert.equal(f.logs.find(l => l.step === "sweep.slo_rung")?.extra.rung, "digest");
});

test("W1-T15382 criterion 3: adaptive WIP and the sweep rung read one dwell deadline — a dirty PR held by a base-caused red", async (t) => {
  // Every open PR fails the same required check, so the pass records this dirty PR as base-red; the SLO lookup must judge
  // it by base-red's measured deadline and its running base-red clock, as the WIP governor does, not as a fresh conflict.
  const dwell = [...clearedDwell("base-red", 1, 7000), ...clearedDwell("conflict", 120, 8000)];
  const baseRedDeadline = blockerDeadlineMs(blockerDwellFromLedger(dwell), "base-red")!;
  assert.equal(baseRedDeadline, 19 * MIN, "setup sanity: base-red's measured p95");
  assert.equal(blockerDeadlineMs(blockerDwellFromLedger(dwell), "conflict"), 138 * MIN, "setup sanity: conflict's measured p95");
  const ageMin = 25;
  const prior = { step: "sweep.disposed", pr_number: 8954, blocker: "base-red", blocker_since: stamp(-ageMin * MIN), ts: stamp(-MIN),
    head_sha: "old-head" };
  const f = fixture(t, ageMin, [prior], dwell);
  f.rows.splice(f.rows.findIndex(r => r.step === "sweep.disposed" && r.blocker === "strikes-exhausted"), 1);
  const shared = [{ name: "ci-shards", logTail: "not ok 1 - a shard hang\n" }];
  const dirty = basePr({ mergeState: "dirty", priorStrikes: 0, ciFailures: shared, headRefName: "contributor-branch" });
  const other = basePr({ prNumber: 8955, prUrl: "https://github.com/acme/remudero/pull/8955", taskId: "W1-T4271",
    headRefName: "run-W1-T4271-1", headSha: "other-head", ciFailures: shared, priorStrikes: 0 });
  await f.sweep([dirty, other]);
  const recorded = f.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === 8954)!;
  assert.equal(recorded.blocker, "base-red", "setup sanity: the pass records the dirty PR as base-red");
  assert.equal(recorded.blocker_since, stamp(-ageMin * MIN), "setup sanity: its base-red clock keeps running");
  const slo = f.logs.find(l => l.step === "sweep.slo_rung" && l.extra.pr === 8954);
  assert.deepEqual({ age_min: slo?.extra.age_min, rung: slo?.extra.rung === undefined ? undefined : "taken" },
    { age_min: ageMin, rung: "taken" }, "the sweep judges the 25-minute base-red hold past base-red's 19-minute deadline");
  // The row carries the one clock the sweep judged by, and the WIP governor reads that clock back, not a re-derived one.
  assert.deepEqual([recorded.slo_blocker, recorded.slo_blocker_since, recorded.slo_deadline_ms],
    ["base-red", stamp(-ageMin * MIN), baseRedDeadline], "the disposed row records the class, start and deadline the rung read");
  assert.equal(deriveStuckOwnedCount([recorded], [8954], NOW), 1, "the governor counts it stuck from the recorded clock alone");
});

test("W1-T15382 criterion 3: adaptive WIP and the sweep rung read one dwell deadline — a dirty PR whose only red is commitlint", async (t) => {
  // Its only red is a metadata check, so the pass records plan-proof-unrunnable (a metadata repair is due); the SLO
  // lookup must judge it by that class's deadline and clock, not as a conflict past conflict's short p95.
  const dwell = [...clearedDwell("conflict", 1, 7000), ...clearedDwell("plan-proof-unrunnable", 120, 8000)];
  assert.equal(blockerDeadlineMs(blockerDwellFromLedger(dwell), "conflict"), 19 * MIN, "setup sanity: conflict's measured p95");
  assert.equal(blockerDeadlineMs(blockerDwellFromLedger(dwell), "plan-proof-unrunnable"), 138 * MIN,
    "setup sanity: plan-proof-unrunnable's measured p95");
  const ageMin = 25;
  // The last pass recorded conflict 25 minutes ago, past conflict's 19-minute p95, before the commitlint red was read.
  const prior = { step: "sweep.disposed", pr_number: 8954, blocker: "conflict", blocker_since: stamp(-ageMin * MIN),
    ts: stamp(-MIN), head_sha: "old-head" };
  const f = fixture(t, ageMin, [prior], dwell);
  f.rows.splice(f.rows.findIndex(r => r.step === "sweep.disposed" && r.blocker === "strikes-exhausted"), 1);
  await f.sweep([basePr({ mergeState: "dirty", priorStrikes: 0, headRefName: "contributor-branch",
    ciFailures: [{ name: "commitlint", logTail: "✖ header must not be longer than 100 characters\n" }] })]);
  const recorded = f.rows.findLast(r => r.step === "sweep.disposed" && r.pr_number === 8954)!;
  assert.equal(recorded.blocker, "plan-proof-unrunnable", "setup sanity: the pass records the metadata wait");
  assert.equal(f.logs.some(l => l.step === "sweep.slo_rung" && l.extra.pr === 8954), false,
    "the pass judges the PR by the class it records, a fresh metadata wait, so no conflict rung is taken");
  assert.equal(recorded.blocker_since, stamp(0), "and the recorded metadata wait's clock starts at this pass");
});
