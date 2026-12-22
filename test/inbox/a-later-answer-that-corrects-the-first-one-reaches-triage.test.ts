import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { renderIssueBody, type OpenIssue } from "#src/lib/escalate.js";
import { pickFeedbackAnswer, readEscalationAnswers, type EscalationAnswerGateway, type EscalationIssueComment,
  type EscalationIssueReaction } from "#src/lib/escalation-answers.js";
import { overlayQueuedFeedbackEntries } from "#src/lib/feedback-landing.js";
import { feedbackEntryPath, listFeedback, readFeedbackReplyChain, readFeedbackSettlement, type FeedbackEntry } from "#src/lib/feedback.js";
import { readLedgerLines } from "#src/lib/status.js";
import { replyChainBlock, unappliedEarlierAnswers } from "#src/lib/triage.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const ISSUE = 5667;
const QUESTION = "fb-question";
const FIRST = "discard-answer. Already decided.";
const LATER = "retain-remedy. This replaces the reply above, which was wrong.";

function put(root: string, id: string, fields: Partial<FeedbackEntry>): void {
  mkdirSync(join(root, "plan", "feedback"), { recursive: true });
  writeFileSync(feedbackEntryPath(root, id), stringify({ id, ts: "2026-12-21T17:00:00.000Z", raw: id, attachments: [], origin: "issue",
    status: "new", reply_to: null, proposal_pr: null, summary: null, answered_by: null, ...fields }));
}

function fixture(t: TestContext, first?: Partial<FeedbackEntry>) {
  const root = ownedFixtureDir(t, "correction-root").dir;
  const stateRoot = ownedFixtureDir(t, "correction-state").dir;
  const ledgerPath = join(ownedFixtureDir(t, "correction-ledger").dir, "ledger.ndjson");
  put(root, QUESTION, first === undefined ? { status: "grilling" } : { status: "answered", answered_by: "fb-first" });
  if (first !== undefined) {
    put(root, "fb-first", { raw: `[answer to feedback#${QUESTION}] ${FIRST}`, reply_to: QUESTION, submission_key: `issue#${ISSUE}:comment:1`, ...first });
  }
  const issue: OpenIssue = { number: ISSUE, url: `https://github.com/acme/remudero/issues/${ISSUE}`, body: renderIssueBody({
    class: "GRILL", taskId: `TRIAGE-${QUESTION}`, summary: "keep the remedy?", detail: "the operator decides.",
    options: [{ label: "discard-answer", detail: "drop it" }, { label: "retain-remedy", detail: "keep it" }], recommendation: "retain-remedy" }) };
  const all = () => overlayQueuedFeedbackEntries(listFeedback(root), stateRoot) as FeedbackEntry[];
  return {
    root, all,
    read: (comments: EscalationIssueComment[], over: Partial<EscalationAnswerGateway> = {}) => readEscalationAnswers(root, "RUN",
      { listOpen: () => [issue], listComments: () => comments, reactPlusOne: () => {}, ...over },
      { ledgerPath, feedback: { root, inboxRoot: stateRoot, feedbackLand: {} } }),
    corrections: () => all().filter((e) => e.corrects !== undefined),
    applied: () => readLedgerLines(ledgerPath).filter((r) => r.step === "escalation_answer.feedback_applied"),
  };
}

const owner = (id: number, body: string): EscalationIssueComment => ({ id, body, authorLogin: "operator", authorAssociation: "OWNER", authorType: "User" });

test("W1-T17969 criterion 1: of two answers read together, the newest comment that names an option is the one triage gets", async (t) => {
  const f = fixture(t);
  await f.read([owner(1, FIRST), owner(2, LATER), owner(3, "thanks, that is all")]);
  const replies = f.all().filter((e) => e.reply_to === QUESTION);
  assert.deepEqual(replies.map((e) => [e.raw, e.submission_key]), [[`[answer to feedback#${QUESTION}] ${LATER}`, `issue#${ISSUE}:comment:2`]]);
  assert.deepEqual(pickFeedbackAnswer([{ namesOption: true, n: 1 }, { namesOption: true, reaction: true, n: 2 }]), { namesOption: true, n: 1 },
    "a reaction is listed last whatever its time, so it never replaces a written answer");
});

test("W1-T17969 criterion 2: an answer written after the first was captured becomes a new entry that names the answer it replaces, once", async (t) => {
  const f = fixture(t, {});
  const comments = [owner(1, FIRST), owner(2, LATER)];
  await f.read(comments);
  await f.read(comments);
  const [entry, ...more] = f.corrections();
  assert.deepEqual(more, []);
  assert.deepEqual([entry!.status, entry!.reply_to, entry!.corrects, entry!.submission_key, entry!.raw],
    ["new", "fb-first", "fb-first", `issue#${ISSUE}:comment:2`, `[answer to feedback#fb-first] ${LATER}`]);
  assert.deepEqual(f.applied().map((r) => [r.corrects, r.replaced_status]), [["fb-first", "new"]]);
  // A second correction replaces the first one, not the original answer again.
  await f.read([...comments, owner(3, "discard-answer after all")]);
  assert.deepEqual(f.corrections().find((e) => e.submission_key === `issue#${ISSUE}:comment:3`)?.corrects, entry!.id);
});

test("W1-T17969 invariant: a correction leaves an answer that was acted on as it is, and triage is shown both", async (t) => {
  for (const status of ["proposed", "rejected"] as const) {
    const acted = { status, proposal_pr: status === "proposed" ? "https://github.com/acme/remudero/pull/9" : null };
    const f = fixture(t, acted);
    await f.read([owner(1, FIRST), owner(2, LATER)]);
    const first = f.all().find((e) => e.id === "fb-first")!;
    assert.deepEqual([first.status, first.proposal_pr], [acted.status, acted.proposal_pr]);
    assert.equal(f.all().find((e) => e.id === QUESTION)!.answered_by, "fb-first");
    const entry = f.corrections()[0]!;
    const chain = readFeedbackReplyChain(f.root, entry);
    const shown = replyChainBlock(entry, chain);
    assert.ok(shown.includes(FIRST), "the replaced answer is in the prompt");
    assert.match(shown, /This entry replaces the answer feedback#fb-first/);
    assert.deepEqual(unappliedEarlierAnswers(entry, chain), [], "the replaced answer is owed nothing");
    assert.deepEqual(unappliedEarlierAnswers({ ...entry, corrects: undefined }, chain).map((e) => e.id), status === "proposed" ? [] : ["fb-first"],
      "positive control: without the link the unacted answer would still be owed");
  }
});

test("W1-T17969 invariant: a later answer passes the same author check as a first one, and prose, a reaction or an unread first answer corrects nothing", async (t) => {
  const refused: Array<[string, EscalationIssueComment[], Partial<EscalationAnswerGateway>]> = [
    ["a public commenter", [owner(1, FIRST), { ...owner(2, LATER), authorLogin: "stranger", authorAssociation: "CONTRIBUTOR" }], {}],
    ["a bot", [owner(1, FIRST), { ...owner(2, LATER), authorType: "Bot" }], {}],
    ["an owner who is not on the operator list", [{ ...owner(1, FIRST), authorLogin: "listed" }, owner(2, LATER)], { operatorLogins: ["listed"] }],
    ["prose that names no option", [owner(1, FIRST), owner(2, "Thanks. I would retain-remedy only next year.")], {}],
    ["a reaction", [owner(1, FIRST)], { listReactions: () => [{ id: 5, content: "+1", authorLogin: "acme", authorType: "User" } as EscalationIssueReaction] }],
  ];
  for (const [label, comments, over] of refused) {
    const f = fixture(t, {});
    await f.read(comments, over);
    assert.deepEqual(f.corrections(), [], label);
  }
  const elsewhere = fixture(t, { submission_key: "console:x" });
  await elsewhere.read([owner(1, FIRST), owner(2, LATER)]);
  assert.deepEqual(elsewhere.corrections(), [], "a Console answer has no place in the comment order");
});

test("W1-T17969 criterion 3: a question's answer is settled only when the answer that replaced it is", async (t) => {
  const f = fixture(t, { status: "rejected" });
  assert.equal(readFeedbackSettlement(f.root, QUESTION)?.settled.id, "fb-first", "positive control: settled before the correction");
  put(f.root, "fb-later", { reply_to: "fb-first", corrects: "fb-first" });
  assert.equal(readFeedbackSettlement(f.root, QUESTION), undefined);
  put(f.root, "fb-later", { reply_to: "fb-first", corrects: "fb-first", status: "accepted" });
  assert.deepEqual(readFeedbackSettlement(f.root, QUESTION)?.replies.map((e) => e.id), ["fb-first", "fb-later"]);
});
