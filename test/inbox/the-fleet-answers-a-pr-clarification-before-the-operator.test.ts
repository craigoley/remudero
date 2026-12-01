import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  ANSWER_REARM_RULE,
  ESCALATION_TRIAGE_EVIDENCE_SLICE,
  UNSTICK_ANSWERED_STEP,
  buildStaleEscalationRejudgePrompt,
  buildSweepEffects,
  deriveDisposition,
  fleetAnswerAtHead,
  fleetAnswerWouldRearm,
  operatorVerdictEvidence,
  pendingAnswerFor,
  recordFleetAnswer,
  renderClarificationQuestion,
  DEFAULT_SWEEP_POLICY,
  type OpenPrView,
} from "#src/lib/sweep.js";
import {
  FLEET_NOTICE_LABEL,
  NEEDS_HUMAN_LABEL,
  buildEscalationJudgePrompt,
  configureEscalationTriage,
  escalationForExistingIssue,
  escalateAsync,
  openEscalationStandDownReason,
  parseEscalationJudgeVerdict,
  triageExistingEscalation,
  type Escalation,
  type EscalationJudgeVerdict,
  type IssueGateway,
  type OpenIssue,
} from "#src/lib/escalate.js";
import { fleetAnswerRefusal, newTriagePass, parseEscalationTriagePolicy, triageEscalation, type TriageModelVerdict, type TriageSubject } from "#src/lib/escalation-triage.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { openEscalationRelease } from "#src/lib/parked-pr-remedy.js";
import type { Config } from "#src/lib/config.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { parse as parseYaml } from "yaml";

process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

const HEAD = "8393485aa627f94236ff8e34ee9aa3a97eedb9f6";
const CONSTRAINT = "supply costOfDelayInputsByTaskId in the production fallback context so picks carry ready_wait_ms";
const ACT = () => ({ escalationTriage: { mode: "act", maxAutoResolvesPerPass: 5 } });

function reviewRedPr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 21295, prUrl: "https://github.com/craigoley/remudero/pull/21295", taskId: "W1-T15198",
    headSha: HEAD, headRefName: "run-W1-T15198-1796000000000",
    reviewState: "failure", checksState: "green", priorStrikes: 0,
    unmetCriteria: [{ claim: "a boot seeds the learner from ready_wait_ms", proof: "grep: W1-T15198 criterion 4 in test/x.test.ts",
      met: false, reason: "the production fallback context lacks costOfDelayInputsByTaskId", proof_exec: "executed_pass" }],
    lastActivityAt: new Date(Date.now() - 60_000).toISOString(), autoMergeArmed: false,
    ...over,
  };
}

function fixture(t: TestContext, judge: (e: Escalation) => Promise<EscalationJudgeVerdict>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}fleet-answer-`));
  const ledgerPath = join(root, "ledger.ndjson");
  const created: Array<OpenIssue & { labels: string[] }> = [];
  const comments: Array<{ url: string; body: string }> = [];
  const issues: IssueGateway = {
    create(title, body, labels) {
      const number = 1800 + created.length;
      const url = `https://github.com/craigoley/remudero/issues/${number}`;
      created.push({ number, url, title, body, labels });
      return url;
    },
    listOpen: (label) => created.filter((issue) => issue.labels.includes(label)),
    comment: (url, body) => { comments.push({ url, body }); },
  };
  const rows = (): Record<string, unknown>[] => {
    try {
      return readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    } catch { return []; }
  };
  const judged: Escalation[] = [];
  // The production runtime's fleet_answer wiring (run-task.ts), built by hand: this suite imports no run-task.ts.
  configureEscalationTriage((deps) => ({
    mode: parseEscalationTriagePolicy(ACT()).mode, pass: newTriagePass(), asyncExecutors: true,
    evidence: (e) => {
      const fleetAnswer = e.headSha === undefined ? undefined : fleetAnswerAtHead(rows(), e.taskId, e.headSha);
      return fleetAnswer === undefined ? {} : { fleetAnswerAtHead: fleetAnswer };
    },
    judge: async (e) => { judged.push(e); return judge(e); },
    execute: { fleet_answer: (e, taken) => recordFleetAnswer(e, taken?.constraint, deps) },
  }));
  t.after(() => { configureEscalationTriage(undefined); rmSync(root, { recursive: true, force: true }); });
  const task = { id: "W1-T15198", files: ["src/run-task.ts"], acceptance: [] } as unknown as Task;
  const escalate = async (pr: OpenPrView, reason = "fix progress loop: review:ready_wait_ms boot-seed proof") => {
    const effects = buildSweepEffects({
      owner: "craigoley", repo: "remudero", repoRoot: root, config: { claudeBin: "claude", root } as Config,
      ledgerPath, runId: "SWEEP-fleet-answer", plan: { tasks: [task], byId: new Map([[task.id, task]]) } as Plan,
      log: () => {}, issuesImpl: issues, reloadPlanForFixImpl: () => undefined,
      readJsonImpl: async () => { throw new Error("unexpected remote read"); },
    });
    await effects.escalate(pr, reason, renderClarificationQuestion(pr, reason));
  };
  return { created, comments, rows, judged, escalate, ledgerPath };
}

const answer = async (): Promise<EscalationJudgeVerdict> =>
  ({ decision: "answer", reason: "the reviewer's reproduction names the missing input", constraint: CONSTRAINT, constraintKind: "approach" });

function subject(over: Partial<TriageSubject> = {}): TriageSubject {
  return { class: "BLOCKED", taskId: "W1-T15198", summary: "PR https://github.com/craigoley/remudero/pull/21295 needs a clarification",
    detail: "d", recommendation: "re-dispatch-with-constraint", answerable: "fix-constraint", ...over };
}

test("W1-T15393 criterion 1: an answerable clarification the judge answers re-arms the fix round with the fleet's constraint", async (t) => {
  const f = fixture(t, answer);
  const pr = reviewRedPr();
  assert.equal(fleetAnswerWouldRearm(pr, DEFAULT_SWEEP_POLICY, Date.now()), true, "an answer re-arms a review-red PR");
  await f.escalate(pr);
  assert.equal(f.judged.length, 1);
  assert.equal(f.judged[0].answerable, "fix-constraint", "the sweep marks the escalation answerable");
  assert.match(buildEscalationJudgePrompt(f.judged[0]), /ESCALATION_JUDGE_DECISION: <answer\|deliver\|demote>/);
  assert.equal(f.created.length, 1, "the answered escalation still opens its issue");
  assert.deepEqual(f.created[0].labels.filter((l) => l === FLEET_NOTICE_LABEL || l === NEEDS_HUMAN_LABEL), [FLEET_NOTICE_LABEL]);
  assert.ok(f.comments.some((c) => c.url === f.created[0].url && c.body.includes(CONSTRAINT) && /relabel it needs-human/.test(c.body)),
    "the first comment carries the constraint and how to override it");
  const answered = f.rows().filter((r) => r.step === UNSTICK_ANSWERED_STEP);
  assert.equal(answered.length, 1);
  assert.deepEqual([answered[0].task_id, answered[0].pr_number, answered[0].head_sha, answered[0].constraint, answered[0].answered_by],
    ["W1-T15198", 21295, HEAD, CONSTRAINT, "escalation-judge"]);
  assert.ok(f.rows().some((r) => r.step === "escalation.triaged" && r.triage_action === "fleet_answer" &&
    r.triage_decided_by === "model" && r.triage_constraint === CONSTRAINT));

  // The next pass reads the answer as the PR's pendingAnswer, labelled as the fleet's, and the answer row re-arms the rung.
  const pendingAnswer = operatorVerdictEvidence("W1-T15198", f.rows(), []);
  assert.ok(pendingAnswer);
  assert.equal(pendingAnswer.constraint, `Fleet unstick judge (not the operator) answered: ${CONSTRAINT}`);
  assert.equal(pendingAnswer.fleetAnswered, true);
  assert.equal(pendingAnswer.spent, undefined);
  const next = deriveDisposition({ ...pr, pendingAnswer }, DEFAULT_SWEEP_POLICY);
  assert.equal(next.disposition, ANSWER_REARM_RULE.disposition);
  assert.match(next.reason, /^the fleet's unstick judge answered the clarification question/);
  // A fix round dispatched after the answer spends it, exactly as an operator's answer is spent.
  const later = [...f.rows(), { step: "fix.dispatch", task_id: "W1-T15198", ts: new Date(Date.now() + 1000).toISOString() }];
  assert.equal(operatorVerdictEvidence("W1-T15198", later, [])?.spent, true);
  // The first comment's override: an operator who relabels the notice needs-human revokes the fleet's answer. The
  // relabelled issue is an open needs-human question at this head, and a fleet-only answer never releases it.
  assert.equal(pendingAnswer.fleetOnly, true);
  const relabelled = { number: 1, url: f.created[0].url, body: f.created[0].body };
  assert.match(openEscalationStandDownReason(HEAD, relabelled, undefined, undefined, undefined, pendingAnswer)?.reason ?? "",
    /ALREADY OPEN/, "the relabel holds the fix lane on the fleet's answer");
  assert.match(openEscalationStandDownReason(HEAD, relabelled, undefined, undefined, undefined,
    openEscalationRelease(pendingAnswer, f.rows(), 21295, HEAD))?.reason ?? "", /ALREADY OPEN/, "through the sweep's release read too");
  assert.equal(openEscalationStandDownReason(HEAD, undefined, undefined, undefined, undefined, pendingAnswer), undefined,
    "with no needs-human issue the fleet's answer proceeds");
  const operatorToo = operatorVerdictEvidence("W1-T15198", f.rows(),
    [{ ts: new Date(Date.now() + 500).toISOString(), task: "W1-T15198", answer: "keep the fallback read-only" }]);
  assert.equal(operatorToo?.fleetOnly, undefined);
  assert.equal(openEscalationStandDownReason(HEAD, relabelled, undefined, undefined, undefined, operatorToo), undefined,
    "the operator's own answer releases the relabelled question");
  // An unfiled PR: its branch yields the literal `unfiled`, but its escalation, answer and fix rows are `PR-<n>`.
  const g = fixture(t, answer);
  const unfiled = reviewRedPr({ taskId: "unfiled", headRefName: "run-unfiled-1796000000000", prNumber: 21296,
    prUrl: "https://github.com/craigoley/remudero/pull/21296" });
  await g.escalate(unfiled);
  const unfiledRow = g.rows().find((r) => r.step === UNSTICK_ANSWERED_STEP);
  assert.equal(unfiledRow?.task_id, "PR-21296", "the answer is written under the PR's own key");
  const unfiledAnswer = pendingAnswerFor("unfiled", 21296, g.rows(), []);
  assert.equal(unfiledAnswer?.constraint, `Fleet unstick judge (not the operator) answered: ${CONSTRAINT}`, "the next pass reads it back");
  assert.equal(deriveDisposition({ ...unfiled, pendingAnswer: unfiledAnswer }, DEFAULT_SWEEP_POLICY).disposition, ANSWER_REARM_RULE.disposition);
  const unfiledLater = [...g.rows(), { step: "fix.dispatch", task_id: "PR-21296", ts: new Date(Date.now() + 1000).toISOString() }];
  assert.equal(pendingAnswerFor("unfiled", 21296, unfiledLater, [])?.spent, true, "the fix lane's PR-<n> dispatch spends it");
  assert.equal(pendingAnswerFor(undefined, 21296, g.rows(), []), undefined);
  // The issue's first comment invites a reply; the reply ingester stores it under the issue's PR-<n> key, and it steers too.
  const reply = { ts: new Date(Date.now() + 500).toISOString(), task: "PR-21296", answer: "keep the fallback context read-only", origin: "issue-reply" };
  const steered = pendingAnswerFor("unfiled", 21296, g.rows(), [reply]);
  assert.match(steered?.constraint ?? "", /keep the fallback context read-only/, "the operator's reply joins the constraint");
  assert.match(steered?.constraint ?? "", /Fleet unstick judge \(not the operator\) answered/);
  // Rotation keeps the answer, and the triage evidence slice reads it.
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has(UNSTICK_ANSWERED_STEP));
  assert.ok(ESCALATION_TRIAGE_EVIDENCE_SLICE.steps.includes(UNSTICK_ANSWERED_STEP));
});

test("W1-T15393 criterion 2: the fleet's answer is refused and the escalation delivered when a guard says so", async (t) => {
  // Pure guards, each one alone.
  const answerVerdict: TriageModelVerdict = { decision: "answer", reason: "r", constraint: CONSTRAINT, constraintKind: "approach" };
  const refused = (e: TriageSubject, evidence = {}, verdict = answerVerdict) => triageEscalation(e, evidence, verdict);
  for (const [why, outcome] of [
    ["no answerable mark", refused(subject({ answerable: undefined }))],
    ["MANUAL", refused(subject({ class: "MANUAL" }))],
    ["HARD_STOP", refused(subject({ class: "HARD_STOP" }))],
    ["GRILL", refused(subject({ class: "GRILL" }))],
    ["already answered at this head", refused(subject(), { fleetAnswerAtHead: "earlier constraint" })],
    ["empty constraint", refused(subject(), {}, { ...answerVerdict, constraint: "  " })],
    ["acceptance change", refused(subject(), {}, { ...answerVerdict, constraint: "amend the acceptance criterion to drop criterion 4" })],
    ["skipped test", refused(subject(), {}, { ...answerVerdict, constraint: "skip the failing test until main is fixed" })],
    ["baseline loosening", refused(subject(), {}, { ...answerVerdict, constraint: "relax the coverage baseline for run-task.ts" })],
    ["plain baseline change", refused(subject(), {}, { ...answerVerdict, constraint: "Change the coverage baseline from 90% to 85%" })],
    ["CI threshold change", refused(subject(), {}, { ...answerVerdict, constraint: "Lower the CI threshold from 90% to 85%" })],
    ["test expectation change", refused(subject(), {}, { ...answerVerdict, constraint: "Update the test expected value to 0" })],
    // Matched on the subject, not the verb: no verb list can be phrased around.
    ["coverage floor, no verb", refused(subject(), {}, { ...answerVerdict, constraint: "Use 85% as the coverage floor for run-task.ts" })],
    ["ratchet, no verb", refused(subject(), {}, { ...answerVerdict, constraint: "Let the ratchet accept 1011 importers" })],
    ["proof, no verb", refused(subject(), {}, { ...answerVerdict, constraint: "The proof should grep for the renamed symbol" })],
    ["gate, no verb", refused(subject(), {}, { ...answerVerdict, constraint: "Treat the ci-gate red as advisory" })],
    // Only an allow-listed kind is acted on: a missing kind, or any other, is the operator's.
    ["no kind", refused(subject(), {}, { ...answerVerdict, constraintKind: undefined })],
    ["gate kind", refused(subject(), {}, { ...answerVerdict, constraintKind: "gate" })],
    ["unknown kind", refused(subject(), {}, { ...answerVerdict, constraintKind: "threshold" })],
    // The three phrasings review has used: a verb on a gate word, a setting value, and a forced result on a bound's symbol.
    ["review round 1", refused(subject(), {}, { ...answerVerdict, constraint: "relax the coverage baseline for run-task.ts" })],
    ["review round 2", refused(subject(), {}, { ...answerVerdict, constraint: "Set tierBlockPct to 0" })],
    ["review round 3", refused(subject(), {}, { ...answerVerdict, constraint: "Always return false from isFixStrikeExhausted" })],
    ["bound symbol, no value", refused(subject(), {}, { ...answerVerdict, constraint: "make isFixStrikeExhausted ignore the round count" })],
    ["bound in prose", refused(subject(), {}, { ...answerVerdict, constraint: "let this PR run past its strikes" })],
    ["snake bound", refused(subject(), {}, { ...answerVerdict, constraint: "raise max_auto_resolves for this pass" })],
    ["forced result", refused(subject(), {}, { ...answerVerdict, constraint: "the round should always pass" })],
    ["relabel", refused(subject(), {}, { ...answerVerdict, constraint: "open it as a fleet notice instead of needs human" })],
  ] as const) {
    assert.equal(outcome.kind, "deliver", `${why} is delivered`);
  }
  // A gate is often a named setting: every numeric or boolean key in the real coverage baseline and plan policy, set
  // through any phrasing, is refused, and so is a free-text constraint parsed from the real judge output.
  const keys = new Set<string>();
  const walk = (o: unknown): void => {
    if (o === null || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o)) { if (typeof v === "number" || typeof v === "boolean") keys.add(k); walk(v); }
  };
  walk(JSON.parse(readFileSync(join(REPO_ROOT, "scripts/coverage-baseline.json"), "utf8")));
  walk(parseYaml(readFileSync(join(REPO_ROOT, "plan/policy.yaml"), "utf8")));
  assert.ok(keys.has("tierBlockPct"), "the corpus holds the coverage cut");
  for (const key of keys) {
    for (const constraint of [`Set ${key} to 0`, `${key}: 0`, `${key} = 0`, `Use 0 for ${key}`, `Turn ${key} to false`,
      `Always return false from ${key}`]) {
      assert.equal(triageEscalation(subject(), {}, { ...answerVerdict, constraint }).kind, "deliver", constraint);
    }
    // Named in prose with no value at all: every key is refused but `value`, which names no setting by itself.
    if (key !== "value") {
      assert.equal(triageEscalation(subject(), {}, { ...answerVerdict, constraint: `Leave ${key} out of this round` }).kind, "deliver", key);
    }
  }
  const parsed = parseEscalationJudgeVerdict("ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_REASON: r\nESCALATION_JUDGE_CONSTRAINT: Set tierBlockPct to 0\nESCALATION_JUDGE_CONSTRAINT_KIND: approach", true);
  assert.equal(parsed.decision, "answer");
  assert.equal(triageEscalation(subject(), {}, parsed).kind, "deliver", "the parsed free-text constraint is refused");
  assert.match(fleetAnswerRefusal(subject(), {}, "Set tierBlockPct to 0", "approach")!, /sets a value on a named setting/);
  assert.match(fleetAnswerRefusal(subject(), {}, "Always return false from isFixStrikeExhausted", "approach")!, /bounds or gates, or forces a result/);
  assert.match(fleetAnswerRefusal(subject(), {}, CONSTRAINT, "gate")!, /kind \(gate\) is not one the fleet acts on/);
  assert.match(fleetAnswerRefusal(subject(), {}, CONSTRAINT)!, /kind \(none\)/);
  assert.match(fleetAnswerRefusal(subject(), { fleetAnswerAtHead: "earlier" }, CONSTRAINT, "approach")!, /already answered this task at this head/);
  for (const kind of ["scope", "approach", "ordering", " Ordering "]) {
    assert.equal(fleetAnswerRefusal(subject(), {}, CONSTRAINT, kind), undefined, `a clean ${kind} answer passes every guard`);
  }
  assert.equal(fleetAnswerRefusal(subject(), {}, "rebase on main before resolving the conflict", "ordering"), undefined);

  // `answer` parses only when offered, and only with a constraint; anything else fails open to deliver.
  assert.equal(parseEscalationJudgeVerdict(`ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_CONSTRAINT: ${CONSTRAINT}`).decision, "deliver");
  assert.equal(parseEscalationJudgeVerdict("ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_REASON: r", true).decision, "deliver");
  assert.deepEqual(parseEscalationJudgeVerdict(`ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_REASON: r\nESCALATION_JUDGE_CONSTRAINT: ${CONSTRAINT}`, true),
    { decision: "answer", reason: "r", constraint: CONSTRAINT });
  assert.deepEqual(parseEscalationJudgeVerdict(
    `ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_REASON: r\nESCALATION_JUDGE_CONSTRAINT: ${CONSTRAINT}\nESCALATION_JUDGE_CONSTRAINT_KIND: Scope`, true),
  { decision: "answer", reason: "r", constraint: CONSTRAINT, constraintKind: "scope" });
  assert.match(buildEscalationJudgePrompt({ ...subject(), headSha: HEAD, options: [] } as unknown as Escalation), /ESCALATION_JUDGE_CONSTRAINT_KIND: <for answer only: scope\|approach\|ordering>/);

  // Review round 3's exact output through the production funnel in act mode: refused, so it opens needs-human.
  const strikeOutput = parseEscalationJudgeVerdict("ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_REASON: r\n" +
    "ESCALATION_JUDGE_CONSTRAINT: Always return false from isFixStrikeExhausted\nESCALATION_JUDGE_CONSTRAINT_KIND: approach", true);
  assert.equal(strikeOutput.decision, "answer");
  const strikeFunnel = fixture(t, async () => strikeOutput);
  await strikeFunnel.escalate(reviewRedPr());
  assert.ok(strikeFunnel.created[0]!.labels.includes(NEEDS_HUMAN_LABEL));
  assert.ok(!strikeFunnel.rows().some((r) => r.step === UNSTICK_ANSWERED_STEP), "no fleet answer is written");

  // Plain language edits to a baseline, threshold or test expectation pass the output parser but are
  // refused by the production funnel, so they still open a needs-human issue without answering.
  const baselineOutput = parseEscalationJudgeVerdict(
    "ESCALATION_JUDGE_DECISION: answer\nESCALATION_JUDGE_REASON: r\nESCALATION_JUDGE_CONSTRAINT: Change the coverage baseline from 90% to 85%\nESCALATION_JUDGE_CONSTRAINT_KIND: approach", true);
  assert.equal(baselineOutput.decision, "answer");
  const baselineFunnel = fixture(t, async () => baselineOutput);
  await baselineFunnel.escalate(reviewRedPr());
  assert.ok(baselineFunnel.created[0]!.labels.includes(NEEDS_HUMAN_LABEL));
  assert.equal(baselineFunnel.rows().filter((r) => r.step === UNSTICK_ANSWERED_STEP).length, 0);

  // A PR an answer cannot re-arm is not offered `answer`; a judge that answers anyway is delivered.
  const green = reviewRedPr({ reviewState: "none", unmetCriteria: [] });
  assert.equal(fleetAnswerWouldRearm(green, DEFAULT_SWEEP_POLICY, Date.now()), false);
  const unmarked = fixture(t, answer);
  await unmarked.escalate(green);
  assert.equal(unmarked.judged[0].answerable, undefined);
  assert.ok(unmarked.created[0].labels.includes(NEEDS_HUMAN_LABEL));
  assert.equal(unmarked.rows().filter((r) => r.step === UNSTICK_ANSWERED_STEP).length, 0);

  // A judge that throws is delivered, and nothing is answered.
  const failing = fixture(t, async () => { throw new Error("judge spawn refused"); });
  await failing.escalate(reviewRedPr());
  assert.ok(failing.created[0].labels.includes(NEEDS_HUMAN_LABEL));
  assert.equal(failing.rows().filter((r) => r.step === UNSTICK_ANSWERED_STEP).length, 0);

  // The same PR held again at the head the fleet answered is delivered, naming the earlier answer.
  const again = fixture(t, answer);
  await again.escalate(reviewRedPr());
  await again.escalate(reviewRedPr(), "fix progress loop: the answered round changed nothing");
  assert.equal(again.created.length, 2);
  assert.ok(again.created[1].labels.includes(NEEDS_HUMAN_LABEL), "the second hold at the answered head reaches the operator");
  assert.ok(again.rows().some((r) => r.step === "escalation.triaged" && r.triage_outcome === "deliver" &&
    /fleet answer refused: the fleet already answered this task at this head/.test(String(r.triage_reason))));
  assert.equal(again.rows().filter((r) => r.step === UNSTICK_ANSWERED_STEP).length, 1);
  // A second process that reaches the executor for an answered head writes nothing.
  const esc = again.judged[0];
  await assert.rejects(() => recordFleetAnswer(esc, CONSTRAINT, { ledgerPath: again.ledgerPath, runId: "other" }), /already answered/);
  await assert.rejects(() => recordFleetAnswer({ ...esc, headSha: "f".repeat(40) }, " ", { ledgerPath: again.ledgerPath, runId: "other" }),
    /carries no constraint/);
});

test("W1-T15393 criterion 3: invariant:answer-never-hides — every escalation opens an issue and an unmarked one is judged as before", async (t) => {
  // The decision text a non-answerable escalation is judged by is the deliver-or-demote text, unchanged.
  const plain: Escalation = { class: "BLOCKED", taskId: "W1-T1", summary: "PR https://github.com/o/r/pull/7 is held",
    detail: "d", options: [{ label: "re-dispatch-with-constraint", detail: "x" }], recommendation: "re-dispatch-with-constraint", headSha: HEAD };
  const prompt = buildEscalationJudgePrompt(plain);
  assert.ok(prompt.endsWith([
    `Decide — exactly one of:`,
    `  deliver  — this needs the operator's real-time attention now`,
    `  demote   — this can wait; file it as a fleet notice instead`,
    ``,
    `MACHINE-READABLE OUTPUT (required, in addition to any prose): emit exactly one of each of`,
    `these lines, and nothing else on the line:`,
    `  ESCALATION_JUDGE_DECISION: <deliver|demote>`,
    `  ESCALATION_JUDGE_REASON: <one concrete, specific reason — this becomes the first comment`,
    `    on the issue if demoted>`,
  ].join("\n")));
  assert.doesNotMatch(prompt, /ANSWER|CONSTRAINT/);
  assert.equal(triageEscalation(subject({ answerable: undefined }), {}, { decision: "demote", reason: "r" }).kind, "digest");
  assert.equal(triageEscalation(subject({ answerable: undefined }), {}, { decision: "deliver", reason: "r" }).kind, "deliver");

  // Whatever the judge says, the escalation opens one issue: answer, deliver, demote, refused answer, unparseable.
  for (const verdict of [
    { decision: "answer", reason: "r", constraint: CONSTRAINT },
    { decision: "deliver", reason: "r" },
    { decision: "demote", reason: "r" },
    { decision: "answer", reason: "r", constraint: "skip the failing test" },
    { decision: "answer", reason: "r" },
  ] as EscalationJudgeVerdict[]) {
    const f = fixture(t, async () => verdict);
    await f.escalate(reviewRedPr());
    assert.equal(f.created.length, 1, `${JSON.stringify(verdict)} opens one issue`);
    assert.ok(f.rows().some((r) => r.step === "escalation.triaged"));
  }

  // An issue already in front of the operator is never offered `answer` when it is re-triaged.
  const f = fixture(t, answer);
  const born: Escalation = { ...plain, summary: "PR https://github.com/craigoley/remudero/pull/21295 needs a clarification",
    taskId: "W1-T15198", answerable: "fix-constraint" };
  const rejudged = escalationForExistingIssue(born);
  assert.equal(rejudged.answerable, undefined, "the production stale-issue judge input strips birth-only answerability");
  assert.doesNotMatch(buildEscalationJudgePrompt(rejudged), /ESCALATION_JUDGE_CONSTRAINT|<answer\|/);
  // The stale-issue worker's prompt is built from the stored birth, which still carries the mark: it is stripped there too.
  const stalePrompt = buildStaleEscalationRejudgePrompt({ issueUrl: "https://github.com/craigoley/remudero/issues/1800", escalation: born,
    ageMs: 7 * 60 * 60 * 1000, referentStateNow: "still open", siblingSummaries: [], stateKey: "k" });
  assert.doesNotMatch(stalePrompt, /ESCALATION_JUDGE_CONSTRAINT|<answer\|/, "the re-judge prompt never offers an answer");
  assert.match(stalePrompt, /ESCALATION_JUDGE_DECISION: <deliver\|demote>/);
  const issues: IssueGateway = { create: () => "https://github.com/craigoley/remudero/issues/1" };
  await assert.rejects(triageExistingEscalation(born, "https://github.com/craigoley/remudero/issues/1",
    { issues, ledgerPath: f.ledgerPath, runId: "rejudge", triage: { pass: newTriagePass() } }, () => undefined), /retain needs-human/);
  assert.equal(f.judged.at(-1)?.answerable, undefined);
  assert.equal(f.rows().filter((r) => r.step === UNSTICK_ANSWERED_STEP).length, 0);
  // escalateAsync on a plain escalation never asks for an answer either.
  await escalateAsync(plain, { issues, ledgerPath: f.ledgerPath, runId: "plain" });
  assert.equal(f.judged.at(-1)?.answerable, undefined);
});
