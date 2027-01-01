/**
 * W1-T14352 — AN OPERATOR ANSWER OF "Close as a false alarm" CLOSES ITS REVIEWER INCIDENT. The owner's reply is
 * recorded as a panel.question_answered row on the incident's id. reviewer-health reads that row for its own open
 * incident, closes the incident, its issue and its revert PR, and keeps measuring.
 * INVARIANT an-unanswered-incident-runs-as-today: with no matching answer row nothing else changes.
 * Every effect is an injected fake; git is a recording stub.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import * as health from "#src/lib/reviewer-health.js";
import type { AsyncIssueGateway } from "#src/lib/escalate.js";
import type { MainRepairLane } from "#src/lib/main-health-rung.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const REPO_URL = "https://github.com/acme/remudero/pull";
const ISSUE_URL = "https://github.com/acme/remudero/issues/1";
const fake = (seed: string): string => createHash("sha1").update(seed).digest("hex");
let clock = Date.parse("2026-11-16T00:00:00.000Z");
const tick = (): string => new Date((clock += 1000)).toISOString();
type Row = Record<string, unknown>;
const unit = (pr: number) => ({ pr_url: `${REPO_URL}/${pr}`, head_sha: fake(`head-${pr}`) });
const posted = (sha: string, pr: number): Row =>
  ({ ts: tick(), host: "core", step: "review.posted", state: "success", plan_only: false, reviewer_code_sha: sha, ...unit(pr) });
const refused = (sha: string, pr: number): Row =>
  ({ ts: tick(), host: "core", step: "review.semantic_setup_refused", reason: "head-task-metadata-unavailable", reviewer_code_sha: sha, ...unit(pr) });
const answerRow = (taskId: string, answer: string, ts: string = tick(), origin = "issue#1:comment:42"): Row =>
  ({ ts, host: "core", step: "panel.question_answered", task_id: taskId, answer, origin, author_login: "owner",
    authority: "configured-operator", flows_to: "plan/questions.ndjson", recorded_to_question_store: true, bare_option: false });

const HEALTHY = fake("healthy");
const REGRESSED = fake("regressed");
const LATE = fake("late");
const NEXT = fake("next-regression");
const CLASSIFIER = "src/lib/review-outcome-class.ts";

/** The merge adds the outcome recorded by the refusing reviews. */
const git: health.GitText = async (args) => {
  if (args[0] === "merge-base") return "";
  if (args[0] === "rev-list") return `${REGRESSED}\n`;
  if (args[0] === "diff") return args[1] === "-U0" ? "@@ -0,0 +1 @@\n" : `${CLASSIFIER}\n`;
  if (args[0] === "show" && args[1] === `${REGRESSED}:${CLASSIFIER}`) return 'export const classifyReviewOutcome = () => ({ reason: "head-task-metadata-unavailable" });\n';
  if (args[0] === "log") return "fix(review): the blamed merge (#500)\n";
  throw new Error(`git ${args.join(" ")} is not in this fixture`);
};

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}false-alarm-`));
  t.after(() => execFileSync("rm", ["-rf", dir]));
  const statePath = join(dir, "reviewer-health.json");
  const queue: Row[] = [];
  const logs: Array<{ step: string; extra: Row }> = [];
  const closedIssues: Array<{ url: string; comment: string }> = [];
  const closedPrs: Array<{ url: string; comment: string }> = [];
  const issues: AsyncIssueGateway = {
    create: async () => ISSUE_URL,
    listOpen: async () => [],
    ensureLabel: async () => true,
    comment: async () => undefined,
    closeWithComment: async (url, comment) => { closedIssues.push({ url, comment }); },
  };
  const lane: MainRepairLane = {
    openFixPr: async () => { throw new Error("a reviewer regression opens no fix PR"); },
    openRevertPr: async () => ({ prUrl: `${REPO_URL}/900` }),
    readPr: async () => ({ state: "open" as const }),
    closePr: async (url, comment) => { closedPrs.push({ url, comment }); },
  };
  const escalation = { issues, ledgerPath: join(dir, "ledger.ndjson"), runId: "false-alarm-test" };
  const evaluate = (originMainSha: string | null) => health.evaluateReviewerHealthNow({ originMainSha }, statePath,
    async () => ({ rows: queue.splice(0), cursor: { liveOffset: 0 } }), git, escalation, lane,
    (step, extra = {}) => { logs.push({ step, extra }); }, { iso: () => new Date(clock).toISOString() });
  return { queue, logs, closedIssues, closedPrs, statePath, evaluate, steps: (step: string) => logs.filter((l) => l.step === step),
    state: () => health.loadReviewerHealthState(statePath) };
}

/** A clean baseline, then the onset at REGRESSED: an open incident with an issue and a revert PR. */
async function openIncident(t: TestContext) {
  const h = harness(t);
  let pr = 1;
  for (let i = 0; i < 20; i++) for (let j = 0; j < 10; j++) h.queue.push(posted(fake(`baseline-${i}`), pr++));
  for (let j = 0; j < 10; j++) h.queue.push(posted(HEALTHY, pr++));
  await h.evaluate(HEALTHY);
  h.queue.push(refused(REGRESSED, 301), refused(REGRESSED, 302), refused(REGRESSED, 303), refused(REGRESSED, 304));
  const opened = await h.evaluate(REGRESSED);
  assert.equal(opened.route, "healed", "the incident opened and blames a merge");
  const incident = h.state().incident!;
  assert.equal(incident.issueUrl, ISSUE_URL);
  assert.equal(incident.revertPrUrl, `${REPO_URL}/900`);
  return { h, incident };
}

test("W1-T14352 criterion 1: a false-alarm answer recorded for the open incident closes it, its issue and its revert PR", async (t) => {
  const { h, incident } = await openIncident(t);
  h.queue.push(answerRow(incident.id, "CLOSE AS A FALSE ALARM", tick(), "issue#18909:comment:6951442708"));
  const decision = await h.evaluate(REGRESSED);
  const state = h.state();
  assert.equal(state.incident, null, "the incident closed");
  assert.equal(decision.route, "normal", "the next review takes the normal route");
  const record = state.closed.find((c) => c.id === incident.id)!;
  assert.equal(record.closedReason, "operator-dismissed");
  assert.deepEqual(h.closedIssues.map((c) => c.url), [ISSUE_URL], "the incident's issue closed");
  assert.match(h.closedIssues[0]!.comment, /issue#18909:comment:6951442708/, "the comment names the answer's origin");
  assert.deepEqual(h.closedPrs.map((c) => c.url), [`${REPO_URL}/900`], "the open revert PR closed");
  assert.doesNotMatch(h.closedPrs[0]!.comment, /fix made this revert unnecessary/, "no fix made it unnecessary");
  const closed = h.steps("reviewer.regression_closed");
  assert.equal(closed.length, 1);
  assert.equal(closed[0]!.extra.closed_reason, "operator-dismissed");
  assert.equal(closed[0]!.extra.incident_id, incident.id);
  // The label, led with, may be followed by the operator's own words.
  const second = await openIncident(t);
  second.h.queue.push(answerRow(second.incident.id, "  close as a false alarm, the refusals were a GitHub outage"));
  await second.h.evaluate(REGRESSED);
  assert.equal(second.h.state().closed.find((c) => c.id === second.incident.id)?.closedReason, "operator-dismissed");
});

test("W1-T14352 criterion 2: an answer for another incident, an older row, or the label after other words closes nothing", async (t) => {
  const { h, incident } = await openIncident(t);
  const opened = Date.parse(incident.openedAt);
  h.queue.push(
    answerRow("reviewer-regression-000000000000", "Close as a false alarm"),
    answerRow(incident.id, "Close as a false alarm", new Date(opened - 5000).toISOString()),
    answerRow(incident.id, "I would not Close as a false alarm"),
    answerRow(incident.id, "no — declining \"Close as a false alarm\""),
    answerRow(incident.id, "Close as a false alarmist"),
  );
  const decision = await h.evaluate(REGRESSED);
  assert.equal(h.state().incident?.id, incident.id, "the incident stays open");
  assert.equal(decision.route, "healed");
  assert.equal(h.closedIssues.length, 0);
  assert.equal(h.closedPrs.length, 0);
  assert.equal(h.steps("reviewer.regression_closed").length, 0);
  // The newest row per incident id is the answer: a later different reply supersedes an earlier false alarm.
  h.queue.push(answerRow(incident.id, "Close as a false alarm"), answerRow(incident.id, "Heal with a fix PR"));
  await h.evaluate(REGRESSED);
  assert.equal(h.state().incident?.id, incident.id, "the newest answer wins");
  assert.equal(h.state().answers?.[incident.id]?.answer, "Heal with a fix PR");
});

test("W1-T14352 criterion 3: a dismissed incident does not reopen on the same rows, and reopens on a later regressed sha", async (t) => {
  const { h, incident } = await openIncident(t);
  // LATE is first seen healthy, before the operator answers: its seq is at or below the dismissal's.
  h.queue.push(posted(LATE, 501), answerRow(incident.id, "Close as a false alarm"));
  await h.evaluate(REGRESSED);
  const dismissed = h.state().closed.find((c) => c.id === incident.id)!;
  assert.equal(dismissed.closedReason, "operator-dismissed");
  assert.equal(dismissed.dismissedAtSeq, h.state().seq, "the closed record keeps the dismissal's seq");
  // The answer rows read again change nothing.
  h.queue.push(answerRow(incident.id, "Close as a false alarm"));
  await h.evaluate(REGRESSED);
  assert.equal(h.state().incident, null, "the same answer does not reopen it");
  // The signature now fails on a sha already recorded at the dismissal: no recurrence.
  h.queue.push(refused(LATE, 502), refused(LATE, 503), refused(LATE, 504), refused(LATE, 505));
  await h.evaluate(LATE);
  assert.equal(h.state().incident, null, "a sha recorded before the dismissal does not reopen it");
  assert.equal(h.steps("reviewer.regression_opened").length, 1, "only the original opening");
  // A sha recorded after it that reads regressed reopens it as a recurrence does.
  h.queue.push(refused(NEXT, 601), refused(NEXT, 602), refused(NEXT, 603), refused(NEXT, 604));
  await h.evaluate(NEXT);
  const reopened = h.state().incident;
  assert.ok(reopened, "the later regressed sha opened an incident");
  assert.notEqual(reopened.id, incident.id);
  assert.equal(reopened.reopenedFrom, incident.id, "it names the dismissed incident");
  assert.equal((reopened as unknown as Record<string, unknown>).closedReason, undefined);
  assert.equal((reopened as unknown as Record<string, unknown>).dismissedAtSeq, undefined, "the dismissal's seq is not inherited");
  assert.equal(h.state().closed.some((c) => c.id === incident.id), false, "the dismissed record is consumed by the reopening");
});

test("W1-T20619 criterion 2: an unmatched answer evaluation leaves reviewer sequence unchanged; W1-T14352 criterion 4: with no matching answer the incident runs as today (an-unanswered-incident-runs-as-today)", async (t) => {
  const { h, incident } = await openIncident(t);
  const opened = h.state().incident!;
  const seqBeforeAnswerEvaluation = h.state().seq;
  h.queue.push(answerRow("reviewer-regression-000000000000", "Close as a false alarm"), answerRow("W1-T1", "Close as a false alarm"));
  const decision = await h.evaluate(REGRESSED);
  assert.equal(h.state().seq, seqBeforeAnswerEvaluation, "unmatched answers leave the reviewer sequence unchanged");
  assert.equal(decision.route, "healed", "the healed route stands");
  assert.equal(h.state().incident?.id, incident.id);
  assert.deepEqual(h.state().incident, opened, "the incident is unchanged");
  assert.equal(h.closedIssues.length + h.closedPrs.length, 0);
  assert.deepEqual(Object.keys(h.state().answers ?? {}), ["reviewer-regression-000000000000"], "an answer on a non-incident id is not kept");
  // The other close reasons are untouched: the reviewer returning to baseline still closes it as before.
  for (let j = 0; j < 40; j++) h.queue.push(posted(fake("recovered"), 700 + j));
  await h.evaluate(fake("recovered"));
  assert.equal(h.state().incident, null, "returning to baseline closes it");
  assert.equal(h.state().closed.find((c) => c.id === incident.id)?.closedReason, undefined, "its reason is the legacy return to baseline");
  assert.equal(h.steps("reviewer.regression_closed").at(-1)!.extra.closed_reason, "returned-to-baseline");
  assert.equal(health.REVIEWER_HEALTH_READ_STEPS.includes("panel.question_answered"), true, "the answer step is read");
});
