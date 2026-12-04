import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { ESCALATION_REPOSITORY_ENV, renderIssueBody, withCodeRepositoryField } from "#src/lib/escalate.js";
import { ghEscalationAnswerGateway, readEscalationAnswers } from "#src/lib/escalation-answers.js";
import { ISSUE_REVALIDATION_FAILED_STEP, isOperatorComment, operatorSpokeLast, productionIssueRevalidationPorts, runIssueRevalidationGarden,
  type RevalidationComment } from "#src/lib/issue-revalidation-garden.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const REPO = "acme/ops";
const CODE_REPO = "acme/code";
const URL = `https://github.com/${REPO}/issues/42`;
const clock = fixedClock(Date.parse("2026-11-28T12:00:00Z"));
const OLD = "2026-11-01T12:00:00Z";
const question = { number: 42, url: URL, body: renderIssueBody({
  class: "BLOCKED", taskId: "W1-T42", summary: "Choose a repair", detail: "The first repair failed.",
  options: [{ label: "retry", detail: "Try again" }, { label: "abandon", detail: "Stop here" }], recommendation: "retry",
}) };

function useFixtureHome(t: TestContext): void {
  const previousHome = process.env.HOME;
  const previousRoute = process.env[ESCALATION_REPOSITORY_ENV];
  process.env.HOME = ownedFixtureDir(t, "operator-home").dir;
  process.env[ESCALATION_REPOSITORY_ENV] = REPO;
  t.after(() => {
    for (const [key, value] of [["HOME", previousHome], [ESCALATION_REPOSITORY_ENV, previousRoute]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

const reaction = (id: number, login: string, content = "+1", type = "User", createdAt?: string) =>
  ({ id, content, user: { login, type }, created_at: createdAt });
const comment = (authorLogin: string, authorAssociation: string, body = "Wait before closing", authorType = "User"): RevalidationComment =>
  ({ authorLogin, authorAssociation, body, authorType, createdAt: OLD });

function answers(t: TestContext, reactions: ReturnType<typeof reaction>[], readPermission: (login: string) => string,
  operatorLogins?: readonly string[], ownerLogin: string | null = "acme",
  readAcknowledgementLogin?: () => string) {
  const root = ownedFixtureDir(t, "operator-answers").dir;
  const permissions: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const gateway = ghEscalationAnswerGateway("acme", "ops", async ([verb, path, jqFlag, selector], writeActorRepository) => {
    assert.equal(verb, "api");
    if (path === `repos/${REPO}/issues/42/reactions?per_page=100`) return JSON.stringify(reactions);
    if (path === "user") {
      assert.deepEqual([jqFlag, selector, writeActorRepository], ["--jq", ".login", REPO]);
      assert.ok(readAcknowledgementLogin, "unexpected lookup of the fleet acknowledgement login");
      return readAcknowledgementLogin();
    }
    const login = new RegExp(`^repos/${REPO}/collaborators/([^/]+)/permission$`).exec(path!)?.[1];
    assert.ok(login, path);
    permissions.push(login);
    return readPermission(login);
  }, operatorLogins);
  return {
    root, permissions, rows,
    pass: () => readEscalationAnswers(root, "RUN", {
      ...gateway, ownerLogin: ownerLogin ?? undefined, refusalIssues: undefined, listCommentsSince: undefined,
      listOpen: () => [question], listComments: () => [], acknowledgeIssueReaction: () => {},
    }, { ledgerPath: join(root, "ledger.ndjson"), writeLedger: (_path, row) => { rows.push(row); } }, clock),
  };
}

function garden(t: TestContext, threads: RevalidationComment[][], readPermission: (login: string) => string,
  operatorLogins?: readonly string[]) {
  const root = ownedFixtureDir(t, "operator-garden").dir;
  const permissions: string[] = [];
  const writes: string[] = [];
  const failures: Array<Record<string, unknown> | undefined> = [];
  const ports = productionIssueRevalidationPorts({
    owner: "acme", repo: "code", repoRoot: root, stateDir: root, clock, operatorLogins,
    policy: () => ({ mode: "act", maxClosesPerPass: 10 }), readLedgerRows: () => [], runGit: () => "",
    log: (step, fields) => { if (step === ISSUE_REVALIDATION_FAILED_STEP) failures.push(fields); },
    hasReferent: () => false, referentVerdicts: async () => new Map(),
    judgeText: async (_prompt, number) => number === 2 ? "REVALIDATION_VERDICT: still-true\nREVALIDATION_REASON: still occurring"
      : "REVALIDATION_VERDICT: resolved\nREVALIDATION_REASON: repaired\nREVALIDATION_CITATION: PR #10 merged",
    issues: { closeWithComment: async url => { writes.push(`close ${url}`); }, comment: async url => { writes.push(`refresh ${url}`); } },
    readText: async ([verb, path]) => {
      assert.equal(verb, "api");
      if (path === `repos/${REPO}/issues?state=open&per_page=100`) return JSON.stringify(threads.map((_thread, index) => ({
        number: index + 1, html_url: `https://github.com/${REPO}/issues/${index + 1}`,
        title: "Issue", body: withCodeRepositoryField("An old report", CODE_REPO), created_at: OLD, updated_at: OLD,
      })));
      const issue = new RegExp(`^repos/${REPO}/issues/(\\d+)/comments\\?per_page=100$`).exec(path!)?.[1];
      if (issue) return JSON.stringify(threads[Number(issue) - 1]!.map(c => ({
        user: { login: c.authorLogin, type: c.authorType }, author_association: c.authorAssociation, created_at: c.createdAt, body: c.body,
      })));
      const login = new RegExp(`^repos/${REPO}/collaborators/([^/]+)/permission$`).exec(path!)?.[1];
      assert.ok(login, path);
      permissions.push(login);
      return readPermission(login);
    },
  });
  return { permissions, writes, failures, pass: () => runIssueRevalidationGarden(ports) };
}

test("W1-T15283 criterion 1: admin reactions land with repository-admin authority and unreadable permission holds the issue", async t => {
  useFixtureHome(t);
  const f = answers(t, [reaction(1, "cao825"), reaction(2, "CAO825", "-1"), reaction(3, "reader"),
    reaction(4, "irrelevant", "heart"), reaction(5, "fleet-admin", "eyes")],
    login => JSON.stringify({ permission: login === "cao825" || login === "fleet-admin" ? "admin" : "read" }));
  assert.deepEqual(await f.pass(), { accepted: 2, ignored: 0, unreadable: 0 });
  assert.deepEqual(f.permissions, ["cao825", "reader"]);
  assert.deepEqual(f.rows.map(r => [r.origin, r.authority, r.answer]), [
    ["issue#42:reaction:1", "repository-admin", "retry"], ["issue#42:reaction:2", "repository-admin", 'no — declining "retry"'],
  ]);

  const stored = readFileSync(join(f.root, "plan", "questions.ndjson"), "utf8").trim().split("\n")
    .map(line => JSON.parse(line) as { task: string; answer: string; origin: string });
  assert.deepEqual(stored.map(row => [row.task, row.origin, row.answer]), [
    ["W1-T42", "issue#42:reaction:1", "retry"], ["W1-T42", "issue#42:reaction:2", 'no — declining "retry"'],
  ]);

  const noOwner = answers(t, [reaction(6, "cao825")], () => '{"permission":"admin"}', undefined, null);
  assert.equal((await noOwner.pass()).accepted, 1);

  const unread = answers(t, [reaction(7, "acme"), reaction(8, "cao825")], () => { throw new Error("permission HTTP 502"); });
  assert.deepEqual(await unread.pass(), {
    accepted: 0, ignored: 0, unreadable: 1,
    reactionPermissionFailures: [{ issue_url: URL, author_login: "cao825", reason: "permission HTTP 502" }],
  });
  assert.deepEqual(unread.rows, []);
  assert.equal(existsSync(join(unread.root, "plan", "questions.ndjson")), false);

  const malformed = answers(t, [reaction(9, "acme"), reaction(10, "cao825")], () => "{}");
  assert.deepEqual(await malformed.pass(), {
    accepted: 0, ignored: 0, unreadable: 1,
    reactionPermissionFailures: [{ issue_url: URL, author_login: "cao825", reason: "unreadable repository permission" }],
  });
  assert.deepEqual(malformed.rows, []);
});

test("W1-T15283 criterion 1: routed reaction authority follows the issue repository and is rechecked on the next sweep", async t => {
  useFixtureHome(t);
  const legacyRepo = "legacy/code";
  const legacyUrl = `https://github.com/${legacyRepo}/issues/43`;
  const root = ownedFixtureDir(t, "routed-reaction-authority").dir;
  const permissions: string[] = [];
  const landed: unknown[][] = [];
  let sweep = 0;
  const gateway = ghEscalationAnswerGateway("acme", "ops", async ([verb, path], writeActorRepository) => {
    assert.equal(verb, "api");
    if (path === "user") {
      assert.equal(writeActorRepository, legacyRepo);
      return "legacy-fleet";
    }
    if (path?.startsWith(`repos/${REPO}/issues?`)) return "[]";
    if (path?.startsWith(`repos/${legacyRepo}/issues?`)) return JSON.stringify([{
      number: 43, html_url: legacyUrl, state: "open", title: "Choose a repair", body: question.body,
      labels: [{ name: "needs-question" }], comments: 0, reactions: { total_count: 3 },
    }]);
    if (path === `repos/${legacyRepo}/issues/43/reactions?per_page=100`) {
      return JSON.stringify([reaction(3 * sweep, "legacy"), reaction(3 * sweep + 1, "acme"), reaction(3 * sweep + 2, "admin")]);
    }
    const login = new RegExp(`^repos/${legacyRepo}/collaborators/([^/]+)/permission$`).exec(path!)?.[1];
    assert.ok(login, path);
    permissions.push(login);
    if (login === "admin" && sweep === 3) throw new Error("permission HTTP 502");
    return JSON.stringify({ permission: login === "admin" && sweep === 1 ? "admin" : "read" });
  }, undefined, undefined, legacyRepo, [legacyRepo]);
  Object.assign(gateway, { refusalIssues: undefined, listCommentsSince: undefined, acknowledgeIssueReaction: () => {} });
  const pass = () => readEscalationAnswers(root, "RUN", gateway, {
    ledgerPath: join(root, "ledger.ndjson"),
    writeLedger: (_path, row) => { landed.push([row.origin, row.authority]); },
  }, clock);

  mkdirSync(join(root, "plan"), { recursive: true });
  writeFileSync(join(root, "plan", "questions.ndjson"), JSON.stringify({
    ts: OLD, task: "W1-T42", origin: "issue#43:reaction:1", answer: "retry",
  }) + "\n");
  sweep = 1;
  assert.deepEqual(await pass(), { accepted: 2, ignored: 0, unreadable: 0 });
  sweep = 2;
  assert.deepEqual(await pass(), { accepted: 1, ignored: 0, unreadable: 0 });
  sweep = 3;
  assert.deepEqual(await pass(), {
    accepted: 0, ignored: 0, unreadable: 1,
    reactionPermissionFailures: [{ issue_url: legacyUrl, author_login: "admin", reason: "permission HTTP 502" }],
  });
  assert.deepEqual(permissions, ["acme", "admin", "acme", "admin", "acme", "admin"]);
  assert.deepEqual(landed, [
    ["issue#43:reaction:3", "repository-owner"],
    ["issue#43:reaction:5", "repository-admin"],
    ["issue#43:reaction:6", "repository-owner"],
  ]);
});

test("W1-T15283 criterion 1: a legacy fleet thumbs-up cannot turn an operator's decline into admin approval", async t => {
  useFixtureHome(t);
  const beforeAnswer = "2026-11-27T10:00:00Z";
  const answerAt = "2026-11-27T10:01:00.125Z";
  const acknowledgementAt = "2026-11-27T10:01:00Z";
  const afterAnswer = "2026-11-27T10:02:00Z";
  const reactions = [
    reaction(1, "operator", "-1", "User", beforeAnswer),
    reaction(2, "fleet-admin", "+1", "User", acknowledgementAt),
    reaction(3, "other-admin", "+1", "User", afterAnswer),
  ];
  const admin = (login: string) => JSON.stringify({ permission: login === "operator" ? "read" : "admin" });
  const seedDecline = (root: string, eyes = false) => {
    mkdirSync(join(root, "plan"), { recursive: true });
    writeFileSync(join(root, "plan", "questions.ndjson"), JSON.stringify({
      ts: answerAt, task: "W1-T42", origin: "issue#42:reaction:1", answer: 'no — declining "retry"',
      ...(eyes ? { reaction_acknowledgement: "eyes" } : {}),
    }) + "\n");
  };
  let identityReads = 0;
  const f = answers(t, reactions, admin, undefined, "acme", () => { identityReads++; return "Fleet-Admin\n"; });
  seedDecline(f.root);
  assert.deepEqual(await f.pass(), { accepted: 1, ignored: 0, unreadable: 0 });
  assert.deepEqual(f.rows.map(r => [r.origin, r.authority]), [["issue#42:reaction:3", "repository-admin"]]);
  assert.equal(identityReads, 1, "reuse the acknowledgement identity within the walk");
  const stored = readFileSync(join(f.root, "plan", "questions.ndjson"), "utf8");
  assert.ok(!stored.includes("issue#42:reaction:2"), "the legacy acknowledgement never reaches the answer store");
  assert.match(stored, /"reaction_acknowledgement":"eyes"/);

  const earlier = answers(t, [reaction(4, "fleet-admin", "+1", "User", beforeAnswer)], admin);
  seedDecline(earlier.root);
  assert.equal((await earlier.pass()).accepted, 1, "a vote older than the legacy answer cannot acknowledge it");

  const modern = answers(t, [reaction(5, "fleet-admin", "+1", "User", afterAnswer)], admin);
  seedDecline(modern.root, true);
  assert.equal((await modern.pass()).accepted, 1, "eyes-era answers need no legacy acknowledgement check");

  const unreadable = answers(t, reactions, admin, undefined, "acme", () => "");
  seedDecline(unreadable.root);
  assert.deepEqual(await unreadable.pass(), {
    accepted: 0, ignored: 0, unreadable: 1,
    reactionPermissionFailures: [{ issue_url: URL, author_login: "fleet-admin", reason: "unreadable reaction acknowledgement login" }],
  });
  assert.deepEqual(unreadable.rows, []);
});

test("W1-T15283 criterion 2: admin speech keeps issues and unreadable permissions prevent closing and refreshing", async t => {
  useFixtureHome(t);
  let unavailable = true;
  const f = garden(t, [[comment("cao825", "MEMBER")], [comment("CAO825", "COLLABORATOR")], [comment("cao825", "OWNER")]],
    () => { if (unavailable) throw new Error("permission HTTP 502"); return '{"permission":"admin"}'; });
  const guards = async () => (await f.pass()).rows.map(r => [r.action, r.guard]);
  assert.deepEqual(await guards(), Array.from({ length: 3 }, () => ["keep", "comments-unread"]));
  assert.deepEqual(f.permissions, ["cao825"]);
  assert.deepEqual(f.writes, []);
  assert.deepEqual(f.failures.map(fields => [fields?.stage, fields?.error]),
    Array.from({ length: 3 }, () => ["comments", "permission HTTP 502"]));
  unavailable = false;
  assert.deepEqual(await guards(), Array.from({ length: 3 }, () => ["keep", "newer-operator-comment"]));
  assert.deepEqual(f.permissions, ["cao825", "cao825"]);
  assert.deepEqual(f.writes, []);

  const other = garden(t, [[comment("reader", "MEMBER")], [comment("malformed", "COLLABORATOR")],
    [comment("visitor", "NONE"), comment("worker[bot]", "MEMBER"), comment("writer", "MEMBER", "Another escalation observed the same condition (old).")]],
    login => login === "reader" ? '{"permission":"read"}' : "{}");
  assert.deepEqual((await other.pass()).rows.map(r => [r.action, r.guard]),
    [["close", undefined], ["keep", "comments-unread"], ["close", undefined]]);
  assert.deepEqual(other.permissions, ["reader", "malformed"]);
});

test("W1-T15283 criterion 3: dedup and refresh text posted by a configured operator does not protect issues", async t => {
  useFixtureHome(t);
  const f = garden(t, [
    [comment("cao825", "MEMBER", "  Another escalation observed the same condition (task W1-T42).")],
    [comment("cao825", "MEMBER", "\nStill open as of 2026-11-01 (issue-revalidation garden, W1-T8864): still-true.")],
  ], () => assert.fail("unexpected permission read"), ["cao825"]);
  assert.deepEqual((await f.pass()).rows.map(r => [r.action, r.guard]), [["close", undefined], ["refresh", undefined]]);
  assert.deepEqual(f.writes, [`close https://github.com/${REPO}/issues/1`, `refresh https://github.com/${REPO}/issues/2`]);
  assert.deepEqual(f.permissions, []);
});

test("W1-T15283 criterion 4: a configured list preserves human authority without permission reads and bots never count", async t => {
  useFixtureHome(t);
  const reactions = [reaction(1, "CAO825"), reaction(2, "acme"), reaction(3, "admin"), reaction(4, "worker[bot]"),
    reaction(5, "worker", "+1", "Bot")];
  const list = ["cao825", "worker[bot]", "worker"];
  const f = answers(t, reactions, () => assert.fail("unexpected permission read"), list);
  assert.deepEqual(await f.pass(), { accepted: 1, ignored: 0, unreadable: 0 });
  assert.deepEqual(f.rows.map(r => [r.origin, r.authority]), [["issue#42:reaction:1", "configured-operator"]]);
  assert.deepEqual(f.permissions, []);
  const noList = answers(t, reactions.slice(3), () => assert.fail("bot permission read"));
  assert.deepEqual(await noList.pass(), { accepted: 0, ignored: 0, unreadable: 0 });
  assert.deepEqual(noList.permissions, []);

  const bots = [comment("worker[bot]", "OWNER"), comment("worker", "OWNER", "keep", "Bot")];
  for (const c of bots) {
    assert.equal(isOperatorComment(c, list), false);
    assert.equal(isOperatorComment(c, undefined), false);
  }
  assert.equal(operatorSpokeLast(bots, list), false);
  const g = garden(t, [[{ ...comment("CAO825", "NONE"), createdAt: "2026-11-02T12:00:00Z" }, ...bots],
    [comment("acme", "OWNER"), comment("admin", "MEMBER")]],
    () => assert.fail("unexpected permission read"), list);
  assert.deepEqual((await g.pass()).rows.map(r => [r.action, r.guard]), [["keep", "newer-operator-comment"], ["refresh", undefined]]);
  assert.deepEqual(g.permissions, []);
});
