// W1-T15631 — the escalation judge names what kind of ask it judged (a gate, security, an operator
// ruling, a product decision, or other) on its escalation.judged row, so the operator's asks can be
// counted by kind. The category is evidence only: it never changes a decision.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  ESCALATION_ASK_CATEGORIES,
  ESCALATION_JUDGED_STEP,
  buildEscalationJudgePrompt,
  configureEscalationTriage,
  escalateAsync,
  parseEscalationJudgeVerdict,
  type Escalation,
  type EscalationJudgeVerdict,
  type IssueGateway,
} from "#src/lib/escalate.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

process.env.RMD_ESCALATION_REPOSITORY ??= "craigoley/remudero";

const escalation = (over: Partial<Escalation> = {}): Escalation => ({
  class: "BLOCKED", taskId: "W1-T90001", summary: "PR https://github.com/craigoley/remudero/pull/1 needs a clarification",
  detail: "the coverage ratchet is red", options: [{ label: "a", detail: "x" }, { label: "b", detail: "y" }], recommendation: "a", ...over,
});
const output = (category?: string, decision = "deliver") =>
  `ESCALATION_JUDGE_DECISION: ${decision}\nESCALATION_JUDGE_REASON: needs the operator${category === undefined ? "" : `\nESCALATION_JUDGE_CATEGORY: ${category}`}`;

test("W1-T15631 criterion 1: both judge prompts ask for one of the five categories, and the parser reads only those", () => {
  for (const e of [escalation(), escalation({ answerable: "fix-constraint" })]) {
    assert.match(buildEscalationJudgePrompt(e), /^ {2}ESCALATION_JUDGE_CATEGORY: <gate\|security\|ruling\|product\|other: /m);
  }
  for (const category of ESCALATION_ASK_CATEGORIES) {
    assert.equal(parseEscalationJudgeVerdict(output(category.toUpperCase())).category, category);
  }
  for (const unread of [undefined, "billing", ""]) {
    assert.equal("category" in parseEscalationJudgeVerdict(output(unread)), false, String(unread));
  }
  assert.equal(parseEscalationJudgeVerdict(output("security", "nonsense")).decision, "deliver", "an unparseable decision still fails open");
});

function funnel(t: TestContext, judge: () => Promise<EscalationJudgeVerdict>) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}ask-category-`));
  const ledgerPath = join(root, "ledger.ndjson");
  const issues: IssueGateway = { create: () => "https://github.com/craigoley/remudero/issues/1", listOpen: () => [], comment: () => {} };
  configureEscalationTriage(undefined);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows = () => readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  const run = async (e = escalation()) => {
    await escalateAsync(e, { issues, ledgerPath, runId: "ask-category", triage: { mode: "act", judge } });
    return rows();
  };
  return { run };
}

test("W1-T15631 criterion 2: the escalation.judged row carries the judge's category, or unread", async (t) => {
  const judged = async (category: unknown) => {
    const rows = await funnel(t, async () => ({ decision: "deliver", reason: "r", category } as EscalationJudgeVerdict)).run();
    return rows.find((r) => r.step === ESCALATION_JUDGED_STEP)?.judge_category;
  };
  assert.equal(await judged("gate"), "gate");
  assert.equal(await judged("product"), "product");
  assert.equal(await judged(undefined), "unread");
  assert.equal(await judged("billing"), "unread", "a value outside the five is never written");
});

test("W1-T15631 criterion 3: the category never changes the decision or the triage outcome", async (t) => {
  const outcome = async (decision: "deliver" | "demote", category?: string) => {
    const rows = await funnel(t, async () => ({ decision, reason: "r", ...(category ? { category } : {}) } as EscalationJudgeVerdict)).run();
    const judgedRow = rows.find((r) => r.step === ESCALATION_JUDGED_STEP);
    const triaged = rows.find((r) => r.step === "escalation.triaged");
    assert.ok(judgedRow && triaged, "the judge ran and the triage row was written");
    return [judgedRow.judge_decision, triaged.triage_outcome];
  };
  for (const decision of ["deliver", "demote"] as const) {
    const plain = await outcome(decision);
    for (const category of ESCALATION_ASK_CATEGORIES) assert.deepEqual(await outcome(decision, category), plain, `${decision}/${category}`);
  }
});
