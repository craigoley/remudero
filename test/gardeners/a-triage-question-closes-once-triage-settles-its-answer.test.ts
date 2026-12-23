import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { fixedClock } from "#src/lib/clock.js";
import { feedbackEntryPath, readFeedbackEntry, readFeedbackSettlement, setFeedbackStatus, type FeedbackEntry } from "#src/lib/feedback.js";
import { mergeFeedbackRecord } from "#src/lib/feedback-record-merge.js";
import { productionIssueRevalidationPorts, runIssueRevalidationGarden, type RevalidationComment,
  type RevalidationIssue } from "#src/lib/issue-revalidation-garden.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const NOW = Date.parse("2026-12-22T12:00:00Z");
const iso = (hoursAgo: number) => new Date(NOW - hoursAgo * 3_600_000).toISOString();
const PLAN_REPO = "https://github.com/acme/private-ops";
const CODE_REPO = "https://github.com/acme/remudero";

function put(root: string, id: string, fields: Partial<FeedbackEntry>): void {
  const path = feedbackEntryPath(root, id);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, stringify({ id, ts: iso(100), raw: id, attachments: [], origin: "issue", status: "new", proposal_pr: null, ...fields }));
}

const question = (number: number, feedbackId: string, repository = PLAN_REPO): RevalidationIssue => ({
  number, url: `${repository}/issues/${number}`, title: `[GRILL] TRIAGE-${feedbackId}: needs a human call`, labels: ["needs-human"],
  body: `**Class:** GRILL\n**Task:** TRIAGE-${feedbackId}\n\nthe question\n`, createdAt: iso(500), updatedAt: iso(90),
});
const answer = (id: number, hoursAgo: number, body = "file-as-task"): RevalidationComment => ({
  id, authorLogin: "operator", authorType: "User", authorAssociation: "MEMBER", createdAt: iso(hoursAgo), body,
});

/** The garden over real feedback records: the settlement port is the daemon's own; only GitHub is a fixture. */
async function pass(t: TestContext, open: RevalidationIssue[], comments: Record<number, RevalidationComment[]>, seed: (root: string) => void) {
  const root = ownedFixtureDir(t, "settled-question").dir;
  seed(root);
  const closed = new Map<string, string>();
  const logs: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const production = productionIssueRevalidationPorts({
    owner: "acme", repo: "remudero", stateDir: join(root, "state"), repoRoot: root, log: () => {}, clock: fixedClock(NOW),
    referentVerdicts: async () => new Map(), hasReferent: () => false, judgeText: async () => "",
    policy: () => ({ mode: "act", maxClosesPerPass: 5 }), readLedgerRows: () => [], issues: {}, readText: async () => "[]", runGit: () => "",
  });
  const summary = await runIssueRevalidationGarden({
    ...production,
    listOpenIssues: async () => open,
    listComments: async (n) => comments[n] ?? [],
    judge: async () => ({ verdict: "unknown", reason: "the judge has no evidence" }),
    priorVerdicts: () => new Map(),
    close: async (url, comment) => { closed.set(url, comment); },
    comment: async () => {},
    fileConversion: async () => "fb-1",
    log: (step, extra) => { logs.push({ step, extra }); },
    operatorLogins: ["operator"],
  });
  return { closed, summary, logs };
}

test("W1-T17970 criterion 2: a triage question closes once triage settles its answer, with no row in the question store, and quotes the reason", async (t) => {
  const open = [1, 2, 3, 4, 5].map((n) => question(n, `fb-q${n}`));
  const { closed } = await pass(t, open, { 1: [answer(11, 80)], 2: [answer(21, 80)], 3: [answer(31, 80)], 4: [answer(41, 80), answer(42, 70)],
    5: [answer(50, 95, "a remark made before the answer"), answer(51, 80)] }, (root) => {
    put(root, "fb-q1", { status: "answered", answered_by: "fb-a1" });
    put(root, "fb-a1", { ts: iso(79), status: "rejected", submission_key: "issue#1:comment:11", settled_reason: "W1-T4 covers it; no matching record is left" });
    put(root, "fb-q2", { status: "answered", answered_by: "fb-a2" });
    put(root, "fb-a2", { ts: iso(79), status: "proposed", submission_key: "issue#2:comment:21", proposal_pr: `${PLAN_REPO}/pull/9` });
    put(root, "fb-q3", { status: "answered", answered_by: "fb-a3" });
    put(root, "fb-a3", { ts: iso(79), status: "rejected", submission_key: "issue#3:comment:31" });
    // A reply that was itself asked about: the exchange ends at the second one.
    put(root, "fb-q4", { status: "answered", answered_by: "fb-a4" });
    put(root, "fb-a4", { ts: iso(79), status: "answered", answered_by: "fb-b4", submission_key: "issue#4:comment:41" });
    put(root, "fb-b4", { ts: iso(69), status: "accepted", submission_key: "issue#4:comment:42" });
    // The second reply was given on that reply's own question.
    put(root, "fb-q5", { status: "answered", answered_by: "fb-a5" });
    put(root, "fb-a5", { ts: iso(79), status: "answered", answered_by: "fb-b5", submission_key: "issue#5:comment:51" });
    put(root, "fb-b5", { ts: iso(69), status: "accepted", submission_key: "issue#50:comment:501" });
  });
  assert.equal(closed.size, 5);
  assert.match(closed.get(open[0]!.url)!, /feedback#fb-a1 is rejected: triage found that it needs no new task\n\*\*Triage's reason:\*\* W1-T4 covers it; no matching record is left/,
    "a reason in absence words is quoted, and is not read as absence-only evidence");
  assert.match(closed.get(open[1]!.url)!, /feedback#fb-a2 is proposed: it became a proposal: https:\/\/github\.com\/acme\/private-ops\/pull\/9/);
  assert.match(closed.get(open[2]!.url)!, /Triage's reason:\*\* the record gives no reason/);
  assert.match(closed.get(open[3]!.url)!, /feedback#fb-b4 is accepted/);
  assert.match(closed.get(open[4]!.url)!, /feedback#fb-b5 is accepted/);
});

test("W1-T17970 criterion 3: a question stays open while its answer waits, or when the newest comment is one the exchange never carried", async (t) => {
  const open = [1, 2, 3, 4, 5, 7, 8, 9].map((n) => question(n, `fb-q${n}`));
  const { closed, summary, logs } = await pass(t, open, {
    1: [answer(11, 80)], 2: [], 3: [answer(31, 80)],
    // The correction was written before the first answer was captured, so the capture time cannot vouch for it.
    4: [answer(41, 80), answer(42, 79.5, "retain-dependent-remedy: this replaces the answer above")],
    5: [answer(51, 10)],
    // The exchange ended somewhere else, and that later reply says nothing about a comment left unread on this question.
    7: [answer(71, 80), answer(72, 75, "retain-dependent-remedy: this replaces the answer above")],
    8: [answer(81, 80), answer(82, 75, "retain-dependent-remedy: this replaces the answer above")],
    // A reaction's record holds only its capture time, so it cannot show that this comment came first.
    9: [answer(91, 80, "no, keep both")],
  }, (root) => {
    put(root, "fb-q1", { status: "answered", answered_by: "fb-a1" });
    put(root, "fb-a1", { ts: iso(79), submission_key: "issue#1:comment:11" });
    put(root, "fb-q2", { status: "grilling" });
    put(root, "fb-q3", { status: "answered", answered_by: "fb-gone" });
    put(root, "fb-q4", { status: "answered", answered_by: "fb-a4" });
    put(root, "fb-a4", { ts: iso(79), status: "rejected", submission_key: "issue#4:comment:41" });
    put(root, "fb-q5", { status: "answered", answered_by: "fb-a5" });
    put(root, "fb-a5", { ts: iso(79), status: "rejected", submission_key: "console:x" });
    for (const n of [7, 8]) {
      put(root, `fb-q${n}`, { status: "answered", answered_by: `fb-a${n}` });
      put(root, `fb-a${n}`, { ts: iso(79), status: "answered", answered_by: `fb-b${n}`, submission_key: `issue#${n}:comment:${n}1` });
    }
    put(root, "fb-b7", { ts: iso(69), status: "rejected", submission_key: "issue#70:comment:701" });
    put(root, "fb-b8", { ts: iso(69), status: "rejected", submission_key: "console:x" });
    put(root, "fb-q9", { status: "answered", answered_by: "fb-a9" });
    put(root, "fb-a9", { ts: iso(79), status: "rejected", submission_key: "issue#9:reaction:99" });
  });
  assert.deepEqual([...closed.keys()], []);
  assert.deepEqual(summary.rows.map((r) => r.verdict), open.map(() => "unknown"));
  assert.deepEqual(logs.filter((l) => l.extra?.stage === "triage-settlement"), [], "each of these was read and decided");
  const unreadable = await pass(t, [question(6, "fb-q6")], { 6: [answer(61, 80)] }, (root) => {
    put(root, "fb-q6", { status: "answered", answered_by: "fb-a6" });
    writeFileSync(feedbackEntryPath(root, "fb-a6"), "attachments: 7\n");
  });
  assert.deepEqual([...unreadable.closed.keys()], []);
  assert.deepEqual(unreadable.logs.filter((l) => l.extra?.stage === "triage-settlement").map((l) => l.extra?.issue_number), [6], "an unreadable record decides nothing and is ledgered");
});

test("W1-T17970 criterion 3: an answer given in the Console settles the question when no newer comment waits", async (t) => {
  const open = [question(1, "fb-q1")];
  const { closed } = await pass(t, open, { 1: [answer(11, 95, "a remark made before the Console answer")] }, (root) => {
    put(root, "fb-q1", { status: "answered", answered_by: "fb-a1" });
    put(root, "fb-a1", { ts: iso(79), status: "rejected", submission_key: "console:x", settled_reason: "done" });
  });
  assert.deepEqual([...closed.keys()], [open[0]!.url]);
});

test("W1-T17970 criterion 2: a question whose answer the question store also holds still quotes how triage settled it", async (t) => {
  const open = [question(1, "fb-q1"), question(2, "fb-q2")];
  const { closed } = await pass(t, open, { 1: [answer(11, 80)], 2: [answer(21, 80)] }, (root) => {
    put(root, "fb-q1", { status: "answered", answered_by: "fb-a1" });
    put(root, "fb-a1", { ts: iso(79), status: "rejected", submission_key: "issue#1:comment:11", settled_reason: "W1-T4 covers it" });
    writeFileSync(join(root, "plan", "questions.ndjson"), [11, 21].map((id, k) =>
      JSON.stringify({ ts: iso(79), task: `TRIAGE-fb-q${k + 1}`, answer: "file-as-task", origin: `issue#${k + 1}:comment:${id}` })).join("\n") + "\n");
  });
  assert.match(closed.get(open[0]!.url)!, /Triage's reason:\*\* W1-T4 covers it/);
  assert.match(closed.get(open[1]!.url)!, /recorded in the question store/, "with no feedback record the W1-T14014 rule decides as before");
});

test("W1-T17970 invariant: a question in the code repository closes without the reason or the proposal, which can name private records", async (t) => {
  const open = [question(1, "fb-q1", CODE_REPO), question(2, "fb-q2", CODE_REPO)];
  const { closed } = await pass(t, open, { 1: [answer(11, 80)], 2: [answer(21, 80)] }, (root) => {
    put(root, "fb-q1", { status: "answered", answered_by: "fb-a1" });
    put(root, "fb-a1", { ts: iso(79), status: "rejected", submission_key: "issue#1:comment:11", settled_reason: "PRIVATE-DETAIL" });
    put(root, "fb-q2", { status: "answered", answered_by: "fb-a2" });
    put(root, "fb-a2", { ts: iso(79), status: "proposed", submission_key: "issue#2:comment:21", proposal_pr: `${PLAN_REPO}/pull/9` });
  });
  assert.equal(closed.size, 2, "positive control: both close");
  for (const comment of closed.values()) assert.doesNotMatch(comment, /PRIVATE-DETAIL|private-ops/);
  assert.match(closed.get(open[0]!.url)!, /the feedback record holds the details/);
});

test("W1-T17970 criterion 4: the reason is one bounded line, a landing never drops it, and a write without one leaves the record's fields alone", (t) => {
  const root = ownedFixtureDir(t, "settled-reason").dir;
  put(root, "fb-1", {});
  put(root, "fb-2", {});
  setFeedbackStatus(root, "fb-1", "rejected", { settledReason: `W1-T4\n  covers ${"x".repeat(900)}` });
  setFeedbackStatus(root, "fb-2", "rejected");
  const reason = readFeedbackEntry(root, "fb-1").settled_reason!;
  assert.match(reason, /^W1-T4 covers x+…$/);
  assert.equal(reason.length, 400);
  assert.equal("settled_reason" in readFeedbackEntry(root, "fb-2"), false);
  const record = { id: "fb-1", status: "rejected", raw: "r" };
  assert.equal(mergeFeedbackRecord(stringify({ ...record, settled_reason: "W1-T4" }), stringify(record)).kind, "refuse");
  put(root, "fb-loop", { status: "answered", answered_by: "fb-loop" });
  assert.equal(readFeedbackSettlement(root, "fb-loop"), undefined, "a record that answers itself settles nothing");
  assert.equal(readFeedbackSettlement(root, "fb-absent"), undefined);
});
