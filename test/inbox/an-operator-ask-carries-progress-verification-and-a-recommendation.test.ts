// W1-T15394 — an operator clarification ask names how far the fix rounds got, what the checks and
// review say at the head, and which option the fleet recommends and why. Before it, every ask said
// only "(1) re-dispatch-with-constraint or (2) revise-spec" with the first as the silent default.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clarificationAsk, recommendAskOption, renderAskProgress, renderAskVerification, type AskStrike } from "#src/lib/clarification-ask.js";
import { buildSweepEffects, clarificationAskFor, renderClarificationQuestion, type OpenPrView, type StrikeAttempt } from "#src/lib/sweep.js";
import { configureEscalationTriage, type IssueGateway } from "#src/lib/escalate.js";
import type { Config } from "#src/lib/config.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

const HEAD = "8393485aa627f94236ff8e34ee9aa3a97eedb9f6";
const CLAIM_A = "a boot seeds the learner from ready_wait_ms";
const CLAIM_B = "the pick carries ready_wait_ms";

function pr(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 21295, prUrl: "https://github.com/craigoley/remudero/pull/21295", taskId: "W1-T15198", headSha: HEAD,
    reviewState: "failure", checksState: "green", priorStrikes: 2,
    unmetCriteria: [{ claim: CLAIM_A, proof: "grep: x in test/x.test.ts", met: false, reason: "missing input", proof_exec: "executed_pass" }],
    lastActivityAt: new Date().toISOString(), autoMergeArmed: false, ...over,
  } as OpenPrView;
}
const strike = (n: number, unmet: string[], over: Partial<StrikeAttempt> = {}): StrikeAttempt =>
  ({ strike: n, round: "fresh", unmetCount: unmet.length, unmetClaims: unmet, ciGreen: true, reviewState: "failure", ...over });

test("W1-T15394 criterion 1: the ask names the fix rounds so far and the checks and review at the head", () => {
  assert.equal(renderAskProgress([]), "Progress so far: no fix round has run for this question.");
  assert.equal(renderAskProgress([strike(1, [CLAIM_A, CLAIM_B, "c"]), strike(2, [CLAIM_A])]),
    "Progress so far: 2 fix rounds; unmet criteria going into each: 3 → 1.");
  assert.equal(renderAskVerification(pr()), "Verification at head 8393485aa: required checks are green, and the review failed with 1 criterion unmet.");
  assert.equal(renderAskVerification(pr({ checksState: "red", redRequiredChecks: ["ci-gate", "coverage-ratchet"], reviewState: "none" })),
    "Verification at head 8393485aa: required checks are red (ci-gate, coverage-ratchet), and no review has run.");
  assert.equal(renderAskVerification(pr({ checksState: "pending", pendingRequiredChecks: ["ci-gate"], reviewState: "pending" })),
    "Verification at head 8393485aa: required checks are still running (ci-gate), and the review is still running.");
  assert.equal(renderAskVerification(pr({ checksState: "none", reviewState: "success", unmetCriteria: [] })),
    "Verification at head 8393485aa: no required check has reported, and the review passed.");
});

test("W1-T15394 criterion 2: revise-spec is recommended only when two judged rounds left the same criteria unmet", () => {
  const same = recommendAskOption([strike(1, [CLAIM_B, CLAIM_A]), strike(2, [CLAIM_A, CLAIM_B])]);
  assert.equal(same.label, "revise-spec");
  assert.match(same.why, /last two fix rounds left the same 2 criteria unmet/);
  const cases: Array<[string, AskStrike[], RegExp]> = [
    ["no round yet", [], /no fix round has run yet/],
    ["moving", [strike(1, [CLAIM_A, CLAIM_B]), strike(2, [CLAIM_A])], /still moving \(unmet criteria 2 → 1\)/],
    ["different claims", [strike(1, [CLAIM_A]), strike(2, [CLAIM_B])], /not repeated the same failure/],
    ["checks red last round", [strike(1, [CLAIM_A]), strike(2, [CLAIM_A], { ciGreen: false, reviewState: undefined })], /not repeated/],
    ["one round", [strike(1, [CLAIM_A])], /not repeated/],
    ["claims unrecorded", [strike(1, [CLAIM_A], { unmetClaims: undefined }), strike(2, [CLAIM_A], { unmetClaims: undefined })], /not repeated/],
  ];
  for (const [name, strikes, why] of cases) {
    const got = recommendAskOption(strikes);
    assert.equal(got.label, "re-dispatch-with-constraint", name);
    assert.match(got.why, why, name);
  }
});

function issues(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}clarification-ask-`));
  const created: Array<{ title: string; body: string; labels: string[] }> = [];
  const gateway: IssueGateway = {
    create(title, body, labels) { created.push({ title, body, labels }); return `https://github.com/craigoley/remudero/issues/${1900 + created.length}`; },
    listOpen: () => [],
    comment: () => {},
  };
  configureEscalationTriage(undefined);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const task = { id: "W1-T15198", files: ["src/run-task.ts"], acceptance: [] } as unknown as Task;
  const escalate = async (view: OpenPrView, reason = "fix progress loop: review:ready_wait_ms boot-seed proof") => {
    const effects = buildSweepEffects({
      owner: "craigoley", repo: "remudero", repoRoot: root, config: { claudeBin: "claude", root } as Config,
      ledgerPath: join(root, "ledger.ndjson"), runId: "SWEEP-clarification-ask", plan: { tasks: [task], byId: new Map([[task.id, task]]) } as Plan,
      log: () => {}, issuesImpl: gateway, reloadPlanForFixImpl: () => undefined,
      readJsonImpl: async () => { throw new Error("unexpected remote read"); },
    });
    await effects.escalate(view, reason, renderClarificationQuestion(view, reason, view.strikeHistory ?? []));
  };
  return { created, escalate };
}

test("W1-T15394 criterion 3: the sweep's clarification issue carries the ask and recommends its option", async (t) => {
  const f = issues(t);
  await f.escalate(pr({ strikeHistory: [strike(1, [CLAIM_A]), strike(2, [CLAIM_A])] }));
  const body = f.created[0]?.body ?? "";
  assert.match(body, /Progress so far: 2 fix rounds; unmet criteria going into each: 1 → 1\./);
  assert.match(body, /Verification at head 8393485aa: required checks are green, and the review failed with 1 criterion unmet\./);
  assert.match(body, /Recommended: revise-spec, because the last two fix rounds left the same 1 criterion unmet/);
  assert.match(body, /## Recommendation\nrevise-spec\b/, "the escalation's own recommendation is the ask's option");
});

test("W1-T15394 criterion 4: a question without the clarification rung's two options gets no ask and keeps its first option", () => {
  const view = pr();
  const question = renderClarificationQuestion(view, "r", [strike(1, [CLAIM_A]), strike(2, [CLAIM_A])]);
  assert.deepEqual(clarificationAskFor(view, question), clarificationAsk(view, question.strikeHistory));
  const swapped = { ...question, resolutions: [question.resolutions[1], question.resolutions[0]] as typeof question.resolutions };
  assert.equal(clarificationAskFor(view, swapped), undefined);
  const other = { ...question, resolutions: [{ label: "supersede", detail: "d" }, question.resolutions[1]] as typeof question.resolutions };
  assert.equal(clarificationAskFor(view, other), undefined);
  const second = { ...question, resolutions: [question.resolutions[0], { label: "close-and-refile", detail: "d" }] as typeof question.resolutions };
  assert.equal(clarificationAskFor(view, second), undefined);
});
