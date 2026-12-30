import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ghEscalationAnswerGateway, readEscalationAnswers, ESCALATION_ANSWER_STAGES, type EscalationAnswerGateway } from "#src/lib/escalation-answers.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

function fixture(t: TestContext) {
  const root = ownedFixtureDir(t, "w13660").dir;
  const rows: Record<string, unknown>[] = [], calls: string[] = [];
  const issue = { number: 61, html_url: "https://github.com/o/r/issues/61", state: "open", title: "question",
    body: "**Task:** W1-T13660\n\n## Recommendation\nretry", comments: 1, updated_at: "2026-12-01T00:00:00Z", reactions: { total_count: 1 } };
  const comments = [{ id: 1, body: "hello", author_association: "NONE", user: { login: "robot", type: "Bot" } }];
  const reactions = [{ id: 2, content: "eyes", user: { login: "o", type: "User" } }];
  let listed = [issue], failure = "";
  const gateway: EscalationAnswerGateway = { ...ghEscalationAnswerGateway("o", "r", async args => {
    const path = args[1]!;
    calls.push(path);
    if (failure && path.includes(failure)) throw Error("fixture GitHub outage");
    if (path.includes("issues?labels=")) return JSON.stringify(listed);
    if (path.includes("issues/61/comments")) return JSON.stringify(comments);
    if (path.includes("issues/61/reactions")) return JSON.stringify(reactions);
    if (path.includes("issues/comments?")) return "[]";
    throw Error(`unexpected read: ${path}`);
  }), refusalIssues: undefined };
  // Acknowledgement writes are not the read transport under test.
  gateway.reactPlusOne = () => {};
  gateway.acknowledgeIssueReaction = () => {};
  const deps: Parameters<typeof readEscalationAnswers>[3] = { ledgerPath: join(root, "state", "ledger.ndjson"), writeLedger: (_path: string, row: Record<string, unknown>) => { rows.push(row); } };
  const run = () => readEscalationAnswers(root, "w13660", gateway, deps);
  const perIssue = () => calls.filter(path => /issues\/61\/(comments|reactions)/.test(path));
  return { root, rows, calls, issue, comments, reactions, gateway, deps, run, perIssue,
    list: (present: boolean) => { listed = present ? [issue] : []; }, fail: (path: string) => { failure = path; } };
}

test("W1-T13660 criterion 1: the REST list token skips both unchanged reads after a complete first pass", async t => {
  const f = fixture(t);
  await f.run();
  assert.equal(f.perIssue().length, 2);
  await f.run();
  assert.equal(f.perIssue().length, 2);
  assert.deepEqual(f.rows.filter(row => row.step === "escalation_answers.pass").at(-1)?.skipped_unchanged, [f.issue.html_url]);
  // A legacy gateway without change metadata continues to read every pass.
  f.gateway.changeKey = undefined;
  await f.run();
  await f.run();
  assert.equal(f.perIssue().length, 6);
  const first = fixture(t), other = fixture(t);
  other.deps.ledgerPath = first.deps.ledgerPath;
  await first.run();
  await other.run();
  assert.equal(other.perIssue().length, 2, "a different repository gateway starts with a complete read");
  await first.run();
  assert.equal(first.perIssue().length, 2, "interleaved gateways sharing a ledger retain their own reads");
  first.deps.ledgerPath = join(first.root, "other-ledger.ndjson");
  await first.run();
  assert.equal(first.perIssue().length, 4, "another ledger starts with no retained reads");
  for (const metadata of [{ updated_at: undefined }, { updated_at: "invalid" }, { comments: undefined }, { reactions: {} }]) {
    const missing = fixture(t);
    Object.assign(missing.issue, metadata);
    await missing.run();
    await missing.run();
    assert.equal(missing.perIssue().length, 4, "incomplete REST metadata always reads");
  }
});

test("W1-T13660 criterion 2: changed, failed, partial, reappearing and first-pass issues are read and answers land immediately", async t => {
  for (const surface of ["comments", "reactions"]) await t.test(surface, async t => {
    const f = fixture(t);
    f.fail(`/61/${surface}`);
    assert.equal((await f.run()).unreadable, 1);
    f.fail("");
    const before = f.perIssue().length;
    await f.run();
    assert.equal(f.perIssue().length, before + 2, "failed and partial reads cannot retain a token");
    await f.run();
    assert.equal(f.perIssue().length, before + 2, "the successful retry is retained");
    f.list(false);
    await f.run();
    f.list(true);
    const absent = f.perIssue().length;
    await f.run();
    assert.equal(f.perIssue().length, absent + 2);
    f.comments.push({ id: 3, body: "operator constraint", author_association: "OWNER", user: { login: "o", type: "User" } });
    f.issue.comments++;
    assert.equal((await f.run()).accepted, 1);
    assert.match(readFileSync(join(f.root, "plan/questions.ndjson"), "utf8"), /operator constraint/);
    f.issue.updated_at = "2026-12-01T00:00:01Z";
    const changed = f.perIssue().length;
    await f.run();
    assert.equal(f.perIssue().length, changed + 2);
    f.issue.comments++;
    await f.run();
    const partial = f.perIssue().length;
    await f.run();
    assert.equal(f.perIssue().length, partial + 2, "a truncated response never establishes a complete read");
  });
});

test("W1-T13660 criterion 3: each pass records its population, read counts and all stage timings including failed lists", async t => {
  const f = fixture(t);
  await f.run();
  await f.run();
  const passes = f.rows.filter(row => row.step === "escalation_answers.pass");
  assert.equal(passes.length, 2);
  for (const row of passes) {
    assert.deepEqual(row.open_issues, [f.issue.html_url]);
    assert.equal(typeof row.list_ms, "number");
    assert.ok(Number(row.list_ms) >= 0);
    assert.deepEqual(Object.keys(row.stage_ms as object), [...ESCALATION_ANSWER_STAGES]);
    for (const ms of Object.values(row.stage_ms as object)) assert.ok(typeof ms === "number" && ms >= 0);
  }
  assert.deepEqual(passes[0]!.issues_read, [f.issue.html_url]);
  assert.deepEqual(passes[0]!.skipped_unchanged, []);
  assert.deepEqual(passes[0]!.github_reads, { listOpen: 1, listCommentsSince: 1, listComments: 1, listReactions: 1, isRepoAdmin: 0 });
  assert.deepEqual(passes[1]!.github_reads, { listOpen: 1, listCommentsSince: 1, listComments: 0, listReactions: 0, isRepoAdmin: 0 });
  f.fail("issues?labels=");
  assert.equal((await f.run()).unreadable, 1);
  assert.equal(f.rows.filter(row => row.step === "escalation_answers.pass").length, 3);
  f.fail("");
  const before = f.perIssue().length;
  await f.run();
  assert.equal(f.perIssue().length, before + 2);
});

test("W1-T13660 criterion 4: new comments and issue reactions land on their first listed pass while bot refusal rows remain once per origin", async t => {
  const f = fixture(t);
  await f.run();
  await f.run();
  assert.equal(f.perIssue().length, 2, "the unchanged pass uses the completed read");
  f.comments.push({ id: 3, body: "new operator answer", author_association: "OWNER", user: { login: "o", type: "User" } });
  f.issue.comments++;
  assert.equal((await f.run()).accepted, 1);
  f.reactions.push({ id: 4, content: "-1", user: { login: "o", type: "User" } });
  f.issue.reactions.total_count++;
  assert.equal((await f.run()).accepted, 1, "a reaction changes the key even with unchanged updated_at");
  const answers = readFileSync(join(f.root, "plan/questions.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(answers.map(row => row.origin), ["issue#61:comment:3", "issue#61:reaction:4"]);
  const ignored = f.rows.filter(row => row.step === "escalation_answer.ignored");
  assert.equal(ignored.length, 1);
  assert.equal(ignored[0]!.reason, "bot");
  assert.equal(ignored[0]!.origin, "issue#61:comment:1");
  const runRefusals = async (keyed: boolean) => {
    const alarm = fixture(t);
    if (!keyed) alarm.gateway.changeKey = undefined;
    alarm.comments[0]!.user = { login: "human", type: "User" };
    let creates = 0;
    Object.assign(alarm.gateway, { refusalIssues: {
      listOpen: async () => [],
      create: async () => { creates++; return "https://github.com/o/r/issues/99"; },
    } });
    const unused = (): never => { throw Error("unexpected history telemetry call"); };
    alarm.deps.history = Object.assign(async (stateDir: string) => ({ stateDir, rows: [...alarm.rows], ok: true,
      archiveFiles: [], archiveCount: 0, liveFileRead: true, unread: [], unclassified: [], filesRead: 1, torn: 0 }),
      { current: unused, lastPass: unused, lastLoad: unused });
    await alarm.run();
    await alarm.run();
    assert.equal(creates, 1, "a repeated human refusal still raises the existing alarm on an unchanged pass");
    assert.equal(alarm.perIssue().length, keyed ? 2 : 4);
    return alarm.rows.filter(row => row.step === "escalation_answer.refusal_alarm" || row.step === "escalation_answer.ignored")
      .map(({ pass_id: _p, ...row }) => row);
  };
  assert.deepEqual(await runRefusals(true), await runRefusals(false));
});
