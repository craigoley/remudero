import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { escalationIssueTitle, renderIssueBody, type Escalation, type OpenIssue } from "#src/lib/escalate.js";
import type { Plan } from "#src/lib/plan.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { MAX_ESCALATION_CLOSES_PER_CYCLE, runEscalationReconcile } from "#src/lib/sweep.js";
import { buildEscalationReconcileCandidatesAsync } from "#src/lib/tick-read-worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const PLAN: Plan = { tasks: [], byId: new Map() };
const pr = (state: "OPEN" | "CLOSED" | "MERGED") => ({
  number: 42, url: "https://github.com/o/r/pull/42", title: "a change", body: "", headRefName: "a-branch", headRefOid: "a".repeat(40), state,
  ...(state === "MERGED" ? { mergedAt: "2026-12-28T00:00:00Z" } : {}),
});
const page = (cls: Escalation["class"], taskId = "PR-42"): Escalation => ({
  taskId, class: cls, summary: "decide this pull request", detail: "https://github.com/o/r/pull/42",
  options: [{ label: "review", detail: "read the change" }], recommendation: "review",
});
const comment = (login: string, type: string, body: string) => ({ created_at: "2026-12-28T00:05:00Z", user: { login, type }, body });
const FLEET = comment("fleet[bot]", "Bot", "Still open.");
const PERSON = comment("owner", "User", "Leave this open, I am still reading.");

async function reconcile(t: TestContext, pages: Escalation[], state: "OPEN" | "CLOSED" | "MERGED", thread: () => unknown[]) {
  const open: OpenIssue[] = pages.map((e, i) => ({
    number: i + 1, url: `https://github.com/o/r/issues/${i + 1}`, title: escalationIssueTitle(e), body: renderIssueBody(e), state: "open",
  }));
  const ledger = writeLedger([], { scope: t });
  const reads: string[] = [];
  const candidates = await buildEscalationReconcileCandidatesAsync("o", "r", PLAN, ledger.path, undefined, {
    issues: { create: () => assert.fail("no page is filed"), listOpen: () => open }, evidenceRootFor: () => undefined,
    github: buildBatchedGithub("o", "r", { fetchAll: () => [pr(state)] }),
    read: async ([, path]) => { reads.push(String(path)); return thread(); },
  });
  assert.equal(candidates.length, pages.length, "every page is a candidate");
  const closed: Array<[string, string]> = [];
  let row: Record<string, unknown> | undefined;
  await runEscalationReconcile(candidates, {
    ledgerPath: ledger.path, runId: "test", closeIssue: (url, text) => { closed.push([url, text]); },
    log: (step, extra) => { if (step === "sweep.escalation_reconcile.summary") row = extra; },
  });
  assert.ok(row, "the summary row is written");
  return { closed, reads, row };
}

test("W1-T19627 criterion 1: a merged operator page with no person's reply is closed", async (t) => {
  for (const cls of ["MANUAL", "GRILL", "HARD_STOP"] as const) {
    const { closed, row } = await reconcile(t, [page(cls)], "MERGED", () => [FLEET]);
    assert.deepEqual(closed.map(([url]) => url), ["https://github.com/o/r/issues/1"], cls);
    assert.match(closed[0]![1], /merged/);
    assert.equal(row.closed, 1);
    assert.equal(row.kept, undefined, "nothing was kept, so the row says nothing about it");
  }
});

test("W1-T19627 criterion 2: the summary row counts why pages were kept", async (t) => {
  const replied = await reconcile(t, [page("MANUAL"), page("BLOCKED")], "MERGED", () => [PERSON]);
  assert.deepEqual(replied.row.kept, { reply: 2 });
  const waiting = await reconcile(t, [page("MANUAL"), page("BLOCKED")], "OPEN", () => []);
  assert.deepEqual(waiting.row.kept, { operator: 1, open: 1 });
  const over = await reconcile(t, Array.from({ length: MAX_ESCALATION_CLOSES_PER_CYCLE + 2 }, () => page("MANUAL")), "MERGED", () => []);
  assert.deepEqual(over.row.kept, { unread: 2 });
});

test("W1-T19627 criterion 3: a person's reply or an unreadable thread keeps a merged operator page open", async (t) => {
  for (const thread of [() => [FLEET, PERSON], () => { throw new Error("comments unreadable"); }, () => [{ ...FLEET, user: null }]]) {
    assert.deepEqual((await reconcile(t, [page("MANUAL")], "MERGED", thread)).closed, []);
  }
});

test("W1-T19627 criterion 4: an operator page whose PR did not merge stays open and unread", async (t) => {
  for (const state of ["OPEN", "CLOSED"] as const) {
    const { closed, reads } = await reconcile(t, [page("MANUAL"), page("GRILL"), page("HARD_STOP")], state, () => []);
    assert.deepEqual([closed, reads], [[], []], state);
  }
});

test("W1-T19627 criterion 5: merged operator pages share the per-cycle read bound", async (t) => {
  assert.equal(MAX_ESCALATION_CLOSES_PER_CYCLE, 20);
  const { closed, reads } = await reconcile(t, Array.from({ length: 23 }, (_, i) => page(i % 2 ? "MANUAL" : "BLOCKED")), "MERGED", () => []);
  assert.equal(reads.length, 20);
  assert.equal(closed.length, 20);
});
