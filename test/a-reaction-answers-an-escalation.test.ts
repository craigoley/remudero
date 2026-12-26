// test/a-reaction-answers-an-escalation.test.ts — W1-T4676
//
// BEFORE THIS TASK: answering a needs-question escalation needed a TYPED comment
// (test/an-operator-reply-reaches-the-fix-rung.test.ts, W1-T4471) — a phone push notification
// took the operator straight to the issue, but nothing there could be answered with one tap. This
// suite proves the escalation issue's OWN `+1`/`-1` reaction now answers it too:
//   1. the repository owner's thumbs-up accepts the issue's own recommended option.
//   2. the repository owner's thumbs-down declines it, recorded distinctly.
//   3. the fleet's own acknowledgement reaction (posted back on the SAME issue once a reaction
//      answer lands) is never read back as a second answer — nor is anyone else's reaction.
//   4. a reaction that isn't a vote (`heart`, `rocket`, …) is skipped, exactly like a reply
//      naming no option — no NEW crash, no accepted answer.
//   5. idempotent per reaction id, degraded reads counted as `unreadable`, and the real `gh`
//      gateway's REST shape — the same disciplines W1-T4471 already proved for comments.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { operatorVerdictEvidence } from "../src/lib/sweep.js";
import { renderIssueBody, type Escalation, type OpenIssue } from "../src/lib/escalate.js";
import { appendLedger } from "#src/lib/ledger.js";
import { readLedgerLines } from "../src/lib/status.js";
import { fixedClock } from "../src/lib/clock.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import {
  ghEscalationAnswerGateway,
  isOwnerReaction,
  reactionAnswerText,
  readEscalationAnswers,
  type EscalationAnswerGateway,
  type EscalationIssueComment,
  type EscalationIssueReaction,
} from "../src/lib/escalation-answers.js";
import { ghShim, type GhShimRoute } from "./helpers/gh-shim.js";

const CLOCK_MS = Date.UTC(2026, 8, 29, 12, 0, 0);
const OWNER_LOGIN = "craigoley";
const FLEET_LOGIN = "remudero-fleet[bot]";

function tmpRoot(): string {
  return mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}reaction-answer-`));
}

function questionsStorePath(root: string): string {
  return join(root, "plan", "questions.ndjson");
}

function readQuestionsStore(root: string): Array<Record<string, unknown>> {
  const path = questionsStorePath(root);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

function escalation(over: Partial<Escalation> = {}): Escalation {
  return {
    class: "BLOCKED",
    taskId: "W1-T9501",
    summary: "two strikes exhausted",
    detail: "the diagnose-armed retry still failed CI.",
    options: [
      { label: "retry", detail: "resume the run with a fresh worker" },
      { label: "abandon", detail: "drop the task and re-plan" },
    ],
    recommendation: "retry",
    ...over,
  };
}

function ownerReaction(id: number, content: string): EscalationIssueReaction {
  return { id, content, authorLogin: OWNER_LOGIN, authorType: "User" };
}

function fleetReaction(id: number, content: string): EscalationIssueReaction {
  return { id, content, authorLogin: FLEET_LOGIN, authorType: "Bot" };
}

/** A fake {@link EscalationAnswerGateway} whose `listOpen` returns one fixed issue, whose
 *  `listReactions` is scripted per test, and which records every acknowledgement call. */
function fakeGateway(
  issue: OpenIssue,
  reactions: EscalationIssueReaction[],
): EscalationAnswerGateway & { reactedOnIssue: number[] } {
  const reactedOnIssue: number[] = [];
  return {
    reactedOnIssue,
    ownerLogin: OWNER_LOGIN,
    listOpen: () => [issue],
    listComments: () => [],
    listReactions: () => reactions,
    reactPlusOne: () => assert.fail("a reaction answer never reacts to a comment"),
    acknowledgeIssueReaction: (issueNumber) => {
      reactedOnIssue.push(issueNumber);
    },
  };
}

// ── 1: the owner's thumbs-up accepts the recommended option ───────────────────────────────────

test("W1-T4676: the owner's thumbs-up accepts the recommended option", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: 1001, url: "https://github.com/craigoley/remudero/issues/1001", body: renderIssueBody(e) };
  const gateway = fakeGateway(issue, [ownerReaction(5001, "+1")]);

  const result = await readEscalationAnswers(root, "RUN-1", gateway, { ledgerPath }, fixedClock(CLOCK_MS));
  assert.deepEqual(result, { accepted: 1, ignored: 0, unreadable: 0 });

  const stored = readQuestionsStore(root);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].task, e.taskId);
  assert.equal(stored[0].answer, "retry", "the recommended option's own label is recorded");
  assert.equal(stored[0].origin, "issue#1001:reaction:5001");
  assert.equal(stored[0].ts, fixedClock(CLOCK_MS).iso(), "the answer is stamped through the injected Clock");

  // Acknowledged with a reaction on the SAME issue, never a posted comment or a comment reaction.
  assert.deepEqual(gateway.reactedOnIssue, [1001]);

  // The fix rung's OWN read (lib/sweep.ts) sees it.
  const evidence = operatorVerdictEvidence(e.taskId, [], readQuestionsStore(root));
  assert.ok(evidence, "operatorVerdictEvidence must produce steering evidence from the recorded answer");
  assert.equal(evidence!.constraint, "retry");

  // Idempotent per reaction id — a re-poll of the same reaction creates nothing new.
  const second = await readEscalationAnswers(root, "RUN-2", gateway, { ledgerPath }, fixedClock(CLOCK_MS));
  assert.equal(second.accepted, 0);
  assert.equal(readQuestionsStore(root).length, 1);
});

// ── 2: the owner's thumbs-down declines it, recorded distinctly ───────────────────────────────

test("W1-T4676: the owner's thumbs-down declines the recommended option", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: 1002, url: "u1002", body: renderIssueBody(e) };
  const gateway = fakeGateway(issue, [ownerReaction(5002, "-1")]);

  const result = await readEscalationAnswers(root, "RUN-1", gateway, { ledgerPath });
  assert.deepEqual(result, { accepted: 1, ignored: 0, unreadable: 0 });

  const stored = readQuestionsStore(root);
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].answer, "retry", "a decline is never recorded as if it were an accept");
  assert.match(stored[0].answer as string, /retry/, "the declined option is still named, for context");
  assert.match(stored[0].answer as string, /no/i, "a decline reads unambiguously as a refusal");
  assert.equal(stored[0].origin, "issue#1002:reaction:5002");

  // The fix rung reads a decline as its own distinct constraint, never the accepted label.
  const evidence = operatorVerdictEvidence(e.taskId, [], stored);
  assert.ok(evidence);
  assert.notEqual(evidence!.constraint, "retry");
});

// ── 3: the fleet's own reaction (and anyone else's) is never read as an answer ─────────────────

test("W1-T4676: the fleet's own reaction is never read as an answer", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: 1003, url: "u1003", body: renderIssueBody(e) };
  // The owner's own +1 sits alongside the fleet's own acknowledgement +1 (posted back on this
  // SAME issue once an earlier reaction answer landed) and a third party's +1 — only the owner's
  // counts.
  const gateway = fakeGateway(issue, [
    ownerReaction(5003, "+1"),
    fleetReaction(5004, "+1"),
    { id: 5005, content: "+1", authorLogin: "rando", authorType: "User" },
  ]);

  const result = await readEscalationAnswers(root, "RUN-1", gateway, { ledgerPath });
  assert.deepEqual(result, { accepted: 1, ignored: 0, unreadable: 0 }, "exactly the owner's reaction is accepted");

  const stored = readQuestionsStore(root);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].origin, "issue#1003:reaction:5003", "only the owner's own reaction id is ever recorded");

  // Re-polling with the SAME table (the fleet's ack and the third party's +1 persist on GitHub
  // forever) still lands nothing new — neither is EVER read as an answer, not just skipped once.
  const second = await readEscalationAnswers(root, "RUN-2", gateway, { ledgerPath });
  assert.deepEqual(second, { accepted: 0, ignored: 0, unreadable: 0 });
  assert.equal(readQuestionsStore(root).length, 1);

  // A bot posting under the OWNER's own login is refused too — the same defense-in-depth as the
  // comment reader (G-6 excludes automation, not just a login mismatch).
  const botUnderOwnerLogin: EscalationIssueReaction = { id: 5006, content: "+1", authorLogin: OWNER_LOGIN, authorType: "Bot" };
  const root2 = tmpRoot();
  const gateway2 = fakeGateway({ ...issue, number: 1004 }, [botUnderOwnerLogin]);
  const result2 = await readEscalationAnswers(root2, "RUN-1", gateway2, { ledgerPath: join(root2, "state", "ledger.ndjson") });
  assert.deepEqual(result2, { accepted: 0, ignored: 0, unreadable: 0 });
  assert.deepEqual(readQuestionsStore(root2), []);

  // Direct unit coverage of the predicate itself.
  assert.equal(isOwnerReaction(ownerReaction(1, "+1"), OWNER_LOGIN), true);
  assert.equal(isOwnerReaction(fleetReaction(2, "+1"), OWNER_LOGIN), false);
  assert.equal(isOwnerReaction(botUnderOwnerLogin, OWNER_LOGIN), false, "a bot under the owner's own login is still refused");
  assert.equal(isOwnerReaction({ id: 3, content: "+1", authorLogin: "CraigOley", authorType: "User" }, OWNER_LOGIN), true, "case-insensitive");
});

// ── 4: a non-vote reaction is skipped, like a reply naming no option ───────────────────────────

test("W1-T4676: a reaction that isn't a vote is skipped and records nothing", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: 1005, url: "u1005", body: renderIssueBody(e) };
  const gateway = fakeGateway(issue, [ownerReaction(5007, "heart")]);

  const result = await readEscalationAnswers(root, "RUN-1", gateway, { ledgerPath });
  assert.deepEqual(result, { accepted: 0, ignored: 0, unreadable: 0 });
  assert.deepEqual(readQuestionsStore(root), []);
  assert.deepEqual(gateway.reactedOnIssue, []);

  // Direct unit coverage: only +1/-1 ever produce recorded text; anything else, or an issue with
  // no recoverable recommendation, is `undefined`.
  assert.equal(reactionAnswerText("heart", issue.body ?? ""), undefined);
  assert.equal(reactionAnswerText("+1", "no recommendation heading in this body"), undefined);
  assert.equal(reactionAnswerText("+1", issue.body ?? ""), "retry");
  assert.match(reactionAnswerText("-1", issue.body ?? "") ?? "", /retry/);
});

// ── 5: a gateway with no reaction surface at all reads zero reactions, never crashes ───────────

test("W1-T4676: a gateway that omits listReactions/ownerLogin reads zero issue-level reactions", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: 1006, url: "u1006", body: renderIssueBody(e) };
  const legacyGateway: EscalationAnswerGateway = {
    listOpen: () => [issue],
    listComments: () => [],
    reactPlusOne: () => assert.fail("never reached"),
  };
  assert.deepEqual(await readEscalationAnswers(root, "RUN-1", legacyGateway, { ledgerPath }), { accepted: 0, ignored: 0, unreadable: 0 });
  assert.deepEqual(readQuestionsStore(root), []);
});

// ── the degraded read: a failed reaction list is counted, never mistaken for "nothing new" ─────

test("W1-T4676: an unreadable reaction list is counted as unreadable and the issue's comments still land", async () => {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: 1007, url: "u1007", body: renderIssueBody(e) };
  const gateway: EscalationAnswerGateway = {
    ownerLogin: OWNER_LOGIN,
    listOpen: () => [issue],
    listComments: () => [{ id: 6001, body: "retry", authorLogin: OWNER_LOGIN, authorAssociation: "OWNER", authorType: "User" }],
    listReactions: () => {
      throw new Error("gh api: HTTP 502");
    },
    reactPlusOne: () => {},
  };
  const result = await readEscalationAnswers(root, "RUN-1", gateway, { ledgerPath });
  assert.deepEqual(result, { accepted: 1, ignored: 0, unreadable: 1 });
  assert.deepEqual(readQuestionsStore(root).map((r) => r.origin), ["issue#1007:comment:6001"]);
});

// ── W1-T16077: a +1 after the first legacy reaction answer may be the old reader's own ─────────
// The fleet posted that acknowledgement under a human-looking login, so these fixtures use the
// owner's and an admin's own logins, never a bot's.

const ADMIN_LOGIN = "cao825";
const ANCHOR_TS = "2026-09-29T10:00:00.500Z";
const ANCHOR_SECOND = "2026-09-29T10:00:00Z";
const BEFORE_ANCHOR = "2026-09-29T09:59:59Z";
const AFTER_ANCHOR = "2026-09-29T10:05:00Z";
const UNATTRIBUTED = "fleet-acknowledgement-unattributed";

function vote(id: number, authorLogin: string, content: string, createdAt: string): EscalationIssueReaction {
  return { id, content, authorLogin, authorType: "User", createdAt };
}

/** An issue whose first answer the old reader recorded from reaction 1, plus the reads and writes a pass makes. */
function answeredIssue(number: number, reactions: EscalationIssueReaction[], comments: EscalationIssueComment[] = []) {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const url = `https://github.com/craigoley/remudero/issues/${number}`;
  const issue: OpenIssue = { number, url, body: renderIssueBody(escalation()) };
  const seed = `issue#${number}:reaction:1`;
  mkdirSync(join(root, "plan"), { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(ledgerPath, "");
  writeFileSync(questionsStorePath(root), `${JSON.stringify({ ts: ANCHOR_TS, task: "W1-T9501", answer: "retry", origin: seed })}\n`);
  const permissionReads: string[] = [];
  const alarms: string[] = [];
  const commentAcks: number[] = [];
  const gateway = {
    ...fakeGateway(issue, reactions),
    listComments: () => comments,
    reactPlusOne: (id: number) => { commentAcks.push(id); },
    isRepoAdmin: async (login: string) => { permissionReads.push(login); return true; },
    refusalIssues: {
      listOpen: () => [],
      create: (title: string) => { alarms.push(title); return "https://github.com/craigoley/remudero/issues/9999"; },
    },
  };
  return {
    ledgerPath, permissionReads, alarms, commentAcks, seed,
    reactedOnIssue: gateway.reactedOnIssue,
    pass: () => readEscalationAnswers(root, "RUN-1", gateway, { ledgerPath }, fixedClock(CLOCK_MS)),
    landed: () => readQuestionsStore(root).map((r) => r.origin).filter((origin) => origin !== seed),
    stored: () => readQuestionsStore(root),
    rows: (step: string) => (existsSync(ledgerPath) ? readLedgerLines(ledgerPath) : []).filter((r) => r.step === step),
  };
}

const excluded = (f: ReturnType<typeof answeredIssue>) =>
  f.rows("escalation_answer.ignored").map((r) => [r.origin, r.author_login, r.reason]);

test("a post-answer owner +1 is refused as an unattributed fleet acknowledgement and ledgered once", async () => {
  const f = answeredIssue(1101, [vote(2, OWNER_LOGIN, "+1", AFTER_ANCHOR)]);
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  await f.pass();
  await f.pass();
  assert.deepEqual(f.landed(), []);
  assert.deepEqual(f.reactedOnIssue, []);
  assert.deepEqual(excluded(f), [["issue#1101:reaction:2", OWNER_LOGIN, UNATTRIBUTED]]);

  // A restarted process learns the origin from the ledger history and writes no second row.
  const restarted = answeredIssue(1102, [vote(2, OWNER_LOGIN, "+1", AFTER_ANCHOR)]);
  appendLedger(restarted.ledgerPath, { step: "escalation_answer.ignored", run_id: "EARLIER", task_id: "W1-T9501",
    origin: "issue#1102:reaction:2", reason: UNATTRIBUTED });
  assert.equal((await restarted.pass()).ignored, 1);
  assert.equal(restarted.rows("escalation_answer.ignored").length, 1);
});

test("a post-answer admin +1 lands no answer on either path", async () => {
  // The admin login takes the repository-admin path; the owner login, also an admin, takes the owner path.
  // Control: before the anchor the same two logins do land here, so both paths are open in this fixture.
  const open = answeredIssue(1108, [vote(2, ADMIN_LOGIN, "+1", BEFORE_ANCHOR), vote(3, OWNER_LOGIN, "+1", BEFORE_ANCHOR)]);
  await open.pass();
  assert.deepEqual(open.rows("panel.question_answered").map((r) => [r.author_login, r.authority]),
    [[ADMIN_LOGIN, "repository-admin"], [OWNER_LOGIN, "repository-owner"]]);

  const f = answeredIssue(1103, [vote(2, ADMIN_LOGIN, "+1", AFTER_ANCHOR), vote(3, OWNER_LOGIN, "+1", ANCHOR_SECOND)]);
  assert.equal((await f.pass()).accepted, 0);
  assert.deepEqual(f.landed(), []);
  assert.deepEqual(f.rows("panel.question_answered"), []);
  assert.deepEqual(f.permissionReads, [], "no permission read can turn the vote into admin authority");
});

test("a post-answer owner -1 still lands as a decline", async () => {
  const f = answeredIssue(1104, [vote(2, OWNER_LOGIN, "+1", AFTER_ANCHOR), vote(3, OWNER_LOGIN, "-1", AFTER_ANCHOR)]);
  assert.equal((await f.pass()).accepted, 1);
  assert.deepEqual(f.stored().slice(1).map((r) => [r.origin, r.answer]), [["issue#1104:reaction:3", 'no — declining "retry"']]);
  assert.deepEqual(excluded(f), [["issue#1104:reaction:2", OWNER_LOGIN, UNATTRIBUTED]]);
});

test("an excluded fleet acknowledgement raises no refusal alarm", async () => {
  // Three refused comments from one login raise the alarm; three excluded reactions must not.
  const f = answeredIssue(1105, [2, 3, 4].map((id) => vote(id, OWNER_LOGIN, "+1", AFTER_ANCHOR)));
  await f.pass();
  await f.pass();
  assert.deepEqual(excluded(f).map((row) => row[2]), [UNATTRIBUTED, UNATTRIBUTED, UNATTRIBUTED]);
  assert.deepEqual(f.alarms, []);
  assert.deepEqual(f.rows("escalation_answer.refusal_alarm"), []);
});

test("a pre-anchor owner +1 and admin +1 land exactly as before the rule", async () => {
  const f = answeredIssue(1106, [
    // The recorded answer's own reaction shares the floored anchor second: known, never excluded.
    vote(1, OWNER_LOGIN, "+1", ANCHOR_SECOND),
    vote(2, OWNER_LOGIN, "+1", BEFORE_ANCHOR),
    vote(3, ADMIN_LOGIN, "+1", BEFORE_ANCHOR),
    vote(4, ADMIN_LOGIN, "-1", AFTER_ANCHOR),
    { id: 5, content: "+1", authorLogin: OWNER_LOGIN, authorType: "User" },
  ]);
  assert.equal((await f.pass()).accepted, 3);
  assert.deepEqual(f.rows("panel.question_answered").map((r) => [r.origin, r.authority, r.answer]), [
    ["issue#1106:reaction:2", "repository-owner", "retry"],
    ["issue#1106:reaction:3", "repository-admin", "retry"],
    ["issue#1106:reaction:4", "repository-admin", 'no — declining "retry"'],
  ]);
  assert.deepEqual(excluded(f), [["issue#1106:reaction:5", OWNER_LOGIN, UNATTRIBUTED]], "a time that cannot be read is not before");
});

test("a comment answer keeps its origin, authority and ledger row under the reaction rule", async () => {
  const f = answeredIssue(1107, [vote(2, OWNER_LOGIN, "+1", AFTER_ANCHOR)],
    [{ id: 6002, body: "abandon", authorLogin: OWNER_LOGIN, authorAssociation: "OWNER", authorType: "User" }]);
  assert.equal((await f.pass()).accepted, 1);
  assert.deepEqual(
    f.rows("panel.question_answered").map((r) => [r.origin, r.authority, r.answer, r.author_login, r.bare_option]),
    [["issue#1107:comment:6002", "repository-owner", "abandon", OWNER_LOGIN, true]],
  );
  assert.deepEqual(f.commentAcks, [6002]);
  assert.deepEqual(excluded(f), [["issue#1107:reaction:2", OWNER_LOGIN, UNATTRIBUTED]]);
});

// ── the real `gh` gateway (a PATH shim, never the network) ─────────────────────────────────────

async function withShim<T>(routes: GhShimRoute[], fn: (calls: () => string[]) => T | Promise<T>): Promise<T> {
  const shim = ghShim(routes, { kind: "reaction-answer-gh" });
  const oldPath = process.env.PATH;
  process.env.PATH = `${shim.dir}:${oldPath ?? ""}`;
  try {
    return await fn(() => shim.calls());
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("W1-T4676: ghEscalationAnswerGateway reads issue reactions over REST and acknowledges with eyes on the issue", async () => {
  const reactions = JSON.stringify([
    { id: 7001, content: "+1", user: { login: "craigoley", type: "User" } },
    { id: 7002, user: null },
  ]);
  await withShim([{ when: "issues/31/reactions", stdout: reactions }], async (calls) => {
    const gateway = ghEscalationAnswerGateway("o", "r");
    assert.equal(gateway.ownerLogin, "o");
    assert.deepEqual(await gateway.listReactions!(31), [
      { id: 7001, content: "+1", authorLogin: "craigoley", authorType: "User" },
      { id: 7002, content: "", authorLogin: "", authorType: "User" },
    ]);
    gateway.acknowledgeIssueReaction!(31);
    assert.ok(calls().some((c) => c.includes("repos/o/r/issues/31/reactions") && c.includes("content=eyes")));
    assert.ok(!calls().some((c) => c.includes("body=")), "never posts a comment");
    assert.ok(
      !calls().some((c) => c.includes("issues/comments/") && c.includes("content=+1")),
      "an issue-level acknowledgement never reacts to a comment",
    );
  });
});

test("W1-T4676: ghEscalationAnswerGateway refuses a reactions page that is not a JSON array", async () => {
  await withShim([{ when: "issues/32/reactions", stdout: JSON.stringify({ message: "Not Found" }) }], async () => {
    await assert.rejects(async () => ghEscalationAnswerGateway("o", "r").listReactions!(32), /expected a JSON array page/);
  });
});
