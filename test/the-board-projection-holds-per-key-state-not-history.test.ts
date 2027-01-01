/**
 * W1-T9436: the heavy view lane kept one board entry per fact row it ever ingested (board:core 663,486 entries,
 * 370 MB kept bytes, serve.memory 2026-10-14T12:26:41Z). A re-derived task now reads its own rows from the fact
 * store, and the rows the now view walks are only the rows a declared retention rule holds. These tests compare
 * that board with one keeping every row (today's behaviour), and fail when a reader reads a step no rule keeps.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { deserialize } from "node:v8";
import { gunzipSync } from "node:zlib";
import {
  BOARD_ROW_PASSING_READS,
  BOARD_ROW_PROBE_FIELDS,
  BOARD_ROW_RETENTION,
  boardRowFields,
  canonicalProjection,
  createBoardProjection,
  readerRow,
  type BoardProjection,
  type BoardProjectionOptions,
  type BoardRetentionRule,
  type Row,
} from "#src/lib/board-projection.js";
import { BOARD_RESUME_SAVE_ROWS } from "#src/lib/board-resume.js";
import type { Clock } from "#src/lib/clock.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";
import { DECISION_RELEVANT_LEDGER_STEPS, MODEL_ATTRIBUTION_LEDGER_STEPS, RENDER_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { PLAN_ONLY_REVIEW_MARKER_STEP } from "#src/lib/ledger-carry.js";
import { createLedgerProjector, isFactStep, openProjectorReadModel, type LedgerProjector } from "#src/lib/ledger-projector.js";
import { createNowView, type NowViewContext, type NowViewData, type NowViewOptions } from "#src/lib/now-view.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { runConsistencyCheck, type OracleWindow } from "#src/lib/read-model-consistency.js";
import { acquireLease, type ReadModelDb, type ReadModelLease } from "#src/lib/read-model-db.js";
import { computeBoardSnapshot, feedRecentActivity, recentActivityEntries, savedRecentActivity, type BoardDeps } from "#src/lib/board.js";
import { projectPlan, type GitHub, type PrRef } from "#src/lib/status.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = { after: (fn: () => void) => void };

/** Sunday 23:50 UTC: ten minutes before both a UTC day and an ISO week end. */
const NOW0 = Date.parse("2026-10-11T23:50:00.000Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const IDS = ["W1-T1", "W1-T2", "W1-T3", "W1-T4", "W1-T5", "W1-T6", "W1-T7"];
const task = (id: string): Task => ({ id, title: `task ${id}`, repo: "remudero", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 });
const PLAN: Plan = { tasks: IDS.map(task), byId: new Map(IDS.map((id) => [id, task(id)])) };
const url = (pr: number): string => `https://github.com/o/r/pull/${pr}`;
const at = (ms: number): string => new Date(ms).toISOString();
const HUMAN = { authority: "interactive-cli" };

/** Open pull requests: #14's GitHub head is the OLDER one its sweep rows named, #15's is one no sweep row names yet, and
 *  #99 is a hand PR the sweep files under SWEEP. */
const OPEN: PrRef[] = [
  { number: 11, url: url(11), state: "OPEN", headRefName: "run-W1-T1-1", headRefOid: "h1b", title: "one" },
  { number: 13, url: url(13), state: "OPEN", headRefName: "run-W1-T3-1", headRefOid: "h3b", title: "three" },
  { number: 14, url: url(14), state: "OPEN", headRefName: "run-W1-T4-1", headRefOid: "h4a", title: "four" },
  { number: 15, url: url(15), state: "OPEN", headRefName: "run-W1-T5-1", headRefOid: "h5c", title: "five" },
  { number: 99, url: url(99), state: "OPEN", headRefName: "hand-fix", headRefOid: "h99", title: "hand" },
];
const GATEWAY = {
  readFailed: () => false,
  prByRef: (ref: number | string) => OPEN.find((pr) => pr.number === ref || pr.url === ref) ?? null,
  findMergedByTrailer: () => null, findMergedByHeadBranch: () => [], listMergedHeadBranches: () => [],
  listOpenHeadBranches: () => OPEN, headRefName: () => undefined, prBody: () => undefined,
  issueByUrl: (issue: string) => ({ state: issue.endsWith("/2") ? "CLOSED" : "OPEN", title: `issue ${issue}` }),
} as unknown as GitHub;

/** Every reader's steps: repeats and changes of dispositions over two heads, holds of each scope, escalations of a plan
 *  task, a task-less one and a dependency review, merges with and without a url, costs across days and weeks, an
 *  in-flight run with worker rows, a DAEMON-lane row naming a task only in `task`, and steps no now-view reader reads. */
function history(): Row[] {
  const out: Row[] = [];
  const row = (ms: number, r: Row): void => void out.push({ ts: at(ms), host: "h1", ...r });
  const old = NOW0 - 9 * DAY;
  for (let k = 1; k <= 6; k++) {
    const id = `W1-T${k}`;
    const pr = 10 + k;
    const t = old + k * 60_000;
    row(t, { step: "run.start", task_id: id, run_id: `r${k}a`, type: "implement" });
    row(t + 1_000, { step: "worker.assignment", task_id: id, run_id: `r${k}a`, model: "sonnet" });
    row(t + 2_000, { step: "implement.done", task_id: id, run_id: `r${k}a`, cost_usd: 0.2 + k / 100, num_turns: 4, provider: "anthropic", subtype: "success" });
    row(t + 3_000, { step: "pr.opened", task_id: id, run_id: `r${k}a`, pr_url: url(pr), pr_number: pr, ...(k === 5 ? { plan_only: true } : {}) });
    row(t + 4_000, { step: "review.posted", task_id: id, run_id: `r${k}a`, pr_url: url(pr), head_sha: `h${k}a`, state: "COMMENTED", ...(k === 5 ? { plan_only: true } : {}) });
    for (let n = 0; n < 3; n++) row(t + 5_000 + n, { step: "sweep.disposed", task_id: id, pr_number: pr, pr_url: url(pr), head_sha: `h${k}a`, disposition: "waiting", reason: "checks pending" });
    row(t + 6_000, { step: "verdict", task_id: id, run_id: `r${k}a`, verdict: "blocked_ci", cost_usd: 0.25 });
    // Six days later: a disposition change on the same head, its repeat, then a new head waiting again.
    const later = NOW0 - 3 * DAY + k * 60_000;
    row(later, { step: "sweep.disposed", task_id: id, pr_number: pr, pr_url: url(pr), head_sha: `h${k}a`, disposition: "blocked-fixable", reason: "strike 1/2" });
    row(later + 1, { step: "sweep.disposed", task_id: id, pr_number: pr, pr_url: url(pr), head_sha: `h${k}a`, disposition: "blocked-fixable", reason: "strike 1/2" });
    row(later + 2, { step: "sweep.disposed", task_id: id, pr_number: pr, pr_url: url(pr), head_sha: `h${k}b`, disposition: k === 3 ? "blocked-fixable" : "waiting", reason: k === 3 ? "fix strikes exhausted (3/2)" : "checks pending" });
  }
  const today = NOW0 - 14 * 60 * 60_000; // 09:50 on the build's day
  // W1-T1: in flight since yesterday, costs on both days, a worker still writing.
  row(NOW0 - DAY, { step: "run.start", task_id: "W1-T1", run_id: "r1b", type: "implement" });
  row(NOW0 - DAY + 60_000, { step: "implement.done", task_id: "W1-T1", run_id: "r1b", cost_usd: 0.31, num_turns: 7 });
  row(today, { step: "fix.done", task_id: "W1-T1", run_id: "r1b", cost_usd: 0.07, num_turns: 2, strike: 1 });
  row(NOW0 - 10 * 60_000, { step: "worker.activity", task_id: "W1-T1", run_id: "r1b", event_kind: "message", requested_model: "opus" });
  // W1-T2: merged today, once by its run's verdict (no url: the run's pr.opened names it) and once by the sweep's credit.
  row(today - 60 * 60_000, { step: "run.start", task_id: "W1-T2", run_id: "r2b", type: "fix" });
  row(today - 30 * 60_000, { step: "pr.opened", task_id: "W1-T2", run_id: "r2b", pr_url: url(12), pr_number: 12 });
  row(today, { step: "verdict", task_id: "W1-T2", run_id: "r2b", verdict: "merged", cost_usd: 0.4 });
  row(today + 60 * 60_000, { step: "verdict.merged", task_id: "W1-T2", pr_url: url(12), pr_number: 12 });
  row(today + 70 * 60_000, { step: "verdict.merged", task_id: "W1-T6", pr_url: url(16), pr_number: 16 });
  row(today + 2 * 60 * 60_000, { step: "worker.assignment", task_id: "W1-T2", run_id: "r2c", model: "sonnet" });
  // W1-T3: a run this week with a verdict on Friday and another today, a human hold on its PR, then two engages no human
  // made: one naming another task, the newest naming none.
  row(NOW0 - 2 * DAY, { step: "run.start", task_id: "W1-T3", run_id: "r3b", type: "implement" });
  row(NOW0 - 2 * DAY + 30_000, { step: "implement.done", task_id: "W1-T3", run_id: "r3b", cost_usd: 0.11, num_turns: 5 });
  row(NOW0 - 2 * DAY + 60_000, { step: "verdict", task_id: "W1-T3", run_id: "r3b", verdict: "failed", cost_usd: 0.5 });
  row(today + 60 * 60_000, { step: "implement.done", task_id: "W1-T3", run_id: "r3b", cost_usd: 0.02, num_turns: 1 });
  row(today + 2 * 60 * 60_000, { step: "verdict", task_id: "W1-T3", run_id: "r3b", verdict: "no_pr", cost_usd: 0.06 });
  row(NOW0 - 2 * DAY + 120_000, { step: "automerge.hold_engaged", task_id: "W1-T3", pr_number: 13, by: "craig", reason: "wait for the deploy", ...HUMAN });
  row(NOW0 - DAY - 60_000, { step: "automerge.hold_engaged", task_id: "W1-T9", pr_number: 13, by: "bot", reason: "auto", authority: "daemon" });
  row(NOW0 - DAY - 30_000, { step: "automerge.hold_engaged", pr_number: 13, by: "bot", reason: "auto", authority: "daemon" });
  row(NOW0 - DAY - 10_000, { step: "automerge.hold_released", pr_number: 13, authority: "daemon" });
  row(NOW0 - 12 * 60 * 60_000, { step: "worker.assignment", task_id: "W1-T9", run_id: "r9a", model: "sonnet" });
  row(today + 3 * 60 * 60_000, { step: "run.start", task_id: "W1-T3", run_id: "r3c", type: "fix" });
  // Holds of every scope: #14 engaged then released, a fleet hold engaged then released, #15 engaged by no human.
  row(NOW0 - 3 * DAY, { step: "automerge.hold_engaged", task_id: "W1-T4", pr_number: 14, by: "craig", reason: "hold", ...HUMAN });
  row(NOW0 - 2 * DAY, { step: "automerge.hold_released", task_id: "W1-T4", pr_number: 14, ...HUMAN });
  row(NOW0 - 5 * DAY, { step: "automerge.hold_engaged", by: "craig", reason: "fleet freeze", authority: "console-confirmed" });
  row(NOW0 - 4 * DAY, { step: "automerge.hold_released", authority: "console-confirmed" });
  row(NOW0 - 3 * DAY, { step: "automerge.hold_engaged", by: "craig", reason: "fleet freeze again", authority: "console-confirmed" });
  // #17's only hold row is a release no human made: the standing fleet hold still names it.
  row(NOW0 - 6 * DAY, { step: "automerge.hold_released", pr_number: 17, authority: "daemon" });
  row(NOW0 - DAY, { step: "automerge.hold_engaged", task_id: "W1-T5", pr_number: 15, by: "bot", reason: "auto", authority: "daemon" });
  // Escalations: W1-T4's is superseded by a later run, W1-T6's stands, a task-less probe escalated twice, a closed one, a dependency review.
  row(NOW0 - 4 * DAY, { step: "escalation.issue_opened", task_id: "W1-T4", issue_url: "https://github.com/o/r/issues/1", class: "MANUAL" });
  row(NOW0 - 3 * DAY, { step: "run.start", task_id: "W1-T4", run_id: "r4b", type: "implement" });
  row(NOW0 - 3 * DAY + 60_000, { step: "verdict", task_id: "W1-T4", run_id: "r4b", verdict: "no_pr", cost_usd: 0.1 });
  // An old run's costs this week and today, each after its first row of the window, outside W1-T4's current run (started
  // after both). Today's runs are summed in the order of their first rows, and these costs make that order show.
  row(NOW0 - 2 * DAY - 10 * 60_000, { step: "worker.assignment", task_id: "W1-T4", run_id: "r4a", model: "sonnet" });
  row(NOW0 - 2 * DAY + 10 * 60_000, { step: "fix.done", task_id: "W1-T4", run_id: "r4a", cost_usd: 0.06, num_turns: 2, strike: 1 });
  row(today - 30 * 60_000, { step: "worker.assignment", task_id: "W1-T4", run_id: "r4a", model: "sonnet" });
  row(today + 70 * 60_000, { step: "fix.done", task_id: "W1-T4", run_id: "r4a", cost_usd: 0.11, num_turns: 1, strike: 2 });
  row(today + 100 * 60_000, { step: "run.start", task_id: "W1-T4", run_id: "r4c", type: "fix" });
  // W1-T5's run since yesterday: today its first row is the worker's (a stand-in), its cost comes later.
  row(NOW0 - DAY - 60 * 60_000, { step: "run.start", task_id: "W1-T5", run_id: "r5b", type: "implement" });
  row(today - 45 * 60_000, { step: "worker.activity", task_id: "W1-T5", run_id: "r5b", event_kind: "working", requested_model: "sonnet" });
  row(today + 80 * 60_000, { step: "implement.done", task_id: "W1-T5", run_id: "r5b", cost_usd: 0.1, num_turns: 2 });
  row(NOW0 - 2 * DAY, { step: "escalation.issue_opened", task_id: "W1-T6", issue_url: "https://github.com/o/r/issues/3", class: "HARD_STOP" });
  row(NOW0 - 7 * DAY, { step: "escalation.issue_opened", task_id: "T-PROBE", issue_url: "https://github.com/o/r/issues/4", class: "PROBE" });
  row(NOW0 - 2 * DAY, { step: "escalation.issue_opened", task_id: "T-PROBE", issue_url: "https://github.com/o/r/issues/5", class: "PROBE" });
  row(NOW0 - 6 * DAY, { step: "escalation.issue_opened", task_id: "T-CLOSED", issue_url: "https://github.com/o/r/issues/2", class: "PROBE" });
  row(NOW0 - 6 * DAY, { step: "escalation.issue_opened", task_id: "dep-review-PR40", issue_url: "https://github.com/o/r/issues/6", class: "MANUAL" });
  row(NOW0 - 5 * DAY, { step: "dep-review.decided", task_id: "dep-review-PR40", pr_url: url(40), decision: "hold", review_decision: "hold" });
  row(NOW0 - 4 * DAY, { step: "ratify.approved", task_id: "W1-T5", released: "verify-human" });
  row(NOW0 - 4 * DAY, { step: "verify_human.judged", task_id: "W1-T5", judge_decision: "needs_operator", judge_reason: "a person must look" });
  row(today, { step: "triage.start", feedback_id: "fb-1" });
  // W1-T6: DAEMON-lane rows name it only in `task` — a breaker row, a capacity refusal, and the independent block that
  // stops it (read by its derive's latch, so a bucket read by task_id alone derives it unblocked).
  row(NOW0 - 2 * DAY + 60_000, { step: "dispatch.circuit_broken", task_id: "DAEMON", task: "W1-T6", freshCount: 3 });
  row(NOW0 - 2 * DAY + 120_000, { step: "daemon.spawn_infra_blocked", task_id: "DAEMON", task: "W1-T6" });
  row(NOW0 - 2 * DAY + 180_000, { step: "dispatch.blocked_independent", task_id: "DAEMON", task: "W1-T6", run_id: "r6x", verdict: "blocked_budget" });
  row(NOW0 - 8 * DAY, { step: "daemon.boot", head_sha: "c1" });
  row(NOW0 - DAY, { step: "daemon.boot", head_sha: "c2" });
  // W1-T6's newest change is a row no other rule keeps; its newest rows are sweep repeats.
  row(today + 3 * 60 * 60_000, { step: "worker.assignment", task_id: "W1-T6", run_id: "r6b", model: "sonnet" });
  row(NOW0 - 30 * 60_000, { step: "sweep.disposed", task_id: "W1-T6", pr_number: 16, pr_url: url(16), head_sha: "h6b", disposition: "waiting", reason: "checks pending" });
  row(NOW0 - 29 * 60_000, { step: "sweep.disposed", task_id: "W1-T6", pr_number: 16, pr_url: url(16), head_sha: "h6b", disposition: "waiting", reason: "checks pending" });
  // W1-T7's newest row is a repeat on a PR whose newest row the sweep filed under SWEEP.
  row(NOW0 - 9 * DAY, { step: "run.start", task_id: "W1-T7", run_id: "r7a", type: "implement" });
  row(NOW0 - DAY, { step: "sweep.disposed", task_id: "W1-T7", pr_number: 97, pr_url: url(97), head_sha: "h97", disposition: "waiting", reason: "checks pending" });
  row(NOW0 - DAY + 1, { step: "sweep.disposed", task_id: "W1-T7", pr_number: 97, pr_url: url(97), head_sha: "h97", disposition: "waiting", reason: "checks pending" });
  row(NOW0 - DAY + 2, { step: "sweep.disposed", task_id: "SWEEP", pr_number: 97, pr_url: url(97), head_sha: "h97", disposition: "waiting", reason: "checks pending" });
  // A PR whose sweep rows carry no head: only its newest disposition says it is blocked.
  row(NOW0 - 6 * DAY, { step: "sweep.disposed", task_id: "SWEEP", pr_number: 98, pr_url: url(98), disposition: "blocked-ambiguous", reason: "two owners" });
  row(NOW0 - 6 * DAY + 1, { step: "sweep.disposed", task_id: "SWEEP", pr_number: 98, pr_url: url(98), disposition: "blocked-ambiguous", reason: "two owners, still" });
  // A hand PR the sweep files under SWEEP, and steps nothing on the projection path reads.
  row(NOW0 - DAY, { step: "sweep.disposed", task_id: "SWEEP", pr_number: 99, pr_url: url(99), head_sha: "h99", disposition: "conflicted", reason: "merge conflict" });
  row(NOW0 - DAY + 1, { step: "sweep.disposed", task_id: "SWEEP", pr_number: 99, pr_url: url(99), head_sha: "h99", disposition: "conflicted", reason: "merge conflict" });
  row(NOW0 - 5 * 60_000, { step: "sweep.pass", task_id: "DAEMON" });
  return out.sort((a, b) => Date.parse(String(a.ts)) - Date.parse(String(b.ts)));
}

/** Rows a live minute appends: ten repeats and one change on #11's head, a cost, worker activity, a second triage claim. */
function appended(ms: number): Row[] {
  const out: Row[] = [];
  for (let n = 0; n < 10; n++) out.push({ ts: at(ms + n), host: "h1", step: "sweep.disposed", task_id: "W1-T1", pr_number: 11, pr_url: url(11), head_sha: "h1b", disposition: "waiting", reason: "checks pending" });
  out.push({ ts: at(ms + 20), host: "h1", step: "sweep.disposed", task_id: "W1-T1", pr_number: 11, pr_url: url(11), head_sha: "h1b", disposition: "blocked-fixable", reason: "strike 1/2" });
  out.push({ ts: at(ms + 30), host: "h1", step: "implement.done", task_id: "W1-T1", run_id: "r1b", cost_usd: 0.05, num_turns: 1 });
  out.push({ ts: at(ms + 40), host: "h1", step: "worker.activity", task_id: "W1-T1", run_id: "r1b", event_kind: "working" });
  out.push({ ts: at(ms + 50), host: "h1", step: "triage.start", feedback_id: "fb-1" });
  return out;
}

/** Monday's first minutes: a run, its cost and merge on the new day and week, and a sweep credit with no run. */
function nextDay(ms: number): Row[] {
  return [
    { ts: at(ms), host: "h1", step: "run.start", task_id: "W1-T5", run_id: "r5c", type: "implement" },
    { ts: at(ms + 1_000), host: "h1", step: "implement.done", task_id: "W1-T5", run_id: "r5c", cost_usd: 0.12, num_turns: 3 },
    { ts: at(ms + 2_000), host: "h1", step: "pr.opened", task_id: "W1-T5", run_id: "r5c", pr_url: url(16), pr_number: 16 },
    { ts: at(ms + 3_000), host: "h1", step: "verdict", task_id: "W1-T5", run_id: "r5c", verdict: "merged", cost_usd: 0.13 },
    { ts: at(ms + 4_000), host: "h1", step: "verdict.merged", task_id: "W1-T4", pr_url: url(14), pr_number: 14 },
    // A merge stamped with an offset: Sunday by its text, Monday by its instant. The two merge readers disagree on its day.
    { ts: "2026-10-11T23:02:00.000-01:00", host: "h1", step: "verdict", verdict: "merged", task_id: "W1-T8" },
    { ts: at(ms + 4_500), host: "h1", step: "worker.assignment", task_id: "W1-T8" },
  ];
}

const FEEDBACK: FeedbackEntry[] = [
  { id: "fb-1", ts: at(NOW0 - DAY), raw: "the board is slow", attachments: [], origin: "console", status: "new" } as unknown as FeedbackEntry,
];

interface World {
  root: string;
  db: ReadModelDb;
  lease: ReadModelLease;
  projector: LedgerProjector;
  ledgerDir: string;
  clock: Clock;
  set(ms: number): void;
  append(rows: Row[]): void;
  view(extra?: Partial<NowViewOptions>): ReturnType<typeof createNowView>;
  board(over?: Partial<BoardProjectionOptions>): BoardProjection;
  ctx(): NowViewContext;
}

function world(t: TestCtx, rows: Row[] = history()): World {
  const root = readModelFixtureDir(t, "board-keeps-per-key").dir;
  let ms = NOW0;
  const clock: Clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const ledgerDir = join(root, "core", "state");
  mkdirSync(ledgerDir, { recursive: true });
  const feedbackRoot = join(root, "checkout");
  mkdirSync(join(feedbackRoot, "plan", "feedback"), { recursive: true });
  const db = openProjectorReadModel(join(root, "home"), "core", clock);
  onReadModelClose(t, () => db.close());
  const got = acquireLease(db, { clock, ttlMs: 1e12 });
  assert.ok(got.ok);
  const projector = createLedgerProjector({ ledgerDir, db, lease: got.lease, clock });
  const append = (more: Row[]): void => {
    appendFileSync(join(ledgerDir, "ledger.ndjson"), more.map((r) => `${JSON.stringify(r)}\n`).join(""));
    projector.tick();
  };
  append(rows);
  const instance = { name: "core", ledgerDir, repo: "o/r", feedbackRoot };
  return {
    root, db, lease: got.lease, projector, ledgerDir, clock, append, set: (to) => void (ms = to),
    view: (extra = {}) => createNowView({
      instances: [instance], clock, readPlan: () => PLAN, github: () => ({ github: GATEWAY, generation: "g", source: { asOf: null, state: "fresh" } }),
      hostProbe: { rateLimit: () => 5_000, diskFree: () => 1_000_000, readLive: () => [] }, listGrilling: () => FEEDBACK, planBehind: () => ({ commits: 0 }),
      ...extra,
    }),
    board: (over = {}) => createBoardProjection({
      db, ledgerPath: join(ledgerDir, "ledger.ndjson"), clock, readPlan: () => PLAN, github: GATEWAY, githubGeneration: () => "g1",
      readCreditStore: () => ({}), readCreditOverrideFile: () => "", ...over,
    }),
    ctx: () => ({
      now: ms, switches: { views: { now: "shadow" } },
      instances: [{ state: { instance: "core", generation: Number(db.meta("generation")), lease: "held", failures: 0, tickedAt: ms, newestTs: null }, db, lease: got.lease }],
    }),
  };
}

function built(w: World, view: ReturnType<typeof createNowView>): NowViewData {
  const c = w.ctx();
  while (!view.prepare(c, () => true)) { /* to ready */ }
  const bodies = view.materialize(c);
  assert.equal(bodies.length, 1, "control: one body");
  return bodies[0]!.data;
}

const persisted = (db: ReadModelDb): Record<string, string> => Object.fromEntries(db.prepare("SELECT task_id, json FROM task_projection ORDER BY task_id").all()
  .map((r) => [String(r.task_id), canonicalProjection(JSON.parse(String(r.json)))]));

function drain(board: BoardProjection, opts: { force?: boolean } = { force: true }): void {
  let n = 0;
  while (!board.update(opts).caughtUp && n++ < 1_000) { /* to caught up */ }
}

/** The reference arm: every row kept, every task derived from them (today's board). */
const EVERY_ROW: Partial<BoardProjectionOptions> = { keepEveryRow: true, deriveFromRows: true };

test("W1-T9436: the now view built from kept rows equals the one built from every row", (t) => {
  const kept = world(t);
  const every = world(t);
  const both = (f: (w: World) => void): void => { f(kept); f(every); };
  let keptView = kept.view();
  let everyView = every.view({ boardOptions: EVERY_ROW });
  // Beside the views, one board per arm whose whole snapshot is compared: its spend, live spend and raw activity times
  // are read by no published field of the now body, but each is a reader a rule serves.
  const keptBoard = kept.board();
  const everyBoard = every.board(EVERY_ROW);
  const snapshot = (w: World, board: BoardProjection): unknown => {
    let n = 0;
    while (!board.update({ force: true, readerNowMs: w.clock.now() }).caughtUp && n++ < 1_000) { /* to caught up */ }
    const rows = board.rows();
    const projections = board.projections();
    const deps = { plan: PLAN, ledgerPath: join(w.ledgerDir, "ledger.ndjson"), github: GATEWAY, readLedger: () => rows as Array<Record<string, unknown>>,
      ledgerIndex: board.index(rows), now: () => w.clock.now(), readCreditStore: () => ({}), readCreditOverrideFile: () => "" };
    return computeBoardSnapshot(deps, { reuseProjection: (task) => projections.get(task.id) });
  };
  /** A body with its world's temp root named the same way: a reason quoting a path under it is otherwise equal. */
  const portable = (w: World, data: NowViewData): unknown => JSON.parse(JSON.stringify(data).split(w.root).join("<root>"));
  const compare = (phase: string): NowViewData => {
    const a = built(kept, keptView);
    const b = built(every, everyView);
    assert.deepEqual(portable(kept, a), portable(every, b), `${phase}: the bodies are equal`);
    assert.deepEqual(persisted(kept.db), persisted(every.db), `${phase}: every task projection is equal`);
    assert.deepEqual(snapshot(kept, keptBoard), snapshot(every, everyBoard), `${phase}: the board snapshots are equal`);
    return a;
  };

  const cold = compare("cold");
  // Controls: the fixture reaches every reader the retention rules serve, and the kept board is the smaller one.
  assert.equal(Object.keys(persisted(kept.db)).length, IDS.length + 2, "every plan task and the two task-less escalations still open are projected");
  assert.ok(cold.actions.some((a) => a.kind === "blocked_pr") && cold.actions.some((a) => a.kind === "merge_held"), "blocked and held PR actions");
  assert.ok(cold.prQueue.rows.length === OPEN.length && cold.prQueue.rows.some((r) => r.disposition === "not-yet-observed"), "the queue joins exact heads");
  assert.ok(cold.recent.mergedToday.count > 0 && cold.recent.entries.length > 0, "today's merges and the recent feed");
  assert.ok(cold.board.spendTodayUsd > 0, "today's spend");
  assert.ok(cold.board.tasks.some((task) => task.phase), "an in-flight task");
  const sizes = (): [number, number] => [keptView.heldSizes().core!.rows, everyView.heldSizes().core!.rows];
  const [keptRows, everyRows] = sizes();
  assert.ok(keptRows < everyRows, `the kept board holds fewer rows: ${keptRows} of ${everyRows}`);

  // Warm: a row of an unread step moves only the ledger's clock.
  both((w) => { w.set(NOW0 + 5_000); w.append([{ ts: at(NOW0 + 5_000), host: "h1", step: "sweep.pass", task_id: "DAEMON" }]); });
  compare("warm");

  both((w) => { w.set(NOW0 + 60_000); w.append(appended(NOW0 + 60_000)); });
  compare("appended");

  // Monday 00:05: a new UTC day and a new ISO week.
  both((w) => { w.set(NOW0 + 15 * 60_000); w.append(nextDay(NOW0 + 15 * 60_000)); });
  const monday = compare("day-crossing");
  assert.ok(monday.recent.mergedToday.count === 2 && monday.recent.mergedToday.day === "2026-10-12", "Monday's merges alone");

  // Past the oracle interval: the board's no-reuse derive runs inside this build.
  both((w) => w.set(NOW0 + 27 * 60_000));
  compare("oracle-pass");

  // A restarted view: a cold ingest over the store, reusing the persisted projections.
  keptView = kept.view();
  everyView = every.view({ boardOptions: EVERY_ROW });
  both((w) => w.set(NOW0 + 28 * 60_000));
  compare("restart");
});

test("W1-T9436: superseding rows leave the board projection holding one entry per key", (t) => {
  const w = world(t);
  const kept = w.board();
  const every = w.board({ keepEveryRow: true });
  drain(kept);
  drain(every);
  const sweep = (ms: number, disposition: string): Row => ({ ts: at(ms), host: "h1", step: "sweep.disposed", task_id: "W1-T1", pr_number: 11, pr_url: url(11), head_sha: "h1b", disposition, reason: "r" });
  w.set(NOW0 + 1_000);
  w.append([sweep(NOW0 + 1_000, "waiting")]);
  drain(kept);
  drain(every);
  const before = [kept.size().rows, every.size().rows];
  const placeholders = (): number => kept.rows().filter((r) => r.step === "read_model.run_activity" && r.task_id === "W1-T1").length;
  assert.equal(placeholders(), 1, "control: W1-T1's newest change is still its run's placeholder");
  w.set(NOW0 + 2_000);
  w.append(Array.from({ length: 10 }, (_, n) => sweep(NOW0 + 2_000 + n, n === 5 ? "blocked-fixable" : n > 5 ? "blocked-fixable" : "waiting")));
  drain(kept);
  drain(every);
  assert.equal(every.size().rows, before[1]! + 10, "control: the reference arm grows by the ten appended rows");
  // The PR's new change is now W1-T1's newest change, so the placeholder that held that key goes (W1-T18931).
  assert.equal(placeholders(), 0);
  assert.equal(kept.size().rows, before[0]! - 1, "entries track keys, not history");
  assert.equal(kept.rows().length - 1, kept.size().rows, "rows() returns the rows the projection holds, less its sentinel");
  const held = kept.rows().filter((r) => r.step === "sweep.disposed" && r.pr_number === 11);
  assert.ok(held.length <= 3, `PR #11 holds its newest row and its newest change: ${held.length}`);
  assert.deepEqual(canonicalProjections(kept), canonicalProjections(every), "and the board it derives is unchanged");
});

const canonicalProjections = (board: BoardProjection): Record<string, string> => Object.fromEntries([...board.projections()].map(([id, p]) => [id, canonicalProjection(p)]).sort());

/** The (step, field) reads the now view made outside the derive: of rows holding that field, or with `absent` of any
 *  row, which then answers a field it lacks with that value, so a reader goes on to the next field it reads. */
function recordingProxy(reads: Set<string>, absent?: { value: unknown }): (rows: ReadonlyArray<Row>) => ReadonlyArray<Row> {
  return (rows) => rows.map((row) => new Proxy(row, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && prop !== "step" && (absent || Object.hasOwn(target, prop)) && typeof target.step === "string") reads.add(`${target.step}\u0000${prop}`);
      if (absent && typeof prop === "string" && !Object.hasOwn(target, prop)) return absent.value;
      return Reflect.get(target, prop, receiver) as unknown;
    },
  }));
}

/** The reads no rule covers: a rule covers a step it names (or every step) and a field it declares. */
function uncovered(reads: Set<string>, rules: ReadonlyArray<Pick<BoardRetentionRule, "steps" | "fields">>): string[] {
  return [...reads].filter((read) => {
    const [step, field] = read.split("\u0000") as [string, string];
    if (BOARD_ROW_PROBE_FIELDS.has(field)) return false;
    return !rules.some((rule) => (rule.steps === "*" || rule.steps.includes(step)) && rule.fields.includes(field));
  }).map((read) => read.replace("\u0000", ".")).sort();
}

test("W1-T9436: every step a now-view reader reads has a retention rule", (t) => {
  const w = world(t);
  const reads = new Set<string>();
  const view = w.view({ boardOptions: { keepEveryRow: true }, wrapBoardRows: recordingProxy(reads) });
  built(w, view);
  w.set(NOW0 + 60_000);
  w.append(appended(NOW0 + 60_000));
  built(w, view);
  assert.ok(reads.size > 10, `control: the census recorded the readers' reads (${reads.size})`);
  assert.ok(reads.has("sweep.disposed\u0000disposition") && reads.has("automerge.hold_engaged\u0000by"), "control: it saw the PR readers");
  assert.deepEqual(uncovered(reads, BOARD_ROW_RETENTION), [], "every read step and field is kept by a rule");
  // Positive control: drop the rules keeping the newest disposition per PR and the census names that step.
  const without = BOARD_ROW_RETENTION.filter((rule) => !(rule.steps !== "*" && rule.steps.includes("sweep.disposed")));
  assert.ok(uncovered(reads, without).some((read) => read.startsWith("sweep.disposed.")), "a missing rule is named");
});

test("W1-T9436: a re-derived task reads its rows from the store, never from the kept rows", (t) => {
  const w = world(t);
  const board = w.board();
  drain(board);
  const touched: string[] = [];
  const trap = new Proxy([] as Row[], {
    get(target, prop, receiver) {
      if (prop !== "constructor") touched.push(String(prop));
      return Reflect.get(target, prop, receiver) as unknown;
    },
  });
  const deps = {
    ledgerPath: join(w.ledgerDir, "ledger.ndjson"), github: GATEWAY, readLedger: () => trap, now: () => w.clock.now(),
    readCreditStore: () => ({}), writeCreditStore: () => {}, readCreditOverrideFile: () => "", skipUncreditedBuildWarning: true as const,
  };
  const fromStore = projectPlan(PLAN, { ...deps, ledgerIndex: board.index(trap) });
  assert.deepEqual(touched, [], "no derive helper walked the rows array");
  const reference = w.board(EVERY_ROW);
  drain(reference);
  const canon = (m: Map<string, unknown>) => Object.fromEntries([...m].map(([id, p]) => [id, canonicalProjection(p as never)]).sort());
  assert.deepEqual(canon(fromStore), canonicalProjections(reference), "the store-read derive equals the every-row one");
  assert.equal(fromStore.get("W1-T6")?.independentFailureBlocked, true, "control: W1-T6 is blocked by the row naming it only in `task`");
});

test("W1-T9436: the store index reads plan-only filing urls and reviewed heads", (t) => {
  const rows: Row[] = [
    { step: "pr.opened", plan_only: true, pr_url: url(11) },
    { step: "pr.opened", plan_only: true, pr_url: 12 },
    { step: "review.posted", plan_only: true, pr_url: url(13), head_sha: "h13a" },
    { step: "review.posted", plan_only: true, pr_url: url(13), head_sha: "h13b" },
    { step: "review.posted", plan_only: true, pr_url: url(13), head_sha: "h13a" },
    { step: PLAN_ONLY_REVIEW_MARKER_STEP, plan_only: true, pr_url: url(14), head_sha: "h14" },
    { step: "review.posted", plan_only: true, pr_url: url(15), head_sha: 15 },
    { step: "review.posted", plan_only: true, head_sha: "missing-url" },
    { step: "pr.opened", pr_url: url(16) },
    { step: "review.posted", pr_url: url(16), head_sha: "ordinary-review" },
  ].map((row, n) => ({ ts: at(NOW0 - 1_000 + n), ...row }));
  const w = world(t, rows);
  const board = w.board();
  drain(board);
  const index = board.index(board.rows());
  w.append([{ ts: at(NOW0), step: "pr.opened", plan_only: true, pr_url: url(17) }]);
  assert.deepEqual(index.planOnlyFilingPrUrls, new Set([url(11)]));
  assert.deepEqual(index.planOnlyReviewedHeads, new Map([
    [url(13), new Set(["h13a", "h13b"])],
    [url(14), new Set(["h14"])],
  ]));
  drain(board);
  const updated = board.index(board.rows());
  assert.deepEqual(updated.planOnlyReviewedHeads, index.planOnlyReviewedHeads);
  assert.deepEqual(updated.planOnlyFilingPrUrls, new Set([url(11), url(17)]));
});

test("W1-T9436: the projector keeps a task alias table, backfilled once from fact bodies", (t) => {
  const w = world(t);
  const aliases = () => w.db.prepare("SELECT task, seq FROM fact_alias ORDER BY seq").all().map((r) => `${String(r.task)}@${Number(r.seq)}`);
  const written = aliases();
  assert.equal(written.length, 3, "the three DAEMON-lane rows naming W1-T6 in `task`");
  assert.ok(written.every((a) => a.startsWith("W1-T6@")));
  w.db.exec("DELETE FROM fact_alias; DELETE FROM meta WHERE k = 'fact_alias'");
  createLedgerProjector({ ledgerDir: w.ledgerDir, db: w.db, lease: w.lease, clock: w.clock }).tick();
  assert.deepEqual(aliases(), written, "a store without the table's backfill gets it from its own fact bodies");
});

test("W1-T9436: the intern table holds only the kept rows' values", (t) => {
  const w = world(t);
  const board = w.board();
  drain(board);
  const values = new Set<string>();
  for (const row of board.rows()) for (const v of Object.values(row)) if (typeof v === "string" && v.length <= 96) values.add(v);
  assert.ok(board.internedStrings() > 0, "control: the table holds values");
  assert.ok(board.internedStrings() <= values.size, `no value of a dropped row stays interned: ${board.internedStrings()} of ${values.size}`);
});

/** {@link history} beside 400 more pull requests, each waiting three times: every loaded chunk lets some rows go. */
function longLoad(): Row[] {
  const waits: Row[] = [];
  for (let pr = 0; pr < 400; pr++) {
    for (let n = 0; n < 3; n++) {
      waits.push({ ts: at(NOW0 - 60 * 60_000 + pr * 10 + n), step: "sweep.disposed", task_id: "SWEEP", pr_number: 1_000 + pr, pr_url: url(1_000 + pr), head_sha: `w${pr}`, disposition: "waiting", reason: "checks pending" });
    }
  }
  return [...history(), ...waits];
}

test("W1-T14385 criterion 1: a chunked first load visits each kept row a bounded number of times", (t) => {
  const rows = longLoad();
  const w = world(t, rows);
  const board = w.board({ ingestChunkRows: 10 });
  const values = t.mock.method(Object, "values");
  drain(board);
  const visits = values.mock.callCount();
  values.mock.restore();
  assert.ok(visits < rows.length * 6, `${visits} row visits for ${rows.length} rows loaded in chunks of 10`);
});

test("W1-T14385 criterion 2: invariant:same-board — a chunked first load holds what a one-pass load holds", (t) => {
  const w = world(t, longLoad());
  const chunked = w.board({ ingestChunkRows: 10 });
  const whole = w.board({ ingestChunkRows: 100_000 });
  drain(chunked);
  drain(whole);
  const held = (board: BoardProjection) => ({
    rows: board.rows(), size: board.size(), strings: board.internedStrings(),
    projections: [...board.projections()].map(([id, p]) => [id, canonicalProjection(p)]).sort(),
  });
  assert.deepEqual(held(chunked), held(whole));
  assert.ok(chunked.rows().length < longLoad().length, "control: the load let rows go");
});

test("W1-T14410 criterion 1: a now build times the board and snapshot stages' parts", (t) => {
  const w = world(t);
  const view = w.view();
  built(w, view);
  const stages = view.stages(w.ctx()) ?? {};
  for (const part of ["board.ingest", "board.derive", "board.persist", "snapshot.project", "snapshot.rows", "snapshot.sections", "snapshot.queue"]) {
    assert.equal(typeof stages[part], "number", `${part} in ${JSON.stringify(stages)}`);
  }
});

test("W1-T14410 criterion 2: invariant:parts-within-the-stage — a derive's parts sum to no more than its elapsed time", (t) => {
  const w = world(t);
  const board = w.board();
  let update = board.update({ force: true });
  for (let n = 0; !update.caughtUp && n < 1_000; n++) update = board.update({ force: true });
  assert.equal(update.derived, true, "control: the update derived");
  const parts = Object.values(update.phases ?? {});
  assert.ok(parts.length >= 3);
  assert.ok(parts.reduce((a, b) => a + b, 0) <= update.elapsedMs);
});

/** A newer wait on each of the first `n` of {@link longLoad}'s pull requests, on the same head: each supersedes a kept row. */
function newerWaits(n: number): Row[] {
  return Array.from({ length: n }, (_, pr) => ({ ts: at(NOW0 + 1_000 + pr), step: "sweep.disposed", task_id: "SWEEP", pr_number: 1_000 + pr,
    pr_url: url(1_000 + pr), head_sha: `w${pr}`, disposition: "blocked-fixable", reason: "strike 1/2" }));
}

/** The distinct short string values of a board's rows past its clock sentinel: what its intern table holds. */
const rowValues = (board: BoardProjection): string[] => [...new Set(board.rows().slice(1).flatMap((row) => Object.values(row)
  .filter((v): v is string => typeof v === "string" && v.length <= 96)))].sort();

test("W1-T14431 criterion 1: a live update that lets rows go visits those rows, not every kept row", (t) => {
  const w = world(t, longLoad());
  const board = w.board();
  drain(board);
  const before = board.rows().length;
  w.append(newerWaits(5));
  const values = t.mock.method(Object, "values");
  drain(board);
  const visits = values.mock.callCount();
  values.mock.restore();
  assert.ok(before > 300, `control: the board holds many rows (${before})`);
  assert.ok(board.rows().length <= before, "control: the new rows replaced rows it held");
  assert.ok(visits < 60, `${visits} row visits for 5 rows in and 5 let go`);
});

test("W1-T14431 criterion 2: invariant:same-table — after rows are let go the table holds exactly the kept rows' values", (t) => {
  const w = world(t, longLoad());
  const board = w.board();
  drain(board);
  w.append(newerWaits(40));
  drain(board);
  assert.ok(rowValues(board).length > 0);
  assert.equal(board.internedStrings(), rowValues(board).length);
});

/** What a board says it did about its saved fold (W1-T18574). */
interface Said { step: string; extra: Record<string, unknown> }
const RESUME = { code: "a test's feed", save: () => undefined, load: () => {} };
/** A board that saves and resumes its fold, and the rows it logs about that. */
function resuming(w: World, over: Partial<BoardProjectionOptions> = {}): { board: BoardProjection; said: Said[]; steps(): string[] } {
  const said: Said[] = [];
  const board = w.board({ lease: w.lease, resume: RESUME, log: (step, extra) => void said.push({ step, extra }), ...over });
  return { board, said, steps: () => said.map((row) => row.step).filter((step) => /board_(resumed|not_resumed|saved|save_failed)$/.test(step)) };
}
/** Everything a reader can get from a board. */
const readable = (board: BoardProjection) => ({
  rows: board.rows(), size: board.size(), strings: board.internedStrings(), projections: canonicalProjections(board),
});
/** The state a board saves, without the arrival numbers: a stand-in is offered once per read, so they depend on the reads. */
function savedState(w: World, board: BoardProjection): unknown {
  w.db.exec("DROP TABLE IF EXISTS board_resume");
  board.save();
  const state = deserialize(gunzipSync(w.db.prepare("SELECT state FROM board_resume").get()!.state as Uint8Array)) as { numbers: { ins?: number } };
  delete state.numbers.ins;
  const plain = (v: unknown): unknown => v instanceof Map ? new Map([...v].map(([k, x]) => [plain(k), plain(x)])) : v instanceof Set ? new Set([...v].map(plain))
    : Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "ord" ? (x as number[])[0] : plain(x)])) : v;
  return plain(state);
}
/** The plan and GitHub after a sleep in which no row arrived: a task was filed that rows already name, one was withdrawn,
 *  one was renamed, and a pull request has a new title. */
const MOVED_TASKS = [...IDS.filter((id) => id !== "W1-T5"), "W1-T8"].map((id) => ({ ...task(id), title: id === "W1-T4" ? "renamed" : `task ${id}` }));
const MOVED_PLAN: Plan = { tasks: MOVED_TASKS, byId: new Map(MOVED_TASKS.map((one) => [one.id, one])) };
const MOVED_GATEWAY = { ...GATEWAY, prByRef: (ref: number | string) => { const pr = GATEWAY.prByRef(ref); return pr && { ...pr, title: `${pr.title} again` }; } } as GitHub;
/** Rows that arrive after a save: live rows, the next day's, a row older than every saved one, and a worker's stand-in. */
function whileAsleep(): Row[] {
  return [
    ...appended(NOW0 + 60_000),
    { ts: at(NOW0 - 20 * DAY), host: "h1", step: "sweep.disposed", task_id: "W1-T1", pr_number: 11, pr_url: url(11), head_sha: "h0", disposition: "waiting", reason: "late" },
    { ts: at(NOW0 - 20 * DAY), host: "h1", step: "run.start", task_id: "W1-T7", run_id: "r7z", type: "implement" },
    ...nextDay(NOW0 + 15 * 60_000),
  ];
}

test("W1-T18574 criterion 1: a resumed board reads only the rows added since it was saved", (t) => {
  const w = world(t, longLoad());
  const first = resuming(w);
  drain(first.board);
  assert.deepEqual(first.steps(), ["read_model.board_not_resumed", "read_model.board_saved"], "a store without a saved fold is read in full, then saved");
  assert.equal(first.said[0]!.extra.reason, "none");

  w.set(NOW0 + 16 * 60_000);
  const facts = (): number => Number(w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n);
  const before = facts();
  w.append(whileAsleep());
  const added = facts() - before;
  const next = resuming(w);
  let read = 0;
  for (let n = 0; n < 1_000; n++) {
    const update = next.board.update({ force: true });
    read += update.newRows;
    if (update.caughtUp) break;
  }
  assert.deepEqual(next.steps(), ["read_model.board_resumed"]);
  assert.ok(added > 10 && before > 1_000, `control: ${added} rows were added to ${before}`);
  assert.equal(read, added, "it read the added rows and none before them");
});

test("W1-T18574 criterion 2: a resumed board holds exactly what a full read of the same store holds", (t) => {
  const w = world(t, longLoad());
  drain(resuming(w).board);
  const compare = (phase: string, over: Partial<BoardProjectionOptions> = {}): void => {
    const next = resuming(w, over);
    drain(next.board);
    assert.ok(next.steps().includes("read_model.board_resumed"), `control: ${phase}: the board resumed`);
    w.db.exec("DROP TABLE board_resume");
    const cold = resuming(w, over);
    drain(cold.board);
    assert.ok(cold.steps().includes("read_model.board_not_resumed"), `control: ${phase}: the other board read in full`);
    assert.deepEqual(readable(next.board), readable(cold.board), phase);
    w.append([{ ts: at(w.clock.now()), host: "h1", step: "sweep.pass", task_id: "DAEMON" }]);
    drain(next.board);
    drain(cold.board);
    assert.deepEqual(savedState(w, next.board), savedState(w, cold.board), `${phase}: what the next rows are folded into`);
  };
  compare("nothing new");
  w.set(NOW0 + 60_000);
  w.append(newerWaits(40));
  compare("rows that replace saved ones");
  w.set(NOW0 + 16 * 60_000);
  w.append(whileAsleep());
  compare("a late row and a new day and week");
  w.set(NOW0 + 9 * DAY);
  compare("a week later with nothing new");
  w.set(NOW0 + 9 * DAY + 60_000);
  compare("another plan and other pull request titles, with nothing new", { readPlan: () => MOVED_PLAN, github: MOVED_GATEWAY, githubGeneration: () => "g2" });
});

test("W1-T18574 criterion 2: a now view resumed after a sleep shows what a view of every row shows", (t) => {
  const slept = world(t);
  const every = world(t);
  const said: string[] = [];
  const log = (step: string): void => void said.push(step);
  const portable = (w: World, data: NowViewData): unknown => JSON.parse(JSON.stringify(data).split(w.root).join("<root>"));
  const first = slept.view({ log });
  built(slept, first);
  for (const [phase, ms, rows] of [["the same evening", NOW0 + 60_000, appended(NOW0 + 60_000)], ["the next day", NOW0 + 15 * 60_000, nextDay(NOW0 + 15 * 60_000)]] as const) {
    for (const w of [slept, every]) {
      w.set(ms);
      w.append(rows);
    }
    said.length = 0;
    const woken = slept.view({ log });
    const body = built(slept, woken);
    assert.ok(said.includes("read_model.board_resumed"), `control: ${phase}: the view resumed`);
    assert.ok(body.recent.entries.length > 0, "control: the recent feed holds entries");
    assert.deepEqual(portable(slept, body), portable(every, built(every, every.view({ boardOptions: EVERY_ROW }))), phase);
    woken.save();
    assert.ok(said.includes("read_model.board_saved"), `${phase}: the view saved its fold when asked`);
  }
});

test("W1-T18574 criterion 2: a now view resumed under a changed plan, with no new row, shows what a full read shows", (t) => {
  const w = world(t);
  w.set(NOW0 + 15 * 60_000);
  w.append(nextDay(NOW0 + 15 * 60_000));
  const before = built(w, w.view());
  const moved = { readPlan: () => MOVED_PLAN, github: () => ({ github: MOVED_GATEWAY, generation: "g2", source: { asOf: null, state: "fresh" as const } }) };
  const said: string[] = [];
  const resumed = built(w, w.view({ ...moved, log: (step) => void said.push(step) }));
  assert.ok(said.includes("read_model.board_resumed"), "control: the view resumed");
  w.db.exec("DROP TABLE board_resume");
  const full = built(w, w.view(moved));
  const names = (body: NowViewData, id: string): boolean => body.recent.entries.some((entry) => entry.taskId === id);
  assert.deepEqual([names(before, "W1-T8"), names(before, "W1-T5")], [false, true], "control: the feed before the plan moved");
  assert.deepEqual([names(full, "W1-T8"), names(full, "W1-T5")], [true, false], "control: a full read shows the filed task and not the withdrawn one");
  assert.deepEqual(resumed, full);
});

test("W1-T18574 criterion 2: a saved feed keeps a filed task's entries behind many rows of unfiled ones", () => {
  const event = (id: string, n: number): Row => ({ ts: at(NOW0 + n * 1_000), task_id: id, step: "verdict", verdict: "FAIL" });
  const deps = (plan: Plan): BoardDeps => ({ plan, github: GATEWAY, ledgerPath: "" }) as unknown as BoardDeps;
  const rows = [event("W1-T1", 0), ...Array.from({ length: 4_500 }, (_, n) => event(n % 10 === 0 ? "W1-T8" : `W1-T${900 + n}`, n + 1))];
  const first = savedRecentActivity.create();
  feedRecentActivity(deps(PLAN), first, rows);
  const next = savedRecentActivity.create();
  savedRecentActivity.load(next, structuredClone(savedRecentActivity.save(first)));
  feedRecentActivity(deps(MOVED_PLAN), next, []);
  const full = savedRecentActivity.create();
  feedRecentActivity(deps(MOVED_PLAN), full, rows);
  assert.equal(recentActivityEntries(full).length, 20, "control: a page of the filed task's entries");
  assert.deepEqual(recentActivityEntries(next), recentActivityEntries(full));
  assert.ok((savedRecentActivity.save(next) as { log: unknown[] }).log.length <= 2_000, "the saved feed stays bounded");
});

test("W1-T18574 criterion 3: a saved board that may not fit is not used, and the reason is logged", (t) => {
  const w = world(t);
  const cold = (): unknown => {
    const board = w.board({ lease: w.lease });
    drain(board);
    return readable(board);
  };
  const refused = (over?: Partial<BoardProjectionOptions>): unknown => {
    const next = resuming(w, over);
    drain(next.board);
    assert.deepEqual(next.steps(), ["read_model.board_not_resumed", "read_model.board_saved"], "read in full, then saved again");
    assert.deepEqual(readable(next.board), cold(), "the board is the one a full read gives");
    return next.said.find((row) => row.step === "read_model.board_not_resumed")!.extra.reason;
  };
  assert.equal(refused(), "none");
  assert.equal(refused({ resume: { ...RESUME, code: "another feed" } }), "code_moved", "other code made it");
  assert.equal(refused(), "code_moved");
  w.db.exec("DELETE FROM fact WHERE seq = (SELECT min(seq) FROM fact WHERE step = 'sweep.disposed')");
  assert.equal(refused(), "facts_moved", "a fact row under it was deleted");
  w.db.exec("UPDATE fact SET ts_ms = ts_ms + 1 WHERE seq = (SELECT min(seq) FROM fact WHERE step = 'sweep.disposed')");
  assert.equal(refused(), "facts_moved", "a fact row under it moved in time");
  w.db.exec("UPDATE board_resume SET state = x'00'");
  assert.equal(refused(), "unreadable", "its bytes do not read");
  const last = resuming(w);
  drain(last.board);
  assert.deepEqual(last.steps(), ["read_model.board_resumed"], "control: the state saved after each refusal is used");
});

test("W1-T18574 criterion 3: a board that cannot save still shows its rows, and says so", (t) => {
  const w = world(t);
  const next = resuming(w, { resume: { ...RESUME, save: () => () => "a function does not serialize" } });
  drain(next.board);
  assert.deepEqual(next.steps().slice(0, 2), ["read_model.board_not_resumed", "read_model.board_save_failed"]);
  assert.ok(next.board.rows().length > 1);
});

test("W1-T18574 criterion 4: a running board saves again only after many rows or when asked", (t) => {
  const w = world(t);
  const next = resuming(w);
  drain(next.board);
  w.set(NOW0 + 60_000);
  w.append(appended(NOW0 + 60_000));
  drain(next.board);
  const saves = (): number => next.steps().filter((step) => step === "read_model.board_saved").length;
  assert.ok(appended(NOW0).length < BOARD_RESUME_SAVE_ROWS);
  assert.equal(saves(), 1, "a few live rows write nothing");
  next.board.save();
  assert.equal(saves(), 2, "asked, it saves");
  next.board.save();
  assert.equal(saves(), 2, "asked again with nothing new, it writes nothing");
});

const OLD_BOARD_FACT = { ts: at(NOW0 - HOUR), step: "sweep.pass", host: "h1" };

function duplicateFact(w: World, step: string): number {
  const copy = w.db.prepare(`INSERT INTO fact(ts, ts_ms, step, task_id, run_id, body)
    SELECT ts, ts_ms, step, task_id, run_id, body FROM fact WHERE step = ? ORDER BY ts_ms, seq LIMIT 1`).run(step);
  assert.equal(copy.changes, 1, `control: the store has a ${step} to duplicate`);
  return Number(w.db.prepare("SELECT max(seq) AS high FROM fact").get()!.high);
}

function healBoardFacts(w: World, removed: number, window: OracleWindow = { t0: NOW0 - 30 * DAY, t1: NOW0 }): void {
  const check = runConsistencyCheck({
    db: w.db, lease: w.lease, clock: w.clock, ledgerDir: w.ledgerDir, instance: "core",
    metricLedgerPath: join(w.root, "metrics.ndjson"), window,
  });
  assert.equal(check.outcome, "healed");
  assert.equal(check.mismatches.factCorrupt, 1);
  assert.equal(w.db.prepare("SELECT seq FROM fact WHERE seq = ?").get(removed), undefined);
}

function factScanCursors(t: TestContext, w: World): number[] {
  const cursors: number[] = [];
  const prepare = w.db.prepare.bind(w.db);
  t.mock.method(w.db, "prepare", (sql: string, options?: Parameters<ReadModelDb["prepare"]>[1]) => {
    const statement = prepare(sql, options);
    if (!sql.startsWith("SELECT seq, ts, ts_ms, step, body FROM fact WHERE seq >")) return statement;
    return { ...statement, iterate: (...params: Parameters<typeof statement.iterate>) => {
      cursors.push(Number(params[0]));
      return statement.iterate(...params);
    } };
  });
  return cursors;
}

test("W1-T19899 criterion 1: a saved Now board resumes after the check deletes an unused fact", (t) => {
  const w = world(t);
  const removed = duplicateFact(w, "sweep.pass");
  built(w, w.view());
  assert.equal(w.db.prepare("SELECT through FROM board_resume").get()?.through, removed, "the duplicate was the saved tail");
  healBoardFacts(w, removed);
  const cursors = factScanCursors(t, w);
  const said: Said[] = [];
  const next = w.view({ log: (step, extra) => void said.push({ step, extra }) });
  const resumed = built(w, next);
  assert.equal(said.find(({ step }) => step === "read_model.board_resumed")?.extra.through, removed - 1,
    `the repair leaves the surviving prefix usable: ${JSON.stringify(said.filter(({ step }) => step.includes("board_not_resumed")))}`);
  assert.deepEqual(cursors, [removed - 1], "the resumed view does not replay the prefix");
  assert.equal(w.db.prepare("SELECT through FROM board_resume").get()?.through, removed - 1, "the save advances to the surviving prefix");
  assert.equal(w.db.prepare("SELECT count(*) AS n FROM board_resume_removed").get()!.n, 0, "the new save clears the record");
  w.db.exec("DROP TABLE board_resume");
  assert.deepEqual(resumed, built(w, w.view()));
});

test("W1-T19899 criterion 1: a heal gives a replacement after the saved position", (t) => {
  const w = world(t, [...history(), OLD_BOARD_FACT]);
  w.db.exec("DELETE FROM fact WHERE seq = (SELECT min(seq) FROM fact WHERE step = 'verdict')");
  const removed = duplicateFact(w, OLD_BOARD_FACT.step);
  built(w, w.view());
  healBoardFacts(w, removed);
  assert.equal(w.db.prepare("SELECT max(seq) AS high FROM fact").get()!.high, removed + 1);
  const cursors = factScanCursors(t, w);
  const resumed = built(w, w.view());
  assert.deepEqual(cursors, [removed - 1], "the restart reads only the repair's new fact");
  w.db.exec("DROP TABLE board_resume");
  assert.deepEqual(resumed, built(w, w.view()));
});

test("W1-T19899 criterion 2: stopping a first load saves its prefix and the next Now view finishes it", (t) => {
  const w = world(t, longLoad());
  const said: Said[] = [];
  const log = (step: string, extra: Record<string, unknown>): void => void said.push({ step, extra });
  const first = w.view({ log, boardIngestChunkRows: 23 });
  const ctx = w.ctx();
  for (let n = 0; n < 8; n++) {
    let stages = 1;
    assert.equal(first.prepare(ctx, () => stages-- > 0), false, "the first thread stays in the build");
  }
  assert.equal(first.stages(ctx)?.["board.persist"], undefined, "an incomplete board does not derive and publish projections");
  first.save(); // The views thread calls this hook on its stop message.
  assert.ok(said.some(({ step }) => step === "read_model.board_saved"), "the stopped thread saves its open fold");
  const through = w.db.prepare("SELECT through FROM board_resume").get()!.through;
  assert.ok(Number(through) > 0 && Number(through) < Number(w.db.prepare("SELECT max(seq) AS high FROM fact").get()!.high));
  said.length = 0;
  const cursors = factScanCursors(t, w);
  const resumed = built(w, w.view({ log, boardIngestChunkRows: 31 }));
  assert.equal(said.find(({ step }) => step === "read_model.board_resumed")?.extra.through, through);
  assert.equal(cursors[0], through);
  assert.ok(cursors.every((cursor) => cursor >= Number(through)), "the next thread never reads the prefix");
  w.db.exec("DROP TABLE board_resume");
  assert.deepEqual(resumed, built(w, w.view()));
});

test("W1-T19899 criterion 3: a removed held fact or unrecorded edit forces a full read", (t) => {
  const w = world(t, [...history(), OLD_BOARD_FACT]);
  const removed = duplicateFact(w, "triage.start");
  const first = resuming(w);
  drain(first.board);
  const saved = deserialize(gunzipSync(w.db.prepare("SELECT state FROM board_resume").get()!.state as Uint8Array)) as {
    kept: Map<Row, { ord: readonly number[] }>;
  };
  assert.ok([...saved.kept.values()].some(({ ord }) => ord[1] === 0 && ord[2] === removed), "the save holds the fact the check will remove");
  healBoardFacts(w, removed);
  const fullAfterChange = (): void => {
    const next = resuming(w);
    const read = next.board.update({ force: true, readerNowMs: w.clock.now() });
    assert.equal(read.caughtUp, true);
    assert.equal(read.newRows, w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n, "the restart read the entire store");
    assert.equal(next.said.find(({ step }) => step === "read_model.board_not_resumed")?.extra.reason, "facts_moved");
    const cold = w.board({ codeVersion: "an independent full derive" });
    drain(cold);
    assert.deepEqual(readable(next.board), readable(cold));
  };
  fullAfterChange();
  w.db.exec("UPDATE fact SET body = body || ' ' WHERE seq = (SELECT min(seq) FROM fact WHERE step = 'run.start')");
  fullAfterChange();
  // Change a body without moving the indexed digest, alongside a recorded deletion.
  const unused = duplicateFact(w, OLD_BOARD_FACT.step);
  const beforeHeal = resuming(w).board;
  drain(beforeHeal);
  beforeHeal.save();
  // Move outside the previous heal's recurrence window.
  w.set(NOW0 + 2 * DAY);
  healBoardFacts(w, unused, { t0: NOW0 - HOUR, t1: NOW0 });
  w.db.exec("UPDATE fact SET body = body || ' ' WHERE seq = (SELECT max(seq) FROM fact WHERE step = 'run.start')");
  fullAfterChange();
});

test("W1-T19899 criterion 3: a check that repairs a fact during a cold fold prevents a stale stop save", (t) => {
  const w = world(t);
  const seq = Number(w.db.prepare("SELECT min(seq) AS seq FROM fact WHERE step = 'run.start'").get()!.seq);
  w.db.prepare("UPDATE fact SET body = body || ' ' WHERE seq = ?").run(seq);
  const first = resuming(w, { ingestChunkRows: 2 });
  assert.equal(first.board.update({ force: true }).caughtUp, false);
  healBoardFacts(w, seq);
  first.board.save();
  assert.deepEqual(first.steps(), ["read_model.board_not_resumed", "read_model.board_save_failed"]);
  const fresh = resuming(w);
  drain(fresh.board);
  assert.equal(fresh.said.find(({ step }) => step === "read_model.board_not_resumed")?.extra.reason, "none");
});

function refusedBoard(t: TestContext, afterChunk?: (w: World) => void) {
  const w = world(t);
  const first = resuming(w, { ingestChunkRows: 2, onIngest: () => afterChunk?.(w) });
  assert.equal(first.board.update({ force: true }).caughtUp, false);
  w.db.exec(`UPDATE fact SET body = json_set(body, '$.run_id', 'repaired-run'), run_id = 'repaired-run'
    WHERE seq = (SELECT min(seq) FROM fact WHERE step = 'run.start')`);
  drain(first.board);
  assert.deepEqual(first.steps(), ["read_model.board_not_resumed", "read_model.board_save_failed"]);
  return { w, ...first };
}

test("W1-T20445 criterion 1: a refused board saves again after its rebuilt fold is caught up", (t) => {
  const { w, board, steps } = refusedBoard(t);
  const firstChunk = board.update({ force: true });
  assert.equal(firstChunk.caughtUp, false);
  assert.equal(firstChunk.newRows, 2);
  drain(board);
  assert.equal(steps().at(-1), "read_model.board_saved");
  assert.equal(w.db.prepare("SELECT through FROM board_resume").get()?.through,
    w.db.prepare("SELECT max(seq) AS seq FROM fact").get()?.seq);
  const restarted = resuming(w);
  drain(restarted.board);
  assert.deepEqual(restarted.steps(), ["read_model.board_resumed"]);
  assert.deepEqual(board.rows(), restarted.board.rows());
});

test("W1-T20445 criterion 2: a fold a fact mutation overlapped is never written", (t) => {
  const { w, board } = refusedBoard(t);
  board.save();
  assert.equal(w.db.prepare("SELECT name FROM sqlite_master WHERE name = 'board_resume'").get(), undefined);
  assert.equal(board.update({ force: true }).caughtUp, false);
  board.save();
  assert.equal(w.db.prepare("SELECT name FROM sqlite_master WHERE name = 'board_resume'").get(), undefined);
});

test("W1-T20445 criterion 3: a fact mutation during the rebuild refuses the rebuilt fold's save", (t) => {
  let mutate = false;
  const { w, board, steps } = refusedBoard(t, (world) => {
    if (!mutate) return;
    mutate = false;
    world.db.exec("UPDATE fact SET body = body || ' ' WHERE seq = (SELECT min(seq) FROM fact)");
  });
  mutate = true;
  assert.equal(board.update({ force: true }).caughtUp, false);
  assert.equal(mutate, false, "the mutation ran in the first rebuild chunk");
  drain(board);
  assert.deepEqual(steps(), ["read_model.board_not_resumed", "read_model.board_save_failed", "read_model.board_save_failed"]);
  assert.equal(w.db.prepare("SELECT name FROM sqlite_master WHERE name = 'board_resume'").get(), undefined);
  drain(board);
  assert.equal(steps().at(-1), "read_model.board_saved");
});

test("W1-T20445 criterion 4: a clean fold saves and resumes as before", (t) => {
  const w = world(t);
  const first = resuming(w);
  drain(first.board);
  assert.equal(first.steps().at(-1), "read_model.board_saved");
  const cursors = factScanCursors(t, w);
  const restarted = resuming(w);
  drain(restarted.board);
  assert.deepEqual(restarted.steps(), ["read_model.board_resumed"]);
  assert.deepEqual(cursors, [w.db.prepare("SELECT through FROM board_resume").get()?.through]);
  assert.deepEqual(restarted.board.rows(), first.board.rows());
});

function deletionDuringRebuild(t: TestContext, over: Partial<BoardProjectionOptions> = {}) {
  const w = world(t, IDS.map((id, n) => ({
    ts: at(NOW0 - HOUR + n), step: "run.start", task_id: id, run_id: `run-${id}`, type: "implement",
  })));
  const cursors = factScanCursors(t, w);
  const { board, steps } = resuming(w, { ingestChunkRows: 2, ...over });
  assert.equal(board.update({ force: true }).caughtUp, false);
  w.db.exec(`UPDATE fact SET body = json_set(body, '$.run_id', 'repaired-run'), run_id = 'repaired-run'
    WHERE seq = (SELECT min(seq) FROM fact)`);
  drain(board);
  assert.equal(steps().at(-1), "read_model.board_save_failed");
  const removed = Number(w.db.prepare("SELECT seq FROM fact WHERE run_id = 'repaired-run'").get()!.seq);
  const firstChunk = board.update({ force: true });
  assert.equal(firstChunk.caughtUp, false);
  assert.equal(firstChunk.newRows, over.ingestChunkMs === 0 ? 1 : 2);
  healBoardFacts(w, removed);
  return { w, board, cursors };
}

test("W1-T20631 criterion 1: a deletion during rebuild is absent from the first derived board", (t) => {
  const { w, board } = deletionDuringRebuild(t);
  let update = board.update({ force: true });
  for (let n = 0; !update.caughtUp && n < 1_000; n++) {
    assert.equal(update.derived, false);
    update = board.update({ force: true });
  }
  assert.equal(update.caughtUp, true);
  assert.equal(update.derived, true);
  assert.equal(board.rows().some((row) => row.run_id === "repaired-run"), false);
  const cold = w.board({ codeVersion: "an independent full derive" });
  drain(cold);
  assert.deepEqual(readable(board), readable(cold));
});

test("W1-T20678 criterion 1: deletion recovery replay yields within the chunk budget", (t) => {
  for (const { over, budget } of [
    { over: { ingestChunkRows: 2 }, budget: 2 },
    { over: { ingestChunkMs: 0 }, budget: 1 },
  ]) {
    const { w, board, cursors } = deletionDuringRebuild(t, over);
    const published = structuredClone(board.rows());
    const survivors = Number(w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n);
    assert.ok(survivors > 2 * budget);
    let replayRows = 0;
    let replayChunks = 0;
    let caughtUp = false;
    for (let n = 0; n < survivors * 3; n++) {
      cursors.length = 0;
      const update = board.update({ force: true });
      assert.equal(cursors.length, 1, "one fact scan per update, including the update that detects deletion");
      assert.ok(update.newRows <= budget);
      if (cursors[0] === 0 || replayChunks > 0) {
        replayRows += update.newRows;
        replayChunks++;
      }
      if (update.caughtUp) {
        assert.equal(update.derived, true);
        caughtUp = true;
        break;
      }
      assert.equal(update.derived, false);
      assert.deepEqual(board.rows(), published);
      if (cursors[0] === 0) {
        assert.equal(replayChunks, 1, "an ordinary append does not restart the replay");
        w.append([{ ts: at(NOW0), step: "run.start", task_id: IDS[0], run_id: "arrived-during-replay" }]);
      }
    }
    assert.equal(caughtUp, true);
    assert.ok(replayChunks > 1);
    assert.equal(replayRows, survivors + 1);
    assert.equal(board.rows().some((row) => row.run_id === "repaired-run"), false);
    const cold = w.board();
    drain(cold);
    assert.deepEqual(readable(board), readable(cold));
  }
});

test("W1-T20445 criterion 5: a refused board still reports the rows it derived", (t) => {
  const { board } = refusedBoard(t);
  const refusedRows = structuredClone(board.rows());
  assert.ok(refusedRows.some((row) => row.run_id === "r1a"));
  for (let i = 0; i < 2; i++) {
    assert.equal(board.update({ force: true }).caughtUp, false);
    assert.deepEqual(board.rows(), refusedRows);
  }
  drain(board);
  assert.ok(board.rows().some((row) => row.run_id === "repaired-run"));
});

test("a Now view rebuilds the recent feed it saves with a refused board", (t) => {
  const w = world(t, history().filter(({ step }) => step === "run.start"));
  const said: Said[] = [];
  const view = w.view({ boardIngestChunkRows: 2, log: (step, extra) => void said.push({ step, extra }) });
  const ctx = w.ctx();
  for (let n = 0; n < 3; n++) {
    let stages = 1;
    assert.equal(view.prepare(ctx, () => stages-- > 0), false);
  }
  w.db.exec(`UPDATE fact SET body = json_set(body, '$.run_id', 'repaired-run'), run_id = 'repaired-run'
    WHERE seq = (SELECT min(seq) FROM fact)`);
  view.save();
  assert.ok(said.some(({ step }) => step === "read_model.board_save_failed"));
  const rebuilt = built(w, view);
  assert.ok(said.some(({ step }) => step === "read_model.board_saved"));
  const restarted = built(w, w.view());
  w.db.exec("DROP TABLE board_resume");
  const cold = built(w, w.view());
  assert.deepEqual(rebuilt.recent, cold.recent);
  assert.deepEqual(restarted.recent, cold.recent);
});

test("W1-T19899 criterion 3: taskless removed facts are classified by the saved board's readers", (t) => {
  const w = world(t);
  const unretained = duplicateFact(w, "automerge.hold_released");
  const first = resuming(w);
  drain(first.board);
  healBoardFacts(w, unretained);
  const next = resuming(w);
  const cold = next.board.update({ force: true, readerNowMs: w.clock.now() });
  assert.equal(cold.caughtUp, true);
  assert.equal(cold.newRows, Number(w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n));
  assert.equal(next.said.find(({ step }) => step === "read_model.board_not_resumed")?.extra.reason, "facts_moved",
    "the released hold dirties the cross task answer even without a task id");

});

test("W1-T19899 criterion 3: a taskless PR disposition still affects a saved board", (t) => {
  const w = world(t);
  const disposition: Row = {
    ts: at(NOW0 - 2_000), host: "h1", step: "sweep.disposed", pr_number: 1234,
    pr_url: url(1234), disposition: "waiting", reason: "checks pending",
  };
  w.append([disposition]);
  const copy = w.db.prepare(`INSERT INTO fact(ts, ts_ms, step, task_id, run_id, body)
    SELECT ts, ts_ms, step, task_id, run_id, body FROM fact WHERE step = 'sweep.disposed' AND task_id IS NULL
    ORDER BY ts_ms DESC, seq DESC LIMIT 1`).run();
  assert.equal(copy.changes, 1, "control: the store has a taskless PR disposition to heal");
  const removed = Number(w.db.prepare("SELECT max(seq) AS high FROM fact").get()!.high);
  const saved = resuming(w);
  drain(saved.board);
  healBoardFacts(w, removed);

  const next = resuming(w);
  const read = next.board.update({ force: true, readerNowMs: w.clock.now() });
  assert.equal(read.caughtUp, true);
  assert.equal(read.newRows, Number(w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n), "the removed disposition forces a full read");
  assert.equal(next.said.find(({ step }) => step === "read_model.board_not_resumed")?.extra.reason, "facts_moved");
});

test("W1-T19899 criterion 3: a removed fact that newer rows replaced still forces a full read when an answer counted it", (t) => {
  for (const [step, taskId] of [["run.start", "W1-T1"], ["sweep.disposed", null]] as const) {
    const w = world(t, taskId !== null ? undefined : [...[5, 4, 3, 2].map((n): Row => ({
      ts: at(NOW0 - 9 * DAY - n * 1_000), host: "h1", step, pr_number: 1234, pr_url: url(1234), disposition: n % 2 ? "waiting" : "merge", reason: `pass ${n}`,
    })), ...history()]);
    const removed = Number(w.db.prepare("SELECT seq FROM fact WHERE step = ? AND task_id IS ? ORDER BY ts_ms, seq LIMIT 1").get(step, taskId)!.seq);
    w.db.prepare("UPDATE fact SET body = body || ' ' WHERE seq = ?").run(removed);
    const first = resuming(w);
    drain(first.board);
    const saved = deserialize(gunzipSync(w.db.prepare("SELECT state FROM board_resume").get()!.state as Uint8Array)) as {
      kept: Map<Row, { ord: readonly number[] }>;
    };
    assert.ok(![...saved.kept.values()].some(({ ord }) => ord[1] === 0 && ord[2] === removed), `control: the save no longer holds the ${step} row`);
    healBoardFacts(w, removed);
    const next = resuming(w);
    const read = next.board.update({ force: true, readerNowMs: w.clock.now() });
    assert.equal(read.newRows, Number(w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n), `${step}: the restart read the entire store`);
    assert.equal(next.said.find(({ step: said }) => said === "read_model.board_not_resumed")?.extra.reason, "facts_moved");
  }
});

test("W1-T19899 criterion 3: a failed resume watch reports unreadable and cold-loads", (t) => {
  const w = world(t);
  const saved = resuming(w);
  drain(saved.board);
  w.db.exec("DROP TABLE board_resume_guard; CREATE VIEW board_resume_guard AS SELECT 1 AS id, 0 AS revision, 0 AS invalid");
  const next = resuming(w);
  const update = next.board.update({ force: true, readerNowMs: w.clock.now() });
  assert.equal(update.caughtUp, true);
  assert.equal(update.newRows, Number(w.db.prepare("SELECT count(*) AS n FROM fact").get()!.n), "the failed watch reads the store in full");
  assert.equal(next.said.find(({ step }) => step === "read_model.board_not_resumed")?.extra.reason, "unreadable");
  assert.match(String(next.said.find(({ step }) => step === "read_model.board_not_resumed")?.extra.error), /board_resume_guard/);
});

test("W1-T18931 criterion 1: a kept row holds its readers' fields only, and the week's rules hold no run placeholder", (t) => {
  const w = world(t);
  // Two runs of one task that no reader's newest row needs: only their placeholders speak for them this week.
  const quiet = (n: number): Row[] => [
    { ts: at(NOW0 - 3 * HOUR + n), host: "h1", step: "run.start", task_id: "W1-T9", run_id: `quiet-${n}`, type: "fix" },
    { ts: at(NOW0 - 2 * HOUR + n), host: "h1", step: "gate.checked", task_id: "W1-T9", run_id: `quiet-${n}` },
  ];
  w.append([...quiet(1), ...quiet(2), ...quiet(3),
    { ts: at(NOW0 - 2_000), host: "h1", step: "worker.activity", task_id: "W1-T9", run_id: "quiet-1", event_kind: "working", provider: "anthropic", requested_model: "sonnet", served_model: "sonnet" },
    { ts: at(NOW0 - 1_000), host: "h1", step: "fix.done", task_id: "W1-T9", run_id: "quiet-3", cost_usd: 0.01, num_turns: 1, execution_evidence: { log: "x".repeat(5_000) }, sdk_init_summary: ["a"] }]);
  const board = w.board();
  const every = w.board({ keepEveryRow: true });
  drain(board);
  drain(every);
  const done = (rows: ReadonlyArray<Row>): Row => rows.find((r) => r.step === "fix.done" && r.run_id === "quiet-3")!;
  assert.ok("execution_evidence" in done(every.rows()), "control: the ledger row holds the payload");
  assert.deepEqual(done(board.rows()), { ts: at(NOW0 - 1_000), step: "fix.done", task_id: "W1-T9", run_id: "quiet-3", cost_usd: 0.01, num_turns: 1 });
  for (const row of board.rows()) {
    const fields = boardRowFields(row.step);
    assert.deepEqual(Object.keys(row).filter((key) => !fields.has(key)), [], `${String(row.step)} keeps only declared fields`);
  }
  const worker = (rows: ReadonlyArray<Row>): Row | undefined => rows.find((r) => r.step === "read_model.run_worker" && r.run_id === "quiet-1");
  assert.ok("provider" in worker(every.rows())!, "control: a worker's stand-in carries fields that no reader of a kept row takes");
  assert.deepEqual(worker(board.rows()), { ts: at(NOW0 - 2_000), step: "read_model.run_worker", task_id: "W1-T9", run_id: "quiet-1" });
  const placeholders = (rows: ReadonlyArray<Row>): number => rows.filter((r) => r.step === "read_model.run_activity" && String(r.run_id).startsWith("quiet-")).length;
  assert.ok(placeholders(every.rows()) >= 2, `control: the store has placeholders of the quiet runs (${placeholders(every.rows())})`);
  assert.equal(placeholders(board.rows()), 0);
});

test("W1-T18931 criterion 2: a reader of a kept row's field that no rule declares is named, for every step the fact store keeps", (t) => {
  // Every step the fact store keeps by name, and the ones a declaration names besides.
  const steps = [...new Set([...DECISION_RELEVANT_LEDGER_STEPS, ...RENDER_RELEVANT_LEDGER_STEPS, ...MODEL_ATTRIBUTION_LEDGER_STEPS,
    ...[...BOARD_ROW_RETENTION, ...BOARD_ROW_PASSING_READS].flatMap((read) => (read.steps === "*" ? [] : [...read.steps]))])].filter(isFactStep);
  assert.ok(steps.length > 30 && ["triage.start", "sweep.disposed"].every((step) => steps.includes(step)), `control: the store's steps were found (${steps.length})`);
  const w = world(t);
  // The queue's reader looks at a review's fields only while a fix waits on it, so that row comes before each step's own.
  w.append(steps.flatMap((step) => ["sweep.fix_deferred_review_in_flight", step]).map((step, n) => ({ ts: at(NOW0 - 60_000 + n), host: "h1", step, task_id: "W1-T1", run_id: "r1b", pr_number: 11 })));
  const reads = new Set<string>();
  for (const value of [undefined, "h1b", 11]) built(w, w.view({ boardOptions: { keepEveryRow: true }, wrapBoardRows: recordingProxy(reads, { value }) }));
  assert.ok(reads.has("escalation.issue_opened\u0000class"), "control: a field is seen although the row lacks it");
  assert.ok([...reads].some((read) => read.startsWith("read_model.run_worker\u0000")), "control: a worker's stand-in is read too");
  const declared = [...BOARD_ROW_RETENTION, ...BOARD_ROW_PASSING_READS];
  assert.deepEqual(uncovered(reads, declared), []);
  const without = declared.map((rule) => ({ ...rule, fields: rule.fields.filter((field) => field !== "class") }));
  assert.deepEqual(uncovered(reads, without), ["escalation.issue_opened.class", "primary_shadow.issue_published.class"], "a field that no rule declares any more is named");
});

test("W1-T18931: every rule names a kept row by the key it gives the whole ledger row", () => {
  let asked = 0;
  for (const row of [...history(), ...appended(NOW0), ...nextDay(NOW0)]) {
    const cut = readerRow(row);
    for (const rule of BOARD_ROW_RETENTION) {
      if (rule.steps !== "*" && !rule.steps.includes(row.step as string)) continue;
      const facts = { standIn: false, repeat: false };
      const key = rule.key(row, facts);
      if (key !== undefined) asked++;
      assert.equal(rule.key(cut, facts), key, `${rule.reader}: ${JSON.stringify(row)}`);
    }
  }
  assert.ok(asked > 100, `control: the rules hold rows of the fixture (${asked})`);
});
