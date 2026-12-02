// W1-T15760 — the W1-T15394 ask counted only fix-rung strikes. When the parked-PR ladder (W1-T13361) ran out of remedies
// and asked a person, the issue said "Remedies tried: 3 x fix-on-pr" while the ask in the same body said "Progress so
// far: no fix round has run for this question" and recommended re-dispatch "because no fix round has run yet"
// (remudero-ops #2372 and #2375, 2026-12-02). The ladder now hands its remedy counts to the ask.
import assert from "node:assert/strict";
import { test } from "node:test";

import { recommendAskOption, renderAskProgress, renderClarificationAsk, type AskRemedy, type AskStrike } from "#src/lib/clarification-ask.js";
import type { OpenIssue } from "#src/lib/escalate.js";
import { PARKED_PR_REMEDY_STEP, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { clarificationAskFor, DEFAULT_SWEEP_POLICY, runSweep, type ClarificationQuestion, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";

const PR = 2371, PR_URL = `https://github.com/o/r/pull/${PR}`;
const HEAD = "a3e46dd264856aa8d9e81dd0a28a23b11740a8bc";
const NOW = Date.parse("2026-12-02T04:13:00Z");
const GATE = "ops-gate";

const strike = (n: number, unmet: string[], over: Partial<AskStrike> = {}): AskStrike =>
  ({ unmetCount: unmet.length, unmetClaims: unmet, ciGreen: true, reviewState: "failure", ...over, ...{ strike: n } } as AskStrike);

function filing(): OpenPrView {
  return { prNumber: PR, prUrl: PR_URL, taskId: undefined, headSha: HEAD, headRefName: "plan-filing-2371", isPlanFiling: true,
    autoMergeArmed: false, priorStrikes: 0, lastActivityAt: new Date(NOW).toISOString(), checksState: "red", reviewState: "success",
    unmetCriteria: [], body: "A plan filing.\n", ciFailures: [{ name: GATE, logTail: "ops-gate", statusDescription: "a plan violation" }] } as OpenPrView;
}

function fixture() {
  const rows: Record<string, unknown>[] = [];
  const asked: { reason: string; question: ClarificationQuestion }[] = [];
  const open: OpenIssue[] = [];
  const host: ParkedPrHost = {
    planFilingTarget: { owner: "o", repo: "r", checkoutDir: "/unused" },
    readTaskShard: async () => ({ outcome: "refused", reason: "task-absent" }),
    reserveTaskId: () => "W1-T999999",
    landTaskFiles: async () => ({ prUrl: "https://github.com/o/r/pull/99" }),
    closePr: async () => {},
  };
  const deps: SweepDeps = {
    ledgerPath: "/unused/ask-remedies", runId: "ask-remedies", now: () => NOW, readLedger: () => rows,
    appendLine: (_path, row) => { rows.push(row); }, arm: () => {}, close: () => {}, dispatchFix: () => {},
    escalate: (pr, reason, question) => {
      asked.push({ reason, question });
      open.push({ number: asked.length, title: "[BLOCKED] clarification", url: `https://github.com/o/r/issues/${asked.length}`,
        body: `**Task:** PR-${pr.prNumber}\n**Class:** BLOCKED\n${pr.prUrl}\n**Head:** ${pr.headSha}\n**Cause:** ci\n` });
    },
    parkedPr: host,
  };
  return { rows, asked, pass: () => runSweep([filing()], deps, DEFAULT_SWEEP_POLICY) };
}

test("W1-T15760 criterion 1: the ask names the parked-PR remedies taken, and never says no round ran when one did", () => {
  const remedies: AskRemedy[] = [{ remedy: "fix-on-pr", count: 3 }];
  assert.equal(renderAskProgress([], remedies), "Progress so far: no fix-rung round has run; parked-PR remedies already taken: 3 x fix-on-pr.");
  assert.equal(renderAskProgress([strike(1, ["a", "b"])], remedies),
    "Progress so far: 1 fix round; unmet criteria going into each: 2; parked-PR remedies already taken: 3 x fix-on-pr.");
  const recommended = recommendAskOption([], remedies);
  assert.equal(recommended.label, "re-dispatch-with-constraint");
  assert.equal(recommended.why, "3 x fix-on-pr already ran without an answer from you, so the next round needs your answer as its constraint");
  assert.doesNotMatch(recommended.why, /no fix round has run/);
  assert.equal(renderAskProgress([], [{ remedy: "fix-on-pr", count: 0 }]), "Progress so far: no fix round has run for this question.",
    "a zero count is no remedy taken");
});

test("W1-T15760 criterion 2: the parked-PR ladder's needs-human issue carries its remedy counts into the ask", async () => {
  const f = fixture();
  await f.pass();
  assert.equal(f.rows.filter((r) => r.step === PARKED_PR_REMEDY_STEP && r.outcome === "taken").length, 1, "the first pass takes fix-on-pr");
  assert.equal(f.asked.length, 0);
  await f.pass();
  assert.equal(f.asked.length, 1, "no remedy is left, so one needs-human issue is opened");
  const { reason, question } = f.asked[0]!;
  assert.match(reason, /Remedies tried: 1 x fix-on-pr/);
  assert.deepEqual(question.remediesTried, [{ remedy: "fix-on-pr", count: 1 }]);
  const ask = clarificationAskFor(filing(), question);
  assert.ok(ask, "the clarification rung's two options get an ask");
  const text = renderClarificationAsk(ask);
  assert.match(text, /^Progress so far: no fix-rung round has run; parked-PR remedies already taken: 1 x fix-on-pr\.$/m);
  assert.match(text, /^Recommended: re-dispatch-with-constraint, because 1 x fix-on-pr already ran without an answer from you/m);
  assert.doesNotMatch(text, /no fix round has run/, "the ask and the issue's own remedies line agree");
});

test("W1-T15760 criterion 3: invariant:remedies-never-change-the-pick — the recommended option is the same with and without remedies", () => {
  const histories: AskStrike[][] = [
    [],
    [strike(1, ["a"])],
    [strike(1, ["a", "b"]), strike(2, ["a"])],
    [strike(1, ["a"]), strike(2, ["a"])],
    [strike(1, ["a"], { ciGreen: false }), strike(2, ["a"])],
  ];
  for (const strikes of histories) {
    const without = recommendAskOption(strikes);
    for (const remedies of [[], [{ remedy: "fix-on-pr", count: 1 }], [{ remedy: "fix-on-pr", count: 2 }, { remedy: "split-follow-up", count: 1 }]]) {
      assert.equal(recommendAskOption(strikes, remedies).label, without.label, `strikes ${JSON.stringify(strikes)} remedies ${JSON.stringify(remedies)}`);
    }
    assert.deepEqual(recommendAskOption(strikes, []), without, "no remedies is the W1-T15394 ask exactly");
    assert.equal(renderAskProgress(strikes, []), renderAskProgress(strikes));
  }
});
