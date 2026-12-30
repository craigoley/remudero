import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { renderIssueBody } from "#src/lib/escalate.js";
import { answerTextFor, readEscalationAnswers } from "#src/lib/escalation-answers.js";
import { readLedgerLines } from "#src/lib/status.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const issueBody = renderIssueBody({
  class: "BLOCKED", taskId: "W1-T13389", summary: "choose a remedy", detail: "operator decision needed",
  options: [
    { label: "retry", detail: "retry now" },
    { label: "keep waiting", detail: "wait" },
    { label: "keep waiting longer", detail: "wait longer" },
  ],
  recommendation: "keep waiting",
});

test("W1-T13389 criterion 1: an exact multi-word label ignores case and trailing punctuation and is ledgered bare", async (t) => {
  const root = ownedFixtureDir(t, "multi-word-bare").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const replies = ["keep waiting", "KEEP WAITING!", "  Keep Waiting.,:;  ", "keep waiting longer"];
  await readEscalationAnswers(root, "RUN", {
    listOpen: () => [{ number: 1, url: "https://github.com/acme/repo/issues/1", body: issueBody }],
    listComments: () => replies.map((body, id) => ({
      id, body, authorLogin: "operator", authorAssociation: "OWNER", authorType: "User",
    })),
    reactPlusOne: () => {},
  }, { ledgerPath });
  assert.deepEqual(readLedgerLines(ledgerPath).filter((r) => r.step === "panel.question_answered")
    .map((r) => [r.answer, r.bare_option]),
  [["keep waiting", true], ["keep waiting", true], ["keep waiting", true], ["keep waiting longer", true]]);
});

test("W1-T13389 criterion 2: leading multi-word labels select the longest match and added text is qualified", async (t) => {
  const root = ownedFixtureDir(t, "multi-word-qualified").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const replies = ["KEEP WAITING, until tomorrow", "keep waiting longer: until Friday", "keep waiting longest"];
  await readEscalationAnswers(root, "RUN", {
    listOpen: () => [{ number: 1, url: "https://github.com/acme/repo/issues/1", body: issueBody }],
    listComments: () => replies.map((body, id) => ({
      id, body, authorLogin: "operator", authorAssociation: "OWNER", authorType: "User",
    })),
    reactPlusOne: () => {},
  }, { ledgerPath });
  assert.deepEqual(readLedgerLines(ledgerPath).filter((r) => r.step === "panel.question_answered")
    .map((r) => [r.answer, r.bare_option]),
  [["keep waiting", false], ["keep waiting longer", false], ["keep waiting", false]]);
});

test("W1-T13389 criterion 3: later and quoted labels stay verbatim and a single-word label must be first", () => {
  for (const reply of [
    "I would keep waiting", "please retry", "> keep waiting", "Here is the issue:\n> keep waiting",
    '"keep waiting"', "keep waitingroom", "retrying tomorrow",
  ]) assert.equal(answerTextFor(reply, issueBody), reply);
  assert.equal(answerTextFor("RETRY, when ready", issueBody), "retry");
  assert.equal(answerTextFor("  no choice yet  ", issueBody), "no choice yet");
});
