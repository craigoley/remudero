import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { COST_ANOMALY_STEP } from "#src/lib/cost-anomaly.js";
import { aggregateCacheHitTotals, aggregateLearningsInjection } from "#src/lib/digest.js";
import { TOKEN_REFRESHED_STEP, TOKEN_REFRESH_FAILED_STEP } from "#src/lib/github-app.js";
import { IMAGE_DRIFT_STEP } from "#src/lib/image-drift.js";
import { ledgerProposalVerdicts, releasedHumanTaskIds } from "#src/lib/inbox.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { qualifyReleaseEvidence } from "#src/lib/operator-release.js";
import { latestSpendPerMergedRow, SPEND_PER_MERGED_DAILY_STEP } from "#src/lib/spend-per-merged.js";
import { readLedgerUnionBounded, readSelectorShadowUnreplayable, SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP } from "#src/lib/status.js";
import { boardReadsStep, boardRowFilter, buildStatusBoard, renderStatusBoardText, type StatusBoardDeps } from "#src/lib/status-board.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// W1-T19269: on 2026-12-27 `rmd status` ended in "JavaScript heap out of memory" at 7 GB. It parsed the whole seven-day
// window (8 million rows), because its early stop waits for a `daemon.headroom.degraded` row a healthy host never writes.

const NOW_MS = Date.parse("2026-12-27T00:00:00.000Z");
const HOUR = 3_600_000;
const ago = (hours: number): string => new Date(NOW_MS - hours * HOUR).toISOString();
/** A ledger row with its fields in the order the real writer puts them. */
const row = (hours: number, task_id: string, step: string, extra: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ ts: ago(hours), host: "0123456789ab", actor_pid: 7, run_id: `${task_id}-1`, task_id, step, ...extra });

const PLAN = loadPlanFromYaml(`
- { id: W1-T1, title: t, repo: remudero, type: implement, status: queued, depends_on: [], files: [src/a.ts] }
- { id: ODD, title: t, repo: remudero, type: implement, status: queued, depends_on: [], files: [src/b.ts] }
`, "fixture");

/** Rows no section reads, in the shares a sample of the fleet host's archives held. */
const UNREAD = ["github.delivery", "spawn.routed", "worker.tool_lineage", "memory_budget.shadow", "runtime.loop_stall_profile"];
const unreadRows = (hours: number, count: number) => Array.from({ length: count }, (_, i) =>
  row(hours + i / 1000, i % 2 ? "DAEMON" : "SERVE", UNREAD[i % UNREAD.length]!, { payload: "UNREAD-ROW" }));

function corpus(): { root: string; path: string } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}status-window-`));
  const dir = join(root, "state");
  mkdirSync(join(dir, "inflight"), { recursive: true });
  writeFileSync(join(dir, "inflight", "W1-T1.lock"),
    JSON.stringify({ pid: 1, run_id: "W1-T1-1", host: "operator-laptop.local", startedAt: ago(30) }));
  const tokens = { cacheRead: 30, input: 10, cacheCreation: 5 };
  const starts = [40, 41, 42, 43, 44, 45, 46].flatMap((h) => [
    { ...row(h, "ODD", "run.start", { task_class: "implement" }), run_id: `ODD-${h}` },
    { ...row(h - 0.5, "ODD", "implement.done", { provider: "claude" }), run_id: `ODD-${h}` },
    { ...row(h - 0.6, "ODD", "verdict", { verdict: "failed" }), run_id: `ODD-${h}` },
  ]);
  const older = [
    row(50, "DAEMON", "daemon.boot", { sha: "a".repeat(40) }), row(49.9, "DAEMON", "daemon.boot_first_dispatch"),
    row(48, "DAEMON", "daemon.summary", { attempted: ["W1-T1"], merged: [], stopReason: "stale", ticks: 3, costUsd: 1 }),
    row(47, "DAEMON", "deploy.ok", { new: "b".repeat(40) }), row(47, "DAEMON", "deploy.some_new_step"),
    row(46, "DAEMON", "repository_maintenance.completed", { repository: "remudero", repo: "remudero" }), ...starts,
    row(39, "W1-T1", "dispatch.indeterminate"), row(38, "SWEEP", "sweep.disposed", { pr_number: 9, disposition: "conflicted", pr_url: "u" }),
    row(37, "SWEEP", "automerge.hold_engaged", { pr_number: 9, by: "op", reason: "wait", authority: "interactive-cli" }),
    row(36, "DAEMON", "lane.idle_summary", { idle_ms: 5, reasons: { a: 5 } }),
    row(35, "DAEMON", "learnings.injected", { matched: 2, dropped: ["x"], budget_chars: 10 }),
    row(34, "DAEMON", COST_ANOMALY_STEP, { cost_usd: 9, median_cost_usd: 1 }), row(34, "DAEMON", IMAGE_DRIFT_STEP, { reason: "r" }),
    row(33, "SERVE", TOKEN_REFRESH_FAILED_STEP, { reason: "r" }), row(33, "GARDEN", SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP, { reason: "no edge" }),
    row(32, "DAEMON", SPEND_PER_MERGED_DAILY_STEP, { day: "2026-12-25", spend_usd: 4, merged: 2 }),
    row(31, "P-1", "ratify.approved", { released: "verify-human" }), row(31, "PRIMARY-X", "escalation.issue_opened", { issue_url: "u2" }),
    row(29, "REVIEW", "review.model_call", { model: "m", effort: "high", tokens }),
    { ...row(28, "W1-T1", "worker.activity"), run_id: "W1-T1-1" },
    // The widest gap of any run is on rows no section reads by step.
    { ...row(27, "SERVE", "serve.poll"), run_id: "SERVE-9" }, { ...row(22, "SERVE", "serve.poll"), run_id: "SERVE-9" },
  ];
  const fixture = writeLedger([...unreadRows(3, 40), row(2, "DAEMON", "daemon.headroom", { headroom: true }), row(1, "DAEMON", "daemon.alive"), row(0.5, "SERVE", "serve.poll")],
    { dir, rotations: [{ at: ago(20), rows: [...older, ...unreadRows(25, 400)], gz: true }, { at: ago(4), rows: unreadRows(5, 400), gz: true }] });
  return { root, path: fixture.path };
}

const deps = (overrides: Partial<StatusBoardDeps> = {}): StatusBoardDeps => ({
  queryService: () => ({ running: false, pid: null }), repoDir: "/nonexistent/repo/for/tests", now: () => NOW_MS,
  resolveOriginMainSha: () => undefined, isPidAlive: () => true, localHost: "0123456789ab", plan: PLAN,
  readPushedRunBranches: () => "", readDispatchClaims: () => ({ status: "none" }) as never, readSharedPauseState: () => ({ status: "none" }) as never,
  github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined, readFailed: () => false },
  ...overrides,
});

test("W1-T19269: the board parses only the rows its sections read", (t) => {
  const { root, path } = corpus();
  const parse = JSON.parse;
  let unread = 0;
  t.mock.method(JSON, "parse", (text: string, ...rest: []) => {
    if (typeof text === "string" && text.includes("UNREAD-ROW")) unread++;
    return parse(text, ...rest) as unknown;
  });
  const model = buildStatusBoard(root, path, deps());
  assert.equal(model.lastCycle.found, true, "the window was read");
  assert.equal(unread, 1, "of 840 rows whose step no section reads, only the first, newest when it was met, is parsed");
});

test("W1-T19269: the board is the same as when every row is parsed", () => {
  const { root, path } = corpus();
  const filtered = buildStatusBoard(root, path, deps());
  const whole = buildStatusBoard(root, path, deps({ readLedger: (p) => readLedgerUnionBounded(p) }));
  assert.deepEqual(filtered, whole);
  assert.equal(renderStatusBoardText(filtered), renderStatusBoardText(whole));
  // Each section compared above had something to say.
  assert.equal(filtered.lastCycle.supersededByTs, ago(1), "the newest daemon row, whose step no section names");
  const blockers = JSON.stringify(filtered.blockers);
  for (const kind of ["host_lock_silent", "circuit_broken", "indeterminate"]) assert.ok(blockers.includes(kind), `${kind}: ${blockers}`);
  assert.equal(filtered.cacheHit.found, true);
  assert.equal(filtered.learningsInjection.found, true);
  assert.ok(filtered.selectorShadowUnreplayable);
});

test("W1-T19269: a line the filter cannot judge is parsed, and a nested step is not the row's own", () => {
  const { keep } = boardRowFilter(new Set(), []);
  assert.equal(keep(JSON.stringify(row(1, "DAEMON", "daemon.alive"))), true, "the newest row");
  assert.equal(keep(JSON.stringify(row(2, "DAEMON", "daemon.alive"))), false);
  assert.equal(keep('{"ts":"2026-12-26T01:00:00.000Z","run_id":"r","step":"daemon.al'), true, "a torn line is the reader's to count");
  assert.equal(keep('{"step":"x","step":"daemon.al'), true, "so is a torn line that repeats a field");
  // A nested daemon step on a newer row must not hide the newest real one.
  assert.equal(keep(JSON.stringify(row(0.5, "SERVE", "serve.poll", { seen: { step: "daemon.alive", ts: ago(0) } }))), true);
  assert.equal(keep(JSON.stringify(row(0.8, "DAEMON", "daemon.alive"))), true, "newer than the last daemon row kept");
});

const NAMED: Record<string, string> = {
  AUTOMERGE_HOLD_ENGAGED_STEP: "automerge.hold_engaged", AUTOMERGE_HOLD_RELEASED_STEP: "automerge.hold_released", COST_ANOMALY_STEP,
  IMAGE_DRIFT_STEP, TOKEN_REFRESHED_STEP, TOKEN_REFRESH_FAILED_STEP, SPEND_PER_MERGED_DAILY_STEP, SELECTOR_SHADOW_UNREPLAYABLE_LEDGER_STEP,
};
// @source-text-subject: the last test is a census of the steps the board's source compares against. No run of the board
// can show a read of a step that has no rows yet; the tests above assert the behaviour.
/** Steps `source` compares a row's step with that the filter drops. A constant this test does not know is named too. */
function droppedSteps(source: string): string[] {
  const steps = [...source.matchAll(/\bstep\)?\s*[!=]==\s*(?:"([^"]+)"|(?:\w+\.)?([A-Z][A-Z_]+))/g)].map((m) => m[1] ?? NAMED[m[2]!] ?? m[2]!);
  const prefixes = [...source.matchAll(/\bstep\)?\??\.startsWith\("([^"]+)"\)/g)].map((m) => `${m[1]}any`);
  // `daemon.` is read by prefix for its newest row alone; `HOST_LOCK_SILENT_STEP` is skipped, never read.
  return [...new Set([...steps, ...prefixes])].filter((s) => !boardReadsStep(s) && !["daemon.any", "HOST_LOCK_SILENT_STEP", "string"].includes(s));
}

test("W1-T19269: a step a section reads and the filter drops is named", () => {
  const board = readFileSync(join(REPO_ROOT, "src/lib/status-board.ts"), "utf8");
  const shared = [aggregateCacheHitTotals, aggregateLearningsInjection, ledgerProposalVerdicts, releasedHumanTaskIds,
    qualifyReleaseEvidence, latestSpendPerMergedRow, readSelectorShadowUnreplayable].map(String).join("\n");
  assert.ok([...board.matchAll(/\bstep\)?\s*[!=]==\s*["A-Z]/g)].length >= 15, "the scan sees the board's step reads");
  assert.deepEqual(droppedSteps(board), []);
  assert.deepEqual(droppedSteps(shared), []);
  assert.deepEqual(droppedSteps('if (line.step !== "lane.new_summary") continue; row.step === NEW_STEP; String(l.step).startsWith("lane.")'),
    ["lane.new_summary", "NEW_STEP", "lane.any"], "a new read is named");
});
