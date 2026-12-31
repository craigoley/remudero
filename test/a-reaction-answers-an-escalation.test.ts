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
import { test, type TestContext } from "node:test";
import { createEscalationTriageHistoryReader, operatorVerdictEvidence } from "#src/lib/sweep.js";
import { renderIssueBody, type Escalation, type OpenIssue } from "../src/lib/escalate.js";
import { readLedgerLines } from "../src/lib/status.js";
import { fixedClock } from "../src/lib/clock.js";
import { RMD_TMP_PREFIX } from "../src/lib/tmp.js";
import {
  ESCALATION_ANSWER_HISTORY_SLICE,
  ghEscalationAnswerGateway,
  isOwnerReaction,
  reactionAnswerText,
  readEscalationAnswers,
  type EscalationAnswerGateway,
  type EscalationIssueReaction,
} from "#src/lib/escalation-answers.js";
import { ghShim, type GhShimRoute } from "./helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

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

// ── W1-T19176: a post-answer +1 may be the fleet's own acknowledgement, under a human login ────

const ANSWERED_AT = "2026-09-29T11:00:00.000Z";
const BEFORE_ANSWER = "2026-09-29T10:00:00Z";
const AFTER_ANSWER = "2026-09-29T11:30:00Z";
const ADMIN_LOGIN = "cao825";
const UNATTRIBUTED = "fleet-acknowledgement-unattributed";

function humanReaction(id: number, authorLogin: string, content: string, createdAt: string): EscalationIssueReaction {
  return { id, content, authorLogin, authorType: "User", createdAt };
}

/** A store already holding one reaction answer from before the eyes acknowledgement: the anchor. */
function anchoredFixture(issueNumber: number, reactions: EscalationIssueReaction[]) {
  const root = tmpRoot();
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const e = escalation();
  const issue: OpenIssue = { number: issueNumber, url: `u${issueNumber}`, body: renderIssueBody(e) };
  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(questionsStorePath(root), `${JSON.stringify({
    ts: ANSWERED_AT, task: e.taskId, answer: "retry", origin: `issue#${issueNumber}:reaction:1`,
  })}\n`);
  const permissionReads: string[] = [];
  const gateway: EscalationAnswerGateway = {
    ...fakeGateway(issue, reactions),
    isRepoAdmin: (login) => {
      permissionReads.push(login);
      return Promise.resolve(login === ADMIN_LOGIN);
    },
  };
  return {
    gateway, permissionReads, ledgerPath, issue,
    pass: () => readEscalationAnswers(root, "RUN", gateway, { ledgerPath }, fixedClock(CLOCK_MS)),
    landed: () => readQuestionsStore(root).slice(1),
    rows: (step: string) => readLedgerLines(ledgerPath).filter((row) => row.step === step),
  };
}

test("W1-T19176 criterion 1: a post-answer owner +1 is refused as an unattributed fleet acknowledgement and ledgered once", async () => {
  const f = anchoredFixture(1101, [humanReaction(11, OWNER_LOGIN, "+1", AFTER_ANSWER)]);

  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });

  assert.deepEqual(f.landed(), []);
  assert.deepEqual(
    f.rows("escalation_answer.ignored").map((r) => [r.origin, r.reason, r.author_login]),
    [["issue#1101:reaction:11", UNATTRIBUTED, OWNER_LOGIN]],
  );

  // A configured operator list that names the owner changes nothing, whatever the login's case.
  const listed = anchoredFixture(1107, [humanReaction(71, "CraigOley", "+1", AFTER_ANSWER)]);
  Object.assign(listed.gateway, { operatorLogins: [OWNER_LOGIN] });
  assert.deepEqual(await listed.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  assert.deepEqual(await listed.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  assert.deepEqual(listed.landed(), []);
  assert.deepEqual(listed.rows("escalation_answer.ignored").map((r) => r.reason), [UNATTRIBUTED]);
});

test("W1-T19176 criterion 2: a post-answer admin +1 lands no answer on either path", async () => {
  const f = anchoredFixture(1102, [
    humanReaction(21, ADMIN_LOGIN, "+1", AFTER_ANSWER),
    // The anchor's own second, as the old writer's acknowledgement could be stamped.
    humanReaction(22, OWNER_LOGIN, "+1", "2026-09-29T11:00:00Z"),
  ]);

  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });

  assert.deepEqual(f.landed(), []);
  assert.deepEqual(f.rows("panel.question_answered"), []);
  assert.deepEqual(f.permissionReads, [], "no permission read can grant the admin vote authority");
  assert.deepEqual(f.rows("escalation_answer.ignored").map((r) => r.origin), ["issue#1102:reaction:22"]);
});

test("W1-T19176 criterion 3: a post-answer owner -1 still lands as a decline", async () => {
  const f = anchoredFixture(1103, [
    humanReaction(31, OWNER_LOGIN, "+1", AFTER_ANSWER),
    humanReaction(32, OWNER_LOGIN, "-1", AFTER_ANSWER),
  ]);

  assert.deepEqual(await f.pass(), { accepted: 1, ignored: 1, unreadable: 0 });

  assert.deepEqual(f.landed().map((r) => [r.origin, r.answer]), [["issue#1103:reaction:32", 'no — declining "retry"']]);
  assert.deepEqual(f.rows("panel.question_answered").map((r) => r.authority), ["repository-owner"]);
});

test("W1-T19176 criterion 4: an excluded fleet acknowledgement raises no refusal alarm", async () => {
  // Three distinct origins is the alarm threshold for a refusal the fold counts.
  const f = anchoredFixture(1104, [41, 42, 43].map((id) => humanReaction(id, OWNER_LOGIN, "+1", AFTER_ANSWER)));
  const raised: string[] = [];
  Object.assign(f.gateway, { refusalIssues: {
    listOpen: () => [],
    create: (title: string) => {
      raised.push(title);
      return "https://github.com/craigoley/remudero/issues/9999";
    },
  } });

  await f.pass();
  await f.pass();

  assert.deepEqual(f.rows("escalation_answer.ignored").map((r) => r.reason), [UNATTRIBUTED, UNATTRIBUTED, UNATTRIBUTED]);
  assert.deepEqual(f.rows("escalation_answer.refusal_alarm"), []);
  assert.deepEqual(raised, []);
});

test("W1-T19176 criterion 5: a pre-anchor owner +1 and admin +1 land exactly as before the rule", async () => {
  const f = anchoredFixture(1105, [
    humanReaction(51, OWNER_LOGIN, "+1", BEFORE_ANSWER),
    humanReaction(52, ADMIN_LOGIN, "+1", BEFORE_ANSWER),
    humanReaction(53, ADMIN_LOGIN, "-1", AFTER_ANSWER),
    humanReaction(54, OWNER_LOGIN, "+1", AFTER_ANSWER),
  ]);

  assert.deepEqual(await f.pass(), { accepted: 3, ignored: 1, unreadable: 0 });

  assert.deepEqual(f.landed().map((r) => [r.origin, r.answer, r.reaction_acknowledgement]), [
    ["issue#1105:reaction:51", "retry", "eyes"],
    ["issue#1105:reaction:52", "retry", "eyes"],
    ["issue#1105:reaction:53", 'no — declining "retry"', "eyes"],
  ]);
  assert.deepEqual(f.rows("panel.question_answered").map((r) => r.authority), [
    "repository-owner", "repository-admin", "repository-admin",
  ]);
});

test("W1-T19176 criterion 6: a comment answer keeps its origin, authority and ledger row under the reaction rule", async () => {
  const f = anchoredFixture(1106, [humanReaction(61, OWNER_LOGIN, "+1", AFTER_ANSWER)]);
  const acknowledged: number[] = [];
  f.gateway.listComments = () => [{ id: 62, body: "abandon", authorLogin: OWNER_LOGIN, authorAssociation: "OWNER", authorType: "User" }];
  f.gateway.reactPlusOne = (commentId) => { acknowledged.push(commentId); };

  assert.deepEqual(await f.pass(), { accepted: 1, ignored: 1, unreadable: 0 });

  assert.deepEqual(f.landed().map((r) => [r.origin, r.answer]), [["issue#1106:comment:62", "abandon"]]);
  assert.deepEqual(
    f.rows("panel.question_answered").map((r) => [r.origin, r.authority, r.author_login, r.bare_option]),
    [["issue#1106:comment:62", "repository-owner", OWNER_LOGIN, true]],
  );
  assert.deepEqual(acknowledged, [62], "the comment is still acknowledged with +1");
});

test("W1-T19176 criterion 7: a post-answer +1 from a configured operator lands no answer", async () => {
  const operators = [OWNER_LOGIN, ADMIN_LOGIN, "second-operator"];
  const f = anchoredFixture(1108, [
    humanReaction(81, ADMIN_LOGIN, "+1", AFTER_ANSWER),
    humanReaction(82, "Second-Operator", "+1", AFTER_ANSWER),
  ]);
  Object.assign(f.gateway, { operatorLogins: operators });
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 2, unreadable: 0 });
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 2, unreadable: 0 });
  assert.deepEqual(f.landed(), []);
  assert.deepEqual(f.rows("panel.question_answered"), []);
  assert.deepEqual(f.rows("escalation_answer.ignored").map((r) => [r.origin, r.reason]), [
    ["issue#1108:reaction:81", UNATTRIBUTED], ["issue#1108:reaction:82", UNATTRIBUTED],
  ]);

  // The same operators' votes from before the anchor, and a decline at any time, answer as they did.
  const kept = anchoredFixture(1109, [
    humanReaction(91, ADMIN_LOGIN, "+1", BEFORE_ANSWER),
    humanReaction(92, "second-operator", "-1", AFTER_ANSWER),
  ]);
  Object.assign(kept.gateway, { operatorLogins: operators });
  assert.deepEqual(await kept.pass(), { accepted: 2, ignored: 0, unreadable: 0 });
  assert.deepEqual(kept.rows("panel.question_answered").map((r) => r.authority), ["configured-operator", "configured-operator"]);
});

function adminRefusalFixture(t: TestContext, reactions = [humanReaction(101, "reader", "+1", BEFORE_ANSWER)]) {
  const root = ownedFixtureDir(t, "admin-reaction-refusal").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const issue: OpenIssue = { number: 1201, url: "https://github.com/craigoley/remudero/issues/1201", body: renderIssueBody(escalation()) };
  const permissionReads: string[] = [];
  const gateway = Object.assign(fakeGateway(issue, reactions), {
    isRepoAdmin: async (login: string) => { permissionReads.push(login); return false; },
  });
  return {
    root, ledgerPath, issue, gateway, permissionReads, reactions,
    pass: () => readEscalationAnswers(root, "RUN", gateway, { ledgerPath }, fixedClock(CLOCK_MS)),
    rows: () => readLedgerLines(ledgerPath),
  };
}

test("W1-T19684 criterion 1: a refused admin-path reaction is ledgered once per origin as reaction-not-admin", async t => {
  const f = adminRefusalFixture(t);
  const reads: string[] = [];
  const production = ghEscalationAnswerGateway(OWNER_LOGIN, "remudero", async ([verb, path]) => {
    assert.equal(verb, "api");
    reads.push(path!);
    if (path === `repos/${OWNER_LOGIN}/remudero/issues/1201/reactions?per_page=100`) {
      return JSON.stringify([101, 102].map((id, index) => ({
        id, content: index === 0 ? "+1" : "-1", user: { login: "reader", type: "User" }, created_at: BEFORE_ANSWER,
      })));
    }
    assert.equal(path, `repos/${OWNER_LOGIN}/remudero/collaborators/reader/permission`);
    return JSON.stringify({ permission: "read" });
  });
  Object.assign(f.gateway, { listReactions: production.listReactions, isRepoAdmin: production.isRepoAdmin });

  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 2, unreadable: 0 });
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 2, unreadable: 0 });
  const rows = f.rows();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => [row.origin, row.reason]), [
    ["issue#1201:reaction:101", "reaction-not-admin"], ["issue#1201:reaction:102", "reaction-not-admin"],
  ]);
  for (const row of rows) {
    assert.equal(row.step, "escalation_answer.ignored");
    assert.equal(row.run_id, "RUN");
    assert.equal(row.task_id, escalation().taskId);
    assert.equal(row.author_login, "reader");
    assert.equal(row.author_type, "User");
    assert.equal(row.issue_url, f.issue.url);
    assert.equal(typeof row.pass_id, "string");
  }
  assert.equal(reads.filter(path => path.endsWith("/permission")).length, 1, "the existing gateway cache still owns permission reads");
});

test("W1-T19684 criterion 2: a refused admin-path reaction is counted in ignored on every pass", async t => {
  const f = adminRefusalFixture(t);
  f.gateway.listComments = () => [{ id: 201, body: "retry", authorLogin: "reader", authorType: "User", authorAssociation: "MEMBER" }];
  for (let pass = 0; pass < 3; pass++) {
    assert.deepEqual(await f.pass(), { accepted: 0, ignored: 2, unreadable: 0 }, "both refused channels count on every pass");
  }
  assert.deepEqual(f.rows().map(row => row.reason), ["not-owner", "reaction-not-admin", "not-owner", "not-owner"]);
});

test("W1-T19684 criterion 3: a refused admin-path reaction still lands no answer and gets no eyes acknowledgement", async t => {
  const f = adminRefusalFixture(t, [humanReaction(101, "reader", "+1", BEFORE_ANSWER), humanReaction(102, "reader", "-1", BEFORE_ANSWER)]);
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 2, unreadable: 0 });
  assert.deepEqual(readQuestionsStore(f.root), []);
  assert.deepEqual(f.gateway.reactedOnIssue, []);
  assert.deepEqual(f.rows().map(row => [row.step, row.reason, row.authority]), [
    ["escalation_answer.ignored", "reaction-not-admin", undefined], ["escalation_answer.ignored", "reaction-not-admin", undefined],
  ]);
});

test("W1-T19684 criterion 4: an admin-read-accepted +1 still lands as repository-admin with eyes", async t => {
  const f = adminRefusalFixture(t, [humanReaction(101, "reader", "+1", BEFORE_ANSWER), humanReaction(102, ADMIN_LOGIN, "+1", BEFORE_ANSWER)]);
  f.gateway.isRepoAdmin = async login => login === ADMIN_LOGIN;
  assert.deepEqual(await f.pass(), { accepted: 1, ignored: 1, unreadable: 0 });
  assert.deepEqual(f.rows().map(row => [row.step, row.origin, row.reason, row.authority]), [
    ["escalation_answer.ignored", "issue#1201:reaction:101", "reaction-not-admin", undefined],
    ["panel.question_answered", "issue#1201:reaction:102", undefined, "repository-admin"],
  ]);
  assert.deepEqual(readQuestionsStore(f.root).map(row => [row.origin, row.answer, row.reaction_acknowledgement]), [
    ["issue#1201:reaction:102", "retry", "eyes"],
  ]);
  assert.deepEqual(f.gateway.reactedOnIssue, [1201]);
  assert.equal((await f.pass()).accepted, 0);
  assert.deepEqual(f.gateway.reactedOnIssue, [1201]);
});

test("W1-T19684 criterion 5: a reaction-not-admin row raises no alarm and no unreadable alarm when the needs-human read fails", async t => {
  const f = adminRefusalFixture(t, [101, 102, 103].map(id => humanReaction(id, "reader", "+1", BEFORE_ANSWER)));
  const alarmReads: string[] = [];
  let raised = 0;
  Object.assign(f.gateway, { refusalIssues: {
    listOpen: async (label: string) => { alarmReads.push(label); throw new Error("needs-human unavailable"); },
    create: async () => { raised++; return "https://github.com/craigoley/remudero/issues/9999"; },
  } });
  for (let pass = 0; pass < 3; pass++) assert.deepEqual(await f.pass(), { accepted: 0, ignored: 3, unreadable: 0 });
  assert.equal(f.rows().length, 3);
  assert.ok(f.rows().every(row => row.step === "escalation_answer.ignored" && row.reason === "reaction-not-admin"));
  assert.deepEqual(alarmReads, []);
  assert.equal(raised, 0);
});

test("W1-T19684 criterion 6: an unreadable admin read on a reaction writes no row and defers the issue", async t => {
  const control = adminRefusalFixture(t);
  assert.deepEqual(await control.pass(), { accepted: 0, ignored: 1, unreadable: 0 }, "a readable false permission is an observable refusal");
  const f = adminRefusalFixture(t, [
    ownerReaction(100, "+1"), humanReaction(101, "reader", "+1", BEFORE_ANSWER), humanReaction(102, ADMIN_LOGIN, "-1", BEFORE_ANSWER),
  ]);
  f.gateway.listComments = () => [{ id: 201, body: "retry", authorLogin: OWNER_LOGIN, authorType: "User", authorAssociation: "OWNER" }];
  f.gateway.isRepoAdmin = async login => {
    if (login === ADMIN_LOGIN) throw new Error("permission HTTP 502");
    return false;
  };
  assert.deepEqual(await f.pass(), {
    accepted: 0, ignored: 0, unreadable: 1,
    reactionPermissionFailures: [{ issue_url: f.issue.url, author_login: ADMIN_LOGIN, reason: "permission HTTP 502" }],
  });
  assert.deepEqual(f.rows(), []);
  assert.deepEqual(readQuestionsStore(f.root), []);
  assert.deepEqual(f.gateway.reactedOnIssue, []);
});

test("W1-T19684 criterion 7: bot, configured-list and unattributed reactions keep their rows and gain no reaction-not-admin row", async t => {
  const f = adminRefusalFixture(t, [fleetReaction(100, "+1"), humanReaction(101, "reader", "+1", BEFORE_ANSWER)]);
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  assert.deepEqual(f.permissionReads, ["reader"], "bots still require no permission read or refusal row");
  assert.deepEqual(f.rows().map(row => [row.origin, row.reason]), [["issue#1201:reaction:101", "reaction-not-admin"]]);

  const kept = adminRefusalFixture(t, [
    fleetReaction(100, "+1"), humanReaction(102, "outsider", "+1", BEFORE_ANSWER), ownerReaction(103, "+1"),
  ]);
  Object.assign(kept.gateway, { operatorLogins: [OWNER_LOGIN] });
  mkdirSync(join(kept.root, "plan"), { recursive: true });
  writeFileSync(questionsStorePath(kept.root), `${JSON.stringify({
    ts: ANSWERED_AT, task: escalation().taskId, answer: "retry", origin: "issue#1201:reaction:1",
  })}\n`);
  for (let pass = 0; pass < 2; pass++) assert.deepEqual(await kept.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  assert.deepEqual(kept.permissionReads, []);
  assert.deepEqual(kept.rows().map(row => [row.origin, row.reason]), [["issue#1201:reaction:103", UNATTRIBUTED]]);
  assert.deepEqual(kept.gateway.reactedOnIssue, []);
});

test("W1-T19684 criterion 8: a non-vote reaction writes no reaction-not-admin row", async t => {
  const f = adminRefusalFixture(t, [
    humanReaction(100, "reader", "heart", BEFORE_ANSWER), humanReaction(101, "reader", "+1", BEFORE_ANSWER),
    humanReaction(102, "reader", "eyes", BEFORE_ANSWER),
  ]);
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  assert.deepEqual(f.permissionReads, ["reader"], "non-votes never enter the admin read");
  assert.deepEqual(f.rows().map(row => [row.origin, row.reason]), [["issue#1201:reaction:101", "reaction-not-admin"]]);
});

test("W1-T19684 criterion 9: the refusal-history slice projects a reaction-not-admin row to its four fields", async t => {
  const f = adminRefusalFixture(t);
  assert.deepEqual(await f.pass(), { accepted: 0, ignored: 1, unreadable: 0 });
  const [row] = f.rows();
  assert.equal(row.reason, "reaction-not-admin");
  assert.equal(row.author_login, "reader", "control: the writer supplies the full provenance row");
  const read = await createEscalationTriageHistoryReader({ slice: ESCALATION_ANSWER_HISTORY_SLICE })(f.root);
  assert.equal(read.ok, true);
  assert.deepEqual(read.rows, [{ step: row.step, ts: row.ts, reason: row.reason, origin: row.origin }]);
});
