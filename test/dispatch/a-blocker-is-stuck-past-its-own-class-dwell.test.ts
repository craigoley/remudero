import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import * as wip from "#src/lib/adaptive-wip.js";
import { pruneCarriedRows } from "#src/lib/ledger-carry.js";
import { appendLedger, rotateLedger, type LedgerLine } from "#src/lib/ledger.js";
import * as blockers from "#src/lib/pr-blocker.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

/**
 * W1-T15382 — one fixed 45-minute clock was every blocker class's deadline, though awaiting-ci clears in minutes and a
 * conflict in hours. Each class's deadline is now the nearest-rank p95 of its own cleared dwell episodes in the ledger
 * lines the pass already holds; the sweep's SLO rung and the WIP governor's ageing count read that one figure.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.parse("2026-11-30T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();
type Row = Record<string, unknown>;

const disposed = (pr: number, blocker: string, atMs: number, sinceMs = atMs, extra: Row = {}): Row => ({
  ts: iso(atMs), step: "sweep.disposed", pr_number: pr, blocker, blocker_since: iso(sinceMs),
  blocker_age_ms: Math.max(0, atMs - sinceMs), ...extra,
});

/** One cleared episode of `blocker` per duration, each on its own PR, ended by a row naming the next blocker. */
function cleared(blocker: string, durationsMs: readonly number[], firstPr: number): Row[] {
  return durationsMs.flatMap((d, i) => {
    const start = NOW - 30 * 24 * HOUR + i * 24 * HOUR;
    return [disposed(firstPr + i, blocker, start), disposed(firstPr + i, blocker, start + d / 2, start),
      disposed(firstPr + i, blocker === "awaiting-arm" ? "armed-idle" : "awaiting-arm", start + d)];
  });
}
const prUrl = (pr: number) => `https://github.com/acme/remudero/pull/${pr}`;
/** Twenty merged PRs, each with one cleared `blocker` episode per duration, as the live sweep writes them: polls that
 *  carry `pr_url` and a head, the `pr.terminal` row, and (when `summaries`) the cleared row written at the class change. */
function mergedHistory(blocker: blockers.PrBlocker, durationsMs: readonly number[], firstPr: number, summaries: boolean): Row[] {
  return durationsMs.flatMap((d, i) => {
    const pr = firstPr + i;
    const start = NOW - 30 * 24 * HOUR + i * HOUR;
    const extra = { pr_url: prUrl(pr), head_sha: "a".repeat(40), run_id: "r", task_id: "SWEEP" };
    const rows: Row[] = [
      disposed(pr, blocker, start, start, extra), disposed(pr, blocker, start + d / 2, start, extra),
      disposed(pr, "awaiting-arm", start + d, start + d, extra),
    ];
    if (summaries) rows.push({ ts: iso(start + d), run_id: "r", task_id: "SWEEP",
      ...blockers.blockerClearedRow({ pr, blocker, startMs: start, endMs: start + d }) });
    rows.push({ ts: iso(start + d + MIN), run_id: "r", task_id: "SWEEP", step: "pr.terminal", pr_number: pr,
      pr_url: prUrl(pr), state: "merged", merged_at: iso(start + d + MIN) });
    return rows;
  });
}
/** The rows a real rotation leaves in the live ledger after `rows` are padded past a small ceiling. With `onAppend`, the
 *  rotation fires on the append of the LAST row instead, as production's appendLedger rotates on the write that crosses
 *  the ceiling (a sweep's pr.terminal receipt, say). */
function rotated(rows: readonly Row[], onAppend = false): Row[] {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t15382-rotation-`));
  try {
    const ledgerPath = join(dir, "ledger.ndjson");
    const head = onAppend ? rows.slice(0, -1) : rows;
    for (const row of head) appendLedger(ledgerPath, row as LedgerLine, { ceilingBytes: Number.MAX_SAFE_INTEGER });
    for (let n = 0; n < 1500; n++) {
      writeFileSync(ledgerPath, JSON.stringify({ step: "ci.polling", run_id: `noise-${n}`, task_id: "W1-NOISE", detail: "x".repeat(64) }) + "\n", { flag: "a" });
    }
    if (onAppend) {
      appendLedger(ledgerPath, rows.at(-1) as LedgerLine, { ceilingBytes: 100_000 });
      const live = readLedgerLines(ledgerPath) as Row[];
      assert.ok(live.some(r => r.step === "ledger.rotation_headroom" || r.step === "ledger.recarried" || r.step === blockers.BLOCKER_CLEARED_STEP)
        || live.length < head.length + 1500, "setup sanity: the terminal append rotated the ledger");
      return live;
    }
    // A ceiling the retained rows fit under, so the byte shed (oldest-first) does not stand in for retention.
    assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 100_000 }).rotated, true, "setup sanity: the ledger rotated");
    return readLedgerLines(ledgerPath) as Row[];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
/** The same history with each merge credited by sweep credit backfill (`verdict.merged`, no merged_at) an hour after the
 *  merge and no pr.terminal yet, the receipts last so the final one's append starts the rotation, as production's credit
 *  backfill can (it runs before terminal reconciliation). */
const creditedBeforeTerminal = (rows: readonly Row[]): Row[] => [
  ...rows.filter(r => r.step !== "pr.terminal"),
  ...rows.filter(r => r.step === "pr.terminal").map(r => ({ ts: iso(Date.parse(String(r.ts)) + HOUR), run_id: "r",
    task_id: `W1-T${String(r.pr_number)}`, step: "verdict.merged", verdict: "merged", pr_number: r.pr_number, pr_url: r.pr_url,
    source: "sweep.credit_backfill" })),
];
/** The episodes `lines` end at a PR's real end, as the sweep records them (its cleared rows for terminal-ended episodes). */
const sweepRecords = (lines: readonly Row[]): Row[] => [...blockers.blockerEpisodes(lines).cleared.values()]
  .filter(e => e.endedBy === "terminal").map(e => ({ ts: iso(NOW), run_id: "r", task_id: "SWEEP", ...blockers.blockerClearedRow({ ...e, endMs: e.endMs! }) }));
const range = (n: number, unit: number) => Array.from({ length: n }, (_, i) => (i + 1) * unit);
const sloInput = (blocker: blockers.PrBlocker, blockerAgeMs: number, deadlineMs: number | undefined): blockers.SloRungInput => ({
  blocker, owner: blockers.PR_BLOCKER_OWNERS[blocker], reasonClass: "other", blockerAgeMs, rungHistory: [], nowMs: NOW,
  deadlineMs,
});

test("W1-T15382 criterion 1: each blocker class's deadline is the p95 of its own cleared dwell", () => {
  const lines = [...cleared("conflict", range(20, HOUR), 100), ...cleared("awaiting-ci", range(20, MIN), 200)];
  const dwell = blockers.blockerDwellFromLedger(lines);
  assert.deepEqual([...(dwell.get("conflict") ?? [])].sort((a, b) => a - b), range(20, HOUR),
    "an episode runs from its first row until the blocker changes; a middle row of the same blocker does not split it");
  assert.equal(dwell.get("awaiting-arm"), undefined, "the open episode each PR ends on is not a cleared one");
  const conflict = blockers.blockerDeadlineMs(dwell, "conflict");
  const ci = blockers.blockerDeadlineMs(dwell, "awaiting-ci");
  assert.equal(conflict, 19 * HOUR, "nearest-rank p95 of 1..20 hours");
  assert.equal(ci, 19 * MIN, "nearest-rank p95 of 1..20 minutes");
  assert.notEqual(conflict, ci, "two classes with different histories get different deadlines from one ledger");

  const twoHours = 2 * HOUR;
  const slow = blockers.decideSloRung(sloInput("conflict", twoHours, conflict));
  const fast = blockers.decideSloRung(sloInput("awaiting-ci", twoHours, ci));
  assert.equal(slow.rung, "none", "two hours is inside a conflict's measured dwell");
  assert.equal(slow.deadlineMs, conflict);
  assert.equal(fast.rung, "refresh", "the same two hours is far past awaiting-ci's measured dwell");
  assert.equal(fast.deadlineMs, ci);
  assert.equal(blockers.decideSloRung(sloInput("conflict", conflict!, conflict)).rung, "none", "the rung waits at the deadline");
  assert.equal(blockers.decideSloRung(sloInput("conflict", conflict! + 1, conflict)).rung, "refresh", "the rung is due past the deadline");
  assert.equal(blockers.decideSloRung(sloInput("conflict", conflict! - 1, conflict)).rung, "none");

  // Terminal receipts can be written after the actual close. A clock restart on the same class
  // leaves that class's dwell open until the class changes or the PR ends.
  const ended = [
    disposed(300, "own-red", NOW - 5 * HOUR),
    { ts: iso(NOW), step: "pr.terminal", pr_number: 300, state: "merged", merged_at: iso(NOW - 2 * HOUR) },
  ];
  assert.deepEqual(blockers.blockerDwellFromLedger(ended).get("own-red"), [3 * HOUR]);
  const restarted = [
    disposed(301, "awaiting-review", NOW - 5 * HOUR),
    disposed(301, "awaiting-review", NOW - 4 * HOUR),
  ];
  assert.equal(blockers.blockerDwellFromLedger(restarted).get("awaiting-review"), undefined);
  const changed = [...restarted, disposed(301, "awaiting-arm", NOW - 2 * HOUR)];
  assert.deepEqual(blockers.blockerDwellFromLedger(changed).get("awaiting-review"), [3 * HOUR]);
  // A row naming the next blocker ends the episode when THAT blocker began (its blocker_since), not at the poll that
  // happens to survive: rotation can keep only a later poll of the next class.
  const lateSurvivor = [disposed(302, "conflict", NOW - 5 * HOUR), disposed(302, "awaiting-ci", NOW - 2 * HOUR, NOW - 4 * HOUR)];
  assert.deepEqual(blockers.blockerDwellFromLedger(lateSurvivor).get("conflict"), [HOUR],
    "the conflict cleared when awaiting-ci began, an hour in, not at the poll three hours in");

  // Replay through a real rotation: PASS 3 keeps one poll per PR head and carry prunes a merged PR's polls, so the
  // derived episodes are gone; the cleared rows the sweep wrote keep each class's own p95.
  const fiveMinutes = range(20, 5 * MIN).map(() => 5 * MIN);
  const history = [...mergedHistory("awaiting-ci", fiveMinutes, 400, true), ...mergedHistory("conflict", range(20, HOUR), 500, true)];
  assert.equal(blockers.blockerDeadlineMs(blockers.blockerDwellFromLedger(history), "awaiting-ci"), 5 * MIN, "setup sanity: before rotation");
  const survivors = rotated(history);
  assert.ok(survivors.some(r => r.step === "pr.terminal"), "positive control: the rotated ledger was read");
  assert.ok(survivors.filter(r => r.step === "sweep.disposed").length < history.filter(r => r.step === "sweep.disposed").length,
    "setup sanity: the rotation dropped polls the episodes were derived from");
  assert.equal(survivors.some(r => r.step === "ledger.rotation_shed"), false, "setup sanity: retention, not the byte shed, chose the survivors");
  const after = blockers.blockerDwellFromLedger(survivors);
  assert.equal(blockers.blockerDeadlineMs(after, "awaiting-ci"), 5 * MIN, "awaiting-ci keeps its own 5-minute p95 through rotation");
  assert.equal(blockers.blockerDeadlineMs(after, "conflict"), 19 * HOUR, "conflict keeps its own 19-hour p95 through rotation");
  // The sweep has not summarized anything yet: its pr.terminal append crosses the ceiling and rotation runs on that write.
  // Carry prunes the merged PRs' polls in that same rotation, so the rotation itself writes the cleared rows first.
  const unsummarized = [...mergedHistory("awaiting-ci", fiveMinutes, 400, false), ...mergedHistory("conflict", range(20, HOUR), 500, false)];
  const terminalLast = [...unsummarized.filter(r => r.step !== "pr.terminal"), ...unsummarized.filter(r => r.step === "pr.terminal")];
  const onTerminal = rotated(terminalLast, true);
  assert.ok(onTerminal.filter(r => r.step === "sweep.disposed").length < unsummarized.filter(r => r.step === "sweep.disposed").length,
    "setup sanity: carry pruned the merged PRs' polls in the rotation the terminal append started");
  const unsummarizedDwell = blockers.blockerDwellFromLedger(onTerminal);
  assert.equal(blockers.blockerDeadlineMs(unsummarizedDwell, "awaiting-ci"), 5 * MIN,
    "a rotation started by the terminal append keeps awaiting-ci's own 5-minute p95, though the sweep summarized nothing");
  const slo = blockers.decideSloRung(sloInput("awaiting-ci", 10 * MIN, blockers.blockerDeadlineMs(unsummarizedDwell, "awaiting-ci")));
  assert.equal(slo.rung, "refresh", "a ten-minute awaiting-ci hold is past its class's measured dwell and takes its rung");
  // Credit backfill can record the merge (verdict.merged) and start the rotation before any pr.terminal arrives; carry
  // prunes the polls on that receipt alone, so the receipt ends each PR's open episode and the rotation summarizes it.
  // The twentieth awaiting-ci PR merges while still awaiting CI: no later blocker row clears it, only the merge does.
  const mergedInCi = unsummarized.filter(r => !(r.pr_number === 419 && r.step === "sweep.disposed" && r.blocker === "awaiting-arm"));
  assert.equal(blockers.blockerDwellFromLedger(mergedInCi.filter(r => r.step !== "pr.terminal")).get("awaiting-ci")?.length, 19,
    "setup sanity: before the merge is recorded the twentieth episode is still open");
  const onCredit = rotated(creditedBeforeTerminal(mergedInCi), true);
  assert.equal(onCredit.some(r => r.step === "pr.terminal"), false, "setup sanity: no pr.terminal row was written");
  assert.ok(onCredit.filter(r => r.step === "sweep.disposed").length < mergedInCi.filter(r => r.step === "sweep.disposed").length,
    "setup sanity: carry pruned the merged PRs' polls in the rotation the verdict.merged append started");
  const creditDwell = blockers.blockerDwellFromLedger(onCredit);
  const creditEpisode = [...blockers.blockerEpisodes(onCredit).cleared.values()].find(e => e.pr === 419 && e.blocker === "awaiting-ci");
  assert.equal(creditEpisode?.endInferred, true, "the episode the merge receipt ended survives the rotation, its end marked inferred");
  assert.deepEqual(creditDwell.get("awaiting-ci")?.filter(d => d > 5 * MIN), [], "a receipt time an hour after the merge is no dwell sample");
  // Terminal reconciliation then writes each pr.terminal with its merged_at: the frozen episode ends at the real merge.
  const terminals = mergedInCi.filter(r => r.step === "pr.terminal");
  const reconciled = [...onCredit, ...terminals];
  const reconciledDwell = blockers.blockerDwellFromLedger(reconciled);
  assert.deepEqual(reconciledDwell.get("awaiting-ci")?.filter(d => d > 5 * MIN), [6 * MIN],
    "the later pr.terminal corrects the receipt-time end to the merge's own six minutes, not an hour and six");
  assert.equal(blockers.blockerDeadlineMs(reconciledDwell, "awaiting-ci"), 5 * MIN,
    "a rotation started by a credit-backfill merge keeps awaiting-ci's own 5-minute p95");
  assert.equal(blockers.decideSloRung(sloInput("awaiting-ci", 10 * MIN, blockers.blockerDeadlineMs(reconciledDwell, "awaiting-ci"))).rung,
    "refresh", "and a ten-minute awaiting-ci hold still takes its rung");
  // The sweep records the corrected end; once the next rotation prunes the pr.terminal, that record still outranks the
  // receipt-time one, whichever the union reads first.
  const recorded = sweepRecords(reconciled).filter(r => r.pr_number === 419 && r.blocker === "awaiting-ci");
  assert.equal(recorded.length, 1, "setup sanity: the sweep records the corrected episode");
  assert.equal(recorded[0]!.end_inferred, undefined, "the corrected record carries a real end");
  for (const order of [[...onCredit, ...recorded], [...recorded, ...onCredit]]) {
    assert.equal(Math.max(...blockers.blockerDwellFromLedger(order).get("awaiting-ci")!), 6 * MIN,
      "the corrected record, not the receipt time, is the sample after pr.terminal is gone");
  }
  // Every row carry prunes a PR's polls on (pruneCarriedRows: a merge in any recorded form, or a closed terminal) ends
  // the episode the rows were open in, whichever of them the rotation's append is: no append order loses an episode.
  const openAtEnd = mergedHistory("awaiting-ci", [5 * MIN], 900, false).filter(r => !(r.step === "sweep.disposed" && r.blocker === "awaiting-arm"));
  const [terminal] = openAtEnd.filter(r => r.step === "pr.terminal");
  const polls = openAtEnd.filter(r => r.step !== "pr.terminal");
  const ends: Record<string, Row> = {
    "pr.terminal merged": terminal!,
    "pr.terminal closed": { ...terminal!, state: "closed", merged_at: undefined, closed_at: terminal!.merged_at },
    "verdict.merged": { ts: terminal!.ts, run_id: "r", task_id: "W1-T900", step: "verdict.merged", verdict: "merged", pr_number: 900, pr_url: prUrl(900) },
    "verdict.merged without pr_number": { ts: terminal!.ts, run_id: "r", task_id: "W1-T900", step: "verdict.merged", verdict: "merged", pr_url: prUrl(900) },
    "verdict reading merged": { ts: terminal!.ts, run_id: "r", task_id: "W1-T900", step: "verdict", verdict: "merged", pr_url: prUrl(900) },
  };
  for (const [name, end] of Object.entries(ends)) {
    const rows = [...polls, end];
    assert.ok(pruneCarriedRows(rows.map(json => ({ json, step: json.step as string }))).length < rows.length,
      `setup sanity: carry prunes the polls on ${name}`);
    const live = rotated(rows, true);
    assert.ok([...blockers.blockerEpisodes(live).cleared.values()].some(e => e.pr === 900 && e.blocker === "awaiting-ci"),
      `the episode open at ${name} survives the rotation that row starts`);
    const settled = end.step === "pr.terminal" ? live : [...live, terminal!];
    assert.deepEqual(blockers.blockerDwellFromLedger(settled).get("awaiting-ci"), [6 * MIN],
      `the episode open at ${name} measures to the merge's own time`);
  }
  // A conflicted PR closed, reopened at the same head and closed again holds two conflict episodes: the terminal row
  // ends the first one's clock, so the second starts afresh and is its own sample rather than colliding with the first.
  const reopenStart = NOW - 10 * 24 * HOUR;
  const reopenRows: Row[] = [];
  const poll = (atMs: number) => {
    const fields = blockers.blockerFields("conflict", blockers.priorBlockersFromLedger(reopenRows).get(960), atMs, false, undefined, "c".repeat(40));
    reopenRows.push({ ts: iso(atMs), step: "sweep.disposed", pr_number: 960, pr_url: prUrl(960), head_sha: "c".repeat(40), ...fields });
  };
  const closed = (atMs: number) => reopenRows.push({ ts: iso(atMs), step: "pr.terminal", pr_number: 960, pr_url: prUrl(960),
    state: "closed", closed_at: iso(atMs) });
  poll(reopenStart); poll(reopenStart + 30 * MIN); closed(reopenStart + HOUR);
  poll(reopenStart + 2 * HOUR); poll(reopenStart + 2 * HOUR + 3 * MIN); closed(reopenStart + 2 * HOUR + 5 * MIN);
  assert.equal(reopenRows.at(-3)!.blocker_since, iso(reopenStart + 2 * HOUR), "the reopened PR's conflict clock starts at its reopening");
  const recordedTwice = [...reopenRows, ...[...blockers.blockerEpisodes(reopenRows).cleared.values()]
    .map(e => ({ ts: iso(NOW), ...blockers.blockerClearedRow({ ...e, endMs: e.endMs! }) }))];
  for (const rows of [reopenRows, recordedTwice]) {
    assert.deepEqual(blockers.blockerDwellFromLedger(rows).get("conflict"), [HOUR, 5 * MIN],
      "each conflict episode of the reopened PR is its own sample");
  }
  // The sweep arms a PR and polls it armed-idle at the same head; rotation keeps one poll per head (the acted arm row)
  // before merge reconciliation, so the armed-idle episode is carried as its class and start, and the terminal receipt
  // that arrives later still closes it at the merge.
  const armStart = NOW - 9 * 24 * HOUR;
  const armExtra = { pr_url: prUrl(970), head_sha: "d".repeat(40), run_id: "r", task_id: "SWEEP" };
  const armRows: Row[] = [
    disposed(970, "awaiting-arm", armStart, armStart, { ...armExtra, acted: true, disposition: "mergeable" }),
    ...range(29, MIN).map(offset => disposed(970, "armed-idle", armStart + MIN + offset, armStart + MIN, { ...armExtra, acted: false })),
  ];
  const armTerminal: Row = { ts: iso(armStart + 31 * MIN), run_id: "r", task_id: "SWEEP", step: "pr.terminal", pr_number: 970,
    pr_url: prUrl(970), state: "merged", merged_at: iso(armStart + 31 * MIN) };
  const armLive = rotated(armRows);
  assert.equal(armLive.some(r => r.step === "sweep.disposed" && r.pr_number === 970 && r.blocker === "armed-idle"), false,
    "setup sanity: rotation kept no armed-idle poll of the armed PR");
  const armDwell = blockers.blockerDwellFromLedger([...armLive, armTerminal]);
  assert.deepEqual([armDwell.get("awaiting-arm"), armDwell.get("armed-idle")], [[MIN], [30 * MIN]],
    "the armed-idle episode open at rotation ends at the later merge, and the arm episode ends when it began");
});

test("W1-T15382 criterion 2: a cold class falls back to the pooled p95, never a literal", () => {
  assert.equal(blockers.BLOCKER_DEADLINE_MIN_EPISODES, Math.ceil(1 / (1 - blockers.BLOCKER_DEADLINE_QUANTILE)),
    "the sample-size floor is derived from the quantile");
  assert.equal(blockers.BLOCKER_DEADLINE_QUANTILE, 0.95);
  const warm = cleared("awaiting-ci", range(20, MIN), 100);
  const cold = cleared("conflict", [100 * MIN, 200 * MIN, 300 * MIN], 200);
  const dwell = blockers.blockerDwellFromLedger([...warm, ...cold]);
  // Pooled: 1..20 minutes, then 100, 200 and 300; the 22nd of 23 is 200. The class's own three would read 300.
  assert.equal(blockers.blockerDeadlineMs(dwell, "conflict"), 200 * MIN, "a cold class reads the pooled p95");
  assert.equal(blockers.blockerDeadlineMs(dwell, "awaiting-ci"), 19 * MIN, "a warm class keeps its own");
  assert.equal(blockers.blockerDeadlineMs(dwell, "other"), 200 * MIN, "a class never seen also reads the pooled p95");
  const doubled = blockers.blockerDwellFromLedger(cleared("conflict", [200 * MIN, 400 * MIN, 600 * MIN], 200)
    .concat(cleared("awaiting-ci", range(20, 2 * MIN), 100)));
  assert.equal(blockers.blockerDeadlineMs(doubled, "conflict"), 400 * MIN, "the cold deadline follows the history, with no floor");
  // One episode short of the floor pools; at the floor the class stands on its own.
  const nineteen = blockers.blockerDwellFromLedger([...cleared("conflict", range(19, HOUR), 300), ...warm]);
  assert.notEqual(blockers.blockerDeadlineMs(nineteen, "conflict"), 19 * HOUR);
  const twenty = blockers.blockerDwellFromLedger([...cleared("conflict", range(20, HOUR), 300), ...warm]);
  assert.equal(blockers.blockerDeadlineMs(twenty, "conflict"), 19 * HOUR);

  // No cleared episode anywhere: unmeasured, and nothing is ruled stuck by age.
  const empty = blockers.blockerDwellFromLedger([disposed(1, "conflict", NOW - 30 * 24 * HOUR)]);
  assert.equal(blockers.blockerDeadlineMs(empty, "conflict"), undefined);
  const unmeasured = blockers.decideSloRung(sloInput("conflict", 30 * 24 * HOUR, undefined));
  assert.equal(unmeasured.rung, "none", "an unmeasured deadline takes no rung by age");
  assert.equal(unmeasured.deadlineMs, undefined);
  assert.match(unmeasured.reason, /deadline is unmeasured/);
  const ageing = [disposed(1, "conflict", NOW, NOW - 30 * 24 * HOUR)];
  assert.equal(wip.deriveStuckOwnedCount(ageing, [1], NOW), 0, "the WIP governor rules no ageing PR stuck by age either");
  assert.equal(wip.deriveStuckOwnedCount([disposed(1, "escalated", NOW)], [1], NOW), 1, "a parked PR is stuck at any age");
  // Carry prunes a merged PR's polls; the cleared rows keep the pooled p95 a cold class reads.
  const carried = (rows: Row[]) => pruneCarriedRows(rows.map(json => ({ json, step: json.step as string }))).map(r => r.json!);
  const warmMerged = mergedHistory("awaiting-ci", range(20, MIN), 600, true);
  const coldMerged = mergedHistory("conflict", [100 * MIN, 200 * MIN, 300 * MIN], 700, true);
  const prunedRows = carried([...warmMerged, ...coldMerged]);
  assert.ok(prunedRows.length < warmMerged.length + coldMerged.length, "setup sanity: carry pruned the merged PRs' polls");
  const prunedDwell = blockers.blockerDwellFromLedger(prunedRows);
  assert.equal(blockers.blockerDeadlineMs(prunedDwell, "conflict"), 200 * MIN, "a cold class still reads the pooled p95 after carry");
  assert.equal(blockers.blockerDeadlineMs(prunedDwell, "awaiting-ci"), 19 * MIN);
  const bare = [...mergedHistory("awaiting-ci", range(20, MIN), 600, false), ...mergedHistory("conflict", [100 * MIN, 200 * MIN, 300 * MIN], 700, false)];
  assert.equal(blockers.blockerDeadlineMs(blockers.blockerDwellFromLedger(carried(bare)), "conflict"), undefined,
    "positive control: carry alone, with nothing summarized, leaves no episode to measure");
  // Merge receipts appended before any sweep summarized them: the rotation they start writes the cleared rows itself.
  const receiptsLast = [...bare.filter(r => r.step !== "pr.terminal"), ...bare.filter(r => r.step === "pr.terminal")];
  const rotatedBare = blockers.blockerDwellFromLedger(rotated(receiptsLast, true));
  // Each PR's last episode (one minute of awaiting-arm, ended by its merge) is measured too: 24 one-minute episodes, then
  // 2..20 minutes, then 100, 200 and 300; the 44th of 46 is 100 minutes.
  assert.equal(blockers.blockerDwellFromLedger(rotated(receiptsLast, true)).get("awaiting-arm")?.length, 23,
    "every merged PR's open episode, ended by its merge receipt, survives the rotation");
  assert.equal(blockers.blockerDeadlineMs(rotatedBare, "conflict"), 100 * MIN, "a cold class still reads the pooled p95 after the rotation");
  const coldRung = blockers.decideSloRung(sloInput("conflict", 10 * MIN, blockers.blockerDeadlineMs(rotatedBare, "conflict")));
  assert.equal(coldRung.deadlineMs, 100 * MIN, "the ten-minute conflict is judged against a measured deadline, not unmeasured");
  // One awaiting-ci episode merged while still awaiting CI, credited by backfill an hour later before any pr.terminal,
  // the receipt's append rotating the ledger: the receipt time is not the dwell, and the later pr.terminal sets it.
  const loneHistory = mergedHistory("awaiting-ci", [5 * MIN], 800, false).filter(r => !(r.step === "sweep.disposed" && r.blocker === "awaiting-arm"));
  const loneLive = rotated(creditedBeforeTerminal(loneHistory), true);
  assert.equal(blockers.blockerDwellFromLedger(loneLive).get("awaiting-ci"), undefined,
    "the hour-late receipt time is never saved as the episode's dwell");
  const loneDwell = blockers.blockerDwellFromLedger([...loneLive, ...loneHistory.filter(r => r.step === "pr.terminal")]);
  assert.deepEqual(loneDwell.get("awaiting-ci"), [6 * MIN], "the later pr.terminal's merged_at sets the sample");
  const loneRung = blockers.decideSloRung(sloInput("conflict", 10 * MIN, blockers.blockerDeadlineMs(loneDwell, "conflict")));
  assert.equal(loneRung.deadlineMs, 6 * MIN, "a cold ten-minute conflict reads the pooled p95, not an unmeasured deadline");
  assert.equal(loneRung.rung, "refresh", "and takes its rung");
});

test("W1-T15382 criterion 2: a cold class falls back to the pooled p95, never a literal — a class re-entered on one head keeps its episode through rotation", () => {
  // GitHub auto-merge runs awaiting-arm, armed-idle, then awaiting-arm again on one head. Rotation keeps the acted arm
  // poll, so the re-entered awaiting-arm episode is carried as an open row of the SAME class with a later start; the
  // reader must key that row by (class, start), or the merge that ends the hour-long episode closes the summarized one.
  const base = Date.now() - 3 * HOUR; // inside the recent window, so retention (not the age bound) picks the survivors
  const extra = { pr_url: prUrl(980), head_sha: "e".repeat(40), run_id: "r", task_id: "SWEEP" };
  const rows: Row[] = [
    disposed(980, "awaiting-arm", base, base, { ...extra, acted: true, disposition: "mergeable" }),
    disposed(980, "armed-idle", base + MIN, base + MIN, { ...extra, acted: false, disposition: "mergeable" }),
    ...range(30, MIN).map(offset => disposed(980, "awaiting-arm", base + MIN + offset, base + 2 * MIN,
      { ...extra, acted: false, disposition: "mergeable" })),
  ];
  const mergedAt = base + 62 * MIN;
  const terminal: Row = { ts: iso(mergedAt), run_id: "r", task_id: "SWEEP", step: "pr.terminal", pr_number: 980,
    pr_url: prUrl(980), state: "merged", merged_at: iso(mergedAt) };
  const whole = blockers.blockerDwellFromLedger([...rows, terminal]);
  assert.deepEqual([whole.get("awaiting-arm"), whole.get("armed-idle")], [[MIN, 60 * MIN], [MIN]], "setup sanity: before rotation");
  const live = rotated(rows);
  assert.ok(live.some(r => r.step === "sweep.disposed" && r.pr_number === 980 && r.acted === true && r.blocker === "awaiting-arm"),
    "setup sanity: rotation kept the acted arm poll");
  assert.ok(live.some(r => r.step === blockers.BLOCKER_OPEN_STEP && r.pr_number === 980 && r.blocker === "awaiting-arm" &&
    r.blocker_since === iso(base + 2 * MIN)), "setup sanity: the re-entered episode is carried as an open row of the same class");
  const dwell = blockers.blockerDwellFromLedger([...live, terminal]);
  assert.deepEqual([dwell.get("awaiting-arm"), dwell.get("armed-idle")], [[MIN, 60 * MIN], [MIN]],
    "the merge ends the re-entered hour-long awaiting-arm episode, not the one-minute one already summarized");
  assert.equal(blockers.blockerDeadlineMs(dwell, "conflict"), 60 * MIN,
    "the cold conflict class reads the pooled p95 of 1, 1 and 60 minutes");
});

test("W1-T15382 criterion 3: adaptive WIP and the sweep rung read one dwell deadline — one recorded clock per PR per pass", () => {
  // A dirty PR picks up a shared required-check red, which the sweep records as base-red after its acted conflict poll.
  // The sweep writes the one clock it judged (class, start, deadline) on each row; rotation keeps the acted conflict poll,
  // and it must keep the newest recorded clock beside it, or the governor reads conflict's 20 minutes while the sweep
  // reads base-red's 5 minutes (and restarts base-red's age, its prior blocker reading conflict).
  const history = [...cleared("conflict", range(20, HOUR).map(() => 20 * MIN), 100), ...cleared("base-red", range(20, MIN).map(() => 5 * MIN), 200)];
  const deadlineOf = blockers.blockerDeadlines(blockers.blockerDwellFromLedger(history));
  assert.deepEqual([deadlineOf("conflict"), deadlineOf("base-red")], [20 * MIN, 5 * MIN], "setup sanity: two warm classes");
  const now = Date.now();
  const conflictAt = now - 15 * MIN;
  const baseRedSince = now - 10 * MIN;
  const extra = { pr_url: prUrl(990), head_sha: "f".repeat(40), run_id: "r", task_id: "SWEEP", disposition: "conflicted" };
  const rows: Row[] = [
    disposed(990, "conflict", conflictAt, conflictAt, { ...extra, acted: true,
      ...blockers.sloClockFields("conflict", iso(conflictAt), deadlineOf("conflict")) }),
    ...range(5, MIN).map(offset => disposed(990, "base-red", baseRedSince + offset, baseRedSince, { ...extra, acted: false,
      ...blockers.sloClockFields("base-red", iso(baseRedSince), deadlineOf("base-red")) })),
  ];
  const live = rotated(rows);
  assert.ok(live.some(r => r.step === "sweep.disposed" && r.pr_number === 990 && r.acted === true && r.blocker === "conflict"),
    "setup sanity: rotation kept the acted conflict poll");
  const lines = [...history, ...live];
  // The sweep's view: its prior blocker, its clock for the class it records, the deadline it reads.
  const sweepClock = blockers.blockerFields("base-red", blockers.priorBlockersFromLedger(lines).get(990), now, false, undefined, "f".repeat(40));
  assert.equal(sweepClock.blocker_since, iso(baseRedSince), "the sweep keeps base-red's own start, not a restart at 0");
  const sweepPast = blockers.isPastBlockerDeadline(sweepClock.blocker_age_ms, deadlineOf("base-red"));
  assert.equal(sweepPast, true, "ten minutes is past base-red's five");
  assert.equal(wip.deriveStuckOwnedCount(lines, [990], now), 1, "the governor reads the same recorded base-red clock");
  assert.equal(wip.deriveMovableStuckOwnedCount(lines, [990], now), 1);
  // New cleared episodes can change the deadline while the blocker class and start stay the same.
  const unchanged = { ...extra, acted: true, ...blockers.sloClockFields("base-red", iso(baseRedSince), 20 * MIN) };
  const actedPoll = disposed(991, "base-red", baseRedSince + MIN, baseRedSince, unchanged);
  for (const [deadline, count] of [[5 * MIN, 1], [undefined, 0]] as const) {
    const nextPoll = disposed(991, "base-red", baseRedSince + 2 * MIN, baseRedSince, {
      ...extra, acted: false, ...blockers.sloClockFields("base-red", iso(baseRedSince), deadline),
    });
    const rotatedPolls = rotated([actedPoll, nextPoll]);
    const retained = rotatedPolls.findLast(r => r.step === "sweep.disposed" && r.pr_number === 991);
    assert.equal(retained?.slo_deadline_ms, deadline ?? null, "rotation retains a deadline-only change");
    assert.equal(wip.deriveStuckOwnedCount(rotatedPolls, [991], now), count);
    assert.equal(wip.deriveMovableStuckOwnedCount(rotatedPolls, [991], now), count);
  }
  // The governor reads the recorded deadline, never one re-derived from the lines it holds: with no history it still
  // counts the PR stuck, where a re-derivation would read unmeasured.
  const newest = rows.at(-1)!;
  assert.equal(wip.deriveStuckOwnedCount([newest], [990], now), 1, "the recorded deadline, not a re-derived one");
  assert.equal(wip.deriveMovableStuckOwnedCount([newest], [990], now), 1);
  const unmeasured = { ...newest, ...blockers.sloClockFields("base-red", iso(baseRedSince), undefined) };
  assert.equal(blockers.recordedSloClock(unmeasured)?.deadlineMs, undefined);
  assert.equal(wip.deriveStuckOwnedCount([...history, unmeasured], [990], now), 0,
    "a recorded unmeasured deadline rules nothing stuck by age, whatever the lines derive");
  // FALLBACK: a row written before the sweep recorded a clock has no slo_* fields; the governor then carries the row's
  // own blocker_age_ms forward and judges it against that blocker's p95 derived from the lines it holds.
  const old = Object.fromEntries(Object.entries(newest).filter(([k]) => !k.startsWith("slo_")));
  assert.equal(blockers.recordedSloClock(old), undefined, "an old row records no clock");
  assert.equal(wip.deriveStuckOwnedCount([...history, old], [990], now), 1, "fallback: 5 minutes at the row plus 5 since, past 5");
  assert.equal(wip.deriveStuckOwnedCount([old], [990], now), 0, "fallback: with no cleared episode the derived deadline is unmeasured");
  // A malformed recorded clock is no clock: the governor falls back rather than trusting it.
  for (const bad of [{ slo_deadline_ms: "5" }, { slo_deadline_ms: Number.NaN }, { slo_blocker: "not-a-blocker" }, { slo_blocker_since: "never" }]) {
    assert.equal(blockers.recordedSloClock({ ...newest, ...bad }), undefined, JSON.stringify(bad));
  }
  // The acted row is always kept; the newest poll rides beside it only when the acted row records a class of its own.
  const legacy: Row[] = [
    { ts: iso(conflictAt), step: "sweep.disposed", ...extra, pr_number: 991, acted: true },
    ...rows.slice(1).map(r => ({ ...r, pr_number: 991 })),
  ];
  const legacyLive = rotated(legacy).filter(r => r.step === "sweep.disposed" && r.pr_number === 991);
  assert.deepEqual(legacyLive.map(r => r.acted), [true], "a legacy acted row with no blocker stays the group's one row");
});

test("W1-T15382 criterion 3: adaptive WIP and the sweep rung read one dwell deadline", () => {
  const history = [...cleared("conflict", range(20, HOUR), 100), ...cleared("other", range(20, 3 * MIN), 200)];
  const dwell = blockers.blockerDwellFromLedger(history);
  for (const blocker of ["conflict", "other"] as const) {
    assert.equal(wip.WIP_BLOCKER_CLASS[blocker], "ageing");
    assert.ok(blockers.SLO_CLIMBING_BLOCKERS.includes(blocker), blocker);
    const deadline = blockers.blockerDeadlineMs(dwell, blocker)!;
    const since = NOW - deadline + MIN;
    const lines = [...history, disposed(900, blocker, NOW, since)];
    const ageNow = NOW - since;
    assert.equal(blockers.decideSloRung(sloInput(blocker, ageNow, deadline)).rung, "none", `${blocker} under its deadline`);
    assert.equal(wip.deriveStuckOwnedCount(lines, [900], NOW), 0, `${blocker}: WIP agrees it is not stuck yet`);
    assert.equal(wip.deriveMovableStuckOwnedCount(lines, [900], NOW), 0);
    assert.equal(blockers.decideSloRung(sloInput(blocker, ageNow + MIN, deadline)).rung, "none", `${blocker} at its deadline`);
    assert.equal(wip.deriveStuckOwnedCount(lines, [900], NOW + MIN), 0);
    assert.equal(wip.deriveMovableStuckOwnedCount(lines, [900], NOW + MIN), 0);
    assert.equal(blockers.decideSloRung(sloInput(blocker, ageNow + MIN + 1, deadline)).rung, "refresh");
    assert.equal(wip.deriveStuckOwnedCount(lines, [900], NOW + MIN + 1), 1, `${blocker}: WIP turns stuck at the same instant`);
    assert.equal(wip.deriveMovableStuckOwnedCount(lines, [900], NOW + MIN + 1), 1);
  }
  const flow = wip.assembleAdaptiveQueueFlow({
    lines: [...history, disposed(900, "other", NOW, NOW - HOUR)], ownedPrNumbers: [900], nowMs: NOW, baseLimit: 4,
    trailingMergedCount: 0, readHeadroom: () => 0.5,
  });
  assert.deepEqual([flow.stuckOwnedCount, flow.movableStuckOwnedCount], [1, 1],
    "an hour is past other's measured dwell of 57 minutes");
});

test("W1-T15382 criterion 4: no SLO path carries a fixed time constant", async () => {
  for (const file of ["src/lib/pr-blocker.ts", "src/lib/adaptive-wip.ts", "src/lib/sweep.ts"]) {
    const source = readFileSync(join(REPO_ROOT, file), "utf8");
    assert.equal(/\bBLOCKER_SLO_MS\b/.test(source), false, `${file} names the fixed blocker clock`);
    assert.equal(/\b45\s*\*\s*60_?000\b/.test(source), false, `${file} carries a 45-minute literal`);
  }
  assert.equal(Object.hasOwn(blockers, "BLOCKER_SLO_MS"), false, "pr-blocker.ts exports no fixed blocker clock");
  // Unchanged: rung order, the climbing set, the parked and moving classes, and the progress judge's role.
  assert.deepEqual(blockers.SLO_RUNGS, ["refresh", "rebuild", "digest"]);
  assert.deepEqual(blockers.SLO_CLIMBING_BLOCKERS,
    ["awaiting-ci", "strikes-exhausted", "escalated", "conflict", "plan-proof-unrunnable", "other"]);
  const byClass = (cls: string) => Object.entries(wip.WIP_BLOCKER_CLASS).filter(([, c]) => c === cls).map(([b]) => b).sort();
  assert.deepEqual(byClass("parked"), ["escalated", "held-draft", "operator-hold", "plan-proof-unrunnable",
    "stale-reviewer-withheld", "strikes-exhausted"]);
  assert.deepEqual(byClass("moving"), ["armed-idle", "awaiting-arm", "awaiting-ci", "awaiting-review"]);
  const noOp = { ...sloInput("strikes-exhausted", 2 * HOUR, HOUR), reasonClass: "no-op-hold" as const };
  assert.equal(blockers.decideSloRung(noOp).rung, "rebuild", "a no-op hold still enters at rebuild");
  const facts = { prNumber: 1, headSha: "head", rounds: [], signals: [] } as unknown as Parameters<typeof blockers.judgeSloRebuild>[1];
  let asked = 0;
  const judged = await blockers.judgeSloRebuild(noOp, facts, async () => { asked++; return { verdict: "escalate", loop: "same", reason: "no cure" }; });
  assert.deepEqual([asked, judged.rung, judged.deadlineMs], [1, "digest", HOUR], "past its deadline the judge decides the rebuild");
  const inside = await blockers.judgeSloRebuild({ ...noOp, blockerAgeMs: HOUR - 1 }, facts, async () => { asked++; return undefined; });
  assert.deepEqual([asked, inside.rung], [1, "none"], "inside its deadline the judge is not asked");
  const cold = await blockers.judgeSloRebuild({ ...noOp, deadlineMs: undefined }, facts, async () => { asked++; return undefined; });
  assert.deepEqual([asked, cold.rung], [1, "none"], "an unmeasured deadline asks no judge");
});
