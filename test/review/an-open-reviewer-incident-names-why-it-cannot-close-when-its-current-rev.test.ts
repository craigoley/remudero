/**
 * W1-T16400 — AN OPEN REVIEWER INCIDENT NAMES WHY IT CANNOT CLOSE. A current reviewer that serves no counted outcome
 * gives the close tests nothing to judge, so the incident stayed open with no record of why. It now records
 * `no-counted-outcomes` and logs it when the value changes. Every effect is a recording fake.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as health from "#src/lib/reviewer-health.js";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import type { MainRepairLane } from "#src/lib/main-health-rung.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

type Row = Record<string, unknown>;
const fake = (seed: string): string => createHash("sha1").update(seed).digest("hex");
const PULL = "https://github.com/acme/remudero/pull";
const BLOCKED = "reviewer.regression_close_blocked";
let clock = Date.parse("2026-12-20T00:00:00.000Z");
const tick = (): string => new Date((clock += 1000)).toISOString();
const iso = { iso: () => new Date(clock).toISOString() };

const unit = (pr: number) => ({ pr_url: `${PULL}/${pr}`, head_sha: fake(`head-${pr}`) });
const posted = (sha: string, pr: number, extra: Row = {}): Row =>
  ({ ts: tick(), host: "core", step: "review.posted", state: "success", plan_only: false, reviewer_code_sha: sha, ...unit(pr), ...extra });
/** A withheld verdict that would have failed anyway: recorded under its sha, counted in neither k nor n. */
const uncounted = (sha: string, pr: number): Row => ({ ts: tick(), host: "core", step: "review.semantic_incomplete",
  reason: "required-semantic-incomplete-verdicts", reviewer_outcome: "failure", reviewer_code_sha: sha, ...unit(pr) });

/** An open incident over one regressed sha (6 refusals of 6) after a clean pooled history, in the state file's shape. */
function openState(): health.ReviewerHealthState {
  const state = health.emptyReviewerHealthState();
  state.pooled = { k: 0, n: 5000, shas: 1000 };
  state.seq = 1001;
  state.seededAt = "2026-12-19T00:00:00.000Z";
  state.cursor = { liveOffset: 0 };
  const sha = fake("regressed");
  const units: health.ReviewerShaRecord["units"] = {};
  for (let i = 0; i < 6; i++) units[`${PULL}/${100 + i}#${fake(`refused-${i}`)}`] = "setup-refused";
  state.shas[sha] = { sha, seq: 1001, firstSeen: tick(), healed: false, units, reasons: { "head-task-metadata-unavailable": 6 }, regressedAt: tick() };
  state.incident = {
    id: `reviewer-regression-${sha.slice(0, 12)}`, openedAt: tick(), regressedSha: sha, regressedSeq: 1001, bootHeadSha: null,
    lastHealthySha: fake("last-healthy"), offending: { sha: fake("offender"), subject: "fix(review): stricter (#1)", pr: 1, reason: "touches review" },
    signature: ["head-task-metadata-unavailable"],
    evidence: { sha, state: "regressed", reason: null, k: 6, n: 6, baseline: { k: 0, n: 5000 },
      interval: { lower: 0.3, upper: 1 }, baselineInterval: { lower: 0, upper: 0.004 }, z: 4.5 },
  };
  return state;
}

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}W1-T16400-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const statePath = health.reviewerHealthStatePath(dir);
  health.saveReviewerHealthState(statePath, openState());
  const issues: AsyncIssueGateway = {
    create: async () => { throw new Error("an already-open incident files nothing"); },
    listOpen: async () => [],
    ensureLabel: async () => true,
    comment: async () => undefined,
    closeWithComment: async () => undefined,
  };
  const lane: MainRepairLane = {
    openFixPr: async () => { throw new Error("a reviewer regression opens no fix PR"); },
    openRevertPr: async () => ({ refused: "the revert does not apply" }),
    closePr: async () => undefined,
  };
  const logs: Array<{ step: string; extra: Row }> = [];
  const queue: Row[] = [];
  const git: health.GitText = async (args) => { throw new Error(`no git in this fixture: ${args[0]}`); };
  const evaluate = async (originMainSha: string | null) => {
    const decision = await health.evaluateReviewerHealthNow({ originMainSha, readEvidenceJson: async () => [] }, statePath,
      async () => ({ rows: queue.splice(0), cursor: { liveOffset: 0 } }), git,
      { issues, ledgerPath: join(dir, "ledger.ndjson"), runId: "reviewer-health-16400" }, lane,
      (step, extra = {}) => { logs.push({ step, extra }); }, iso);
    await health.settleReviewerModelJudgment(statePath);
    return decision;
  };
  return { queue, evaluate, load: () => health.loadReviewerHealthState(statePath),
    steps: (step: string) => logs.filter((l) => l.step === step).map((l) => l.extra) };
}

test("W1-T16400: an open incident whose current reviewer sha carries zero counted outcomes names no-counted-outcomes as its close blocker", async (t) => {
  const h = harness(t);
  const unseen = fake("unseen");
  await h.evaluate(unseen);
  assert.equal(h.load().incident?.closeBlockedReason, "no-counted-outcomes");
  assert.deepEqual(h.steps(BLOCKED), [{ incident_id: h.load().incident!.id, reason: "no-counted-outcomes", current_reviewer_code_sha: unseen }]);

  // Tracked but with nothing counted, and tracked only through healed reviews, are the same blocker.
  const thin = fake("uncounted");
  const healed = fake("healed-only");
  h.queue.push(uncounted(thin, 200), posted(healed, 201, { incident_id: h.load().incident!.id }));
  await h.evaluate(thin);
  const state = h.load();
  assert.deepEqual(health.shaCounts(state.shas[thin]!), { k: 0, n: 0 });
  assert.equal(state.shas[healed]!.healed, true);
  for (const sha of [thin, healed, fake("never-seen")]) {
    assert.equal(health.closeBlockedReason(state, state.incident!, sha), "no-counted-outcomes");
  }
});

test("W1-T16400: the close blocker clears once the current reviewer sha carries counted outcomes", async (t) => {
  const h = harness(t);
  const current = fake("today");
  await h.evaluate(current);
  assert.equal(h.load().incident?.closeBlockedReason, "no-counted-outcomes");

  h.queue.push(posted(current, 300));
  await h.evaluate(current);
  const state = h.load();
  assert.ok(state.incident, "one clean review does not close the incident");
  assert.equal(state.incident.closeBlockedReason, undefined);
  assert.equal(health.closeBlockedReason(state, state.incident, current), null);
  assert.deepEqual(h.steps(BLOCKED).at(-1), { incident_id: state.incident.id, reason: null, current_reviewer_code_sha: current });
});

test("W1-T16400: reviewer.regression_close_blocked is logged once per distinct blocker value", async (t) => {
  const h = harness(t);
  const current = fake("today");
  await h.evaluate(current);
  await h.evaluate(current);
  // An unreadable origin/main names no current reviewer: the recorded value stands, and nothing is logged.
  await h.evaluate(null);
  await h.evaluate(fake("next-main"));
  assert.equal(h.steps(BLOCKED).length, 1, "an unchanged blocker never re-logs, however main moves");
  assert.equal(h.load().incident?.closeBlockedReason, "no-counted-outcomes");

  h.queue.push(posted(current, 400));
  await h.evaluate(current);
  await h.evaluate(current);
  assert.equal(h.steps(BLOCKED).length, 2, "clearing the blocker is a change of value, logged once");

  const later = fake("later-main");
  await h.evaluate(later);
  await h.evaluate(later);
  assert.deepEqual(h.steps(BLOCKED).map((row) => [row.reason, row.current_reviewer_code_sha]),
    [["no-counted-outcomes", current], [null, current], ["no-counted-outcomes", later]]);

  // A blocked incident that closes in the same evaluation that unblocks it still logs the change, once.
  for (let i = 0; i < 200; i++) h.queue.push(posted(later, 700 + i));
  await h.evaluate(later);
  await h.evaluate(later);
  assert.equal(h.load().incident, null);
  assert.deepEqual(h.steps(BLOCKED).slice(3).map((row) => [row.reason, row.current_reviewer_code_sha]), [[null, later]]);
});

test("W1-T16400: a zero-outcome current reviewer leaves the incident open and a healthy one still closes it", async (t) => {
  const h = harness(t);
  const id = h.load().incident!.id;
  const zero = fake("zero");
  h.queue.push(uncounted(zero, 500));
  assert.equal((await h.evaluate(zero)).route, "healed");
  assert.equal(h.load().incident?.id, id);
  assert.equal(h.load().incident?.closeBlockedReason, "no-counted-outcomes");
  assert.deepEqual(h.steps("reviewer.regression_closed"), []);

  const healthy = fake("healthy");
  for (let i = 0; i < 200; i++) h.queue.push(posted(healthy, 600 + i));
  assert.equal((await h.evaluate(healthy)).route, "normal");
  const state = h.load();
  assert.equal(state.incident, null);
  assert.equal(state.closed.at(-1)?.id, id);
  assert.equal(state.closed.at(-1)?.closeBlockedReason, undefined, "a closed incident is blocked on nothing");
  assert.deepEqual(h.steps("reviewer.regression_closed").map((row) => row.closed_reason), ["returned-to-baseline"]);
  assert.deepEqual(h.steps(BLOCKED).map((row) => [row.reason, row.current_reviewer_code_sha]),
    [["no-counted-outcomes", zero], [null, healthy]]);
});
