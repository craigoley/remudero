import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import {
  editEscalationMachineFields, escalationIssueTitle, parseLabelledIssuesRest,
  renderIssueBody, type Escalation, type IssueGateway, type OpenIssue,
} from "#src/lib/escalate.js";
import { escalateHeadroomReserve, escalateQuotaExhaustion } from "#src/lib/escalation-catalogue.js";
import { starvationEscalation } from "#src/lib/host-memory-admission.js";
import { readLiveLedgerRows } from "#src/lib/live-ledger-tail.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import {
  buildSweepEffects, gateFindingsUnreadEscalation, MAX_ESCALATION_CLOSES_PER_CYCLE, runEscalationReconcile, runSweep,
  STALE_ESCALATION_REJUDGE_DWELL_MS, type OpenPrView,
} from "#src/lib/sweep.js";
import { buildEscalationReconcileCandidatesAsync } from "#src/lib/tick-read-worker.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const OWNER = "o";
const REPO = "r";
const REPO_URL = `https://github.com/${OWNER}/${REPO}`;
const OPENED = Date.parse("2026-12-01T00:00:00Z");
const OLD_ENOUGH = OPENED + STALE_ESCALATION_REJUDGE_DWELL_MS;
const OLD_HEAD = "a".repeat(40);
const NEW_HEAD = "b".repeat(40);
const EMPTY_PLAN: Plan = { tasks: [], byId: new Map() };

function fixture(t: TestContext) {
  const ledger = writeLedger([], { scope: t });
  const open: OpenIssue[] = [];
  const issues: IssueGateway = {
    create(title, body) {
      const number = open.length + 1;
      const url = `${REPO_URL}/issues/${number}`;
      const [issue] = parseLabelledIssuesRest(JSON.stringify([{
        number, html_url: url, title, body, state: "open", created_at: new Date(OPENED).toISOString(),
      }]));
      open.push(issue!);
      return url;
    },
    listOpen: () => open,
  };
  const file = (e: Escalation) => issues.create(escalationIssueTitle(e), renderIssueBody(e), []);
  return { ledger, issues, open, file, owner: OWNER, repo: REPO, ledgerPath: ledger.path, runId: "test" };
}

const memory = () => starvationEscalation({
  workerClass: "test", root: "/fixture", sinceMs: OPENED, heldMs: 6_000_000,
  queue: { waiting: 1, deferred: 0 }, reasons: ["soft limit"], holders: [], swapInBasis: null,
});

async function fileDefaultAsks(f: ReturnType<typeof fixture>) {
  const resetsAt = new Date(OLD_ENOUGH).toISOString();
  escalateHeadroomReserve({ window: "weekly (all models)", percentUsed: 99, limitPct: 95, resetsAt }, f);
  await escalateQuotaExhaustion({ bucket: "core", remaining: 0, resetsAt }, f);
  f.file(memory());
}

type ReadOptions = NonNullable<Parameters<typeof buildEscalationReconcileCandidatesAsync>[5]>;
function candidates(f: ReturnType<typeof fixture>, opts: ReadOptions = {}, plan = EMPTY_PLAN) {
  return buildEscalationReconcileCandidatesAsync(OWNER, REPO, plan, f.ledger.path, undefined, {
    issues: f.issues, evidenceRootFor: () => undefined,
    github: buildBatchedGithub(OWNER, REPO, { fetchAll: () => [] }),
    read: async () => [], nowMs: OLD_ENOUGH, ...opts,
  });
}

test("W1-T14725 criterion 1: all three no-op recommendations are recorded as fleet defaults once, only after the dwell", async (t) => {
  const f = fixture(t);
  await fileDefaultAsks(f);
  const alert = memory();
  f.file({
    ...alert, options: alert.options.map(({ label, detail }) => ({ label, detail })),
  });
  f.file({ ...alert, recommendation: "retune the soft thresholds" });
  assert.equal(f.open.length, 5);
  for (const issue of f.open.slice(0, 3)) {
    assert.equal(issue.body?.match(/rmd-option-effect: none/g)?.length, 1);
  }

  const closed: string[] = [];
  const reconcile = { ...f, closeIssue: (url: string) => { closed.push(url); } };
  const early = OLD_ENOUGH - 1;
  let prematureReads = 0;
  const premature = await runEscalationReconcile(await candidates(f, {
    nowMs: early, read: () => { prematureReads++; return []; },
  }), { ...reconcile, clock: fixedClock(early) });
  assert.equal(premature.closed, 0);
  assert.equal(prematureReads, 0);
  assert.equal(readLiveLedgerRows(f.ledger.path).some((row) => row.step === "panel.question_answered"), false);

  const stale = await candidates(f);
  const now = { ...reconcile, clock: fixedClock(OLD_ENOUGH) };
  assert.equal((await runEscalationReconcile(stale, { ...now, dryRun: true })).closed, 3);
  assert.deepEqual(closed, []);
  assert.equal(readLiveLedgerRows(f.ledger.path).some((row) => row.step === "panel.question_answered"), false);
  const route = (url: string, state: "open" | "closed") => ({
    when: `api repos/${OWNER}/${REPO}/issues/${url.split("/").at(-1)}`, stdout: JSON.stringify({ state }),
  });
  await withGhShim(f.open.slice(0, 3).map(({ url }) => route(url, "open")), async (shim) => {
    let attemptedAnswers = 0;
    const unreadable = await runEscalationReconcile(stale.slice(0, 1), {
      ...now, readFleetDefaultIssue: () => ({}), answerFleetDefault: () => { attemptedAnswers++; return true; },
    });
    assert.equal(unreadable.results[0]?.outcome, "close-failed");
    assert.equal(attemptedAnswers, 0);
    const retry = await runEscalationReconcile(stale, {
      ...now, closeIssue: () => { throw new Error("GitHub close failed"); }, maxCloses: 1,
    });
    assert.equal(retry.closed, 0);
    assert.equal(retry.results[0]?.outcome, "close-failed");
    assert.equal((await runEscalationReconcile(stale, { ...now, closeIssue: (url) => {
      reconcile.closeIssue(url);
      shim.addRoute(route(url, "closed"));
    } })).closed, 3);
    assert.equal((await runEscalationReconcile(stale, now)).closed, 0);
  });
  assert.deepEqual(closed, f.open.slice(0, 3).map((issue) => issue.url));
  const rows = readLiveLedgerRows(f.ledger.path);
  assert.deepEqual(rows.filter((row) => row.step === "panel.question_answered")
    .map(({ issue_url, origin, answer, authority, author_login }) => [issue_url, origin, answer, authority, author_login]),
  f.open.slice(0, 3).map(({ url }, index) => [url, `fleet-default:${url}`,
    index === 2 ? "let the starvation rung run" : "wait for reset", "fleet-default", undefined]));
  assert.deepEqual(rows.filter((row) => row.step === "sweep.escalation_closed").map(({ issue_url, resolution }) => [issue_url, resolution]),
    closed.map((url) => [url, "fleet-default"]));
});

const PR_URL = `${REPO_URL}/pull/42`;
const pr: OpenPrView = {
  prNumber: 42, prUrl: PR_URL, taskId: "unfiled", headSha: OLD_HEAD,
  checksState: "red", reviewState: "pending", unmetCriteria: [],
  priorStrikes: 0, lastActivityAt: new Date(OPENED).toISOString(), autoMergeArmed: false,
  redRequiredChecks: ["acceptance-author-gate", "commitlint"],
};
const prRow = {
  number: pr.prNumber, url: PR_URL, headRefOid: NEW_HEAD, state: "OPEN",
  statusCheckRollup: pr.redRequiredChecks!.map((name) => ({ name, status: "COMPLETED", conclusion: "SUCCESS" })),
};

async function fileMetadataClarification(f: ReturnType<typeof fixture>) {
  const effects = buildSweepEffects({
    ...f, repoRoot: f.ledger.dir, config: { root: f.ledger.dir, claudeBin: "claude" } as Config,
    plan: EMPTY_PLAN, log: () => {}, issuesImpl: f.issues, reloadPlanForFixImpl: () => undefined,
    readJsonImpl: async () => assert.fail("the clarification should use the observations already supplied"),
  });
  await runSweep([pr], {
    runId: f.runId, ledgerPath: f.ledgerPath, now: () => OLD_ENOUGH,
    arm: () => "armed", close: () => assert.fail("cannot close the pull request"),
    dispatchFix: () => assert.fail("metadata repair must ask here"),
    escalate: effects.escalate,
    repairMetadata: () => ({ repaired: false, reason: "metadata-only required checks ci need title/body repair: quoted old evidence" }),
  });
  assert.equal(f.open.length, 1);
}

test("W1-T14725 criterion 2: the metadata repair rung writes its check names and the moved-head read uses those names", async (t) => {
  const f = fixture(t);
  await fileMetadataClarification(f);
  const issue = f.open[0]!;
  assert.match(issue.body!, /^\*\*Check:\*\* acceptance-author-gate, commitlint$/m);
  const paired = await candidates(f, {
    openPrRows: [prRow],
    github: buildBatchedGithub(OWNER, REPO, { fetchAll: () => [prRow] }),
  });
  assert.deepEqual(paired[0]?.condition?.checks, pr.redRequiredChecks);
  const summary = await runEscalationReconcile(paired, { ...f, closeIssue: (_url, comment) => {
    assert.match(comment, /condition cleared/);
    assert.match(comment, /`acceptance-author-gate`, `commitlint` passed/);
  } });
  assert.equal(summary.closed, 1);

  issue.body = editEscalationMachineFields(issue.body!, (fields) => fields.replace("**Check:** acceptance-author-gate, commitlint", "**Check:** malformed value"));
  const unreadable = await candidates(f, { openPrRows: [prRow] });
  assert.equal(unreadable[0]?.condition, undefined);
});

const fleetComment = {
  created_at: "2026-12-01T01:00:00Z", user: { login: "owner", type: "User" },
  body: "Another escalation observed the same condition (fixture).",
};
const personComment = { ...fleetComment, created_at: "2026-12-01T02:00:00Z", body: "Let me review this" };

test("W1-T14725 criterion 3: a reply or unreadable thread blocks every default, a condition close, and a terminal or retired referent close", async (t) => {
  const f = fixture(t);
  await fileMetadataClarification(f);
  // Comment protection for a terminal referent does not depend on an issue's creation time.
  delete f.open[0]!.createdAt;
  await fileDefaultAsks(f);
  const retired = { id: "W1-T1", verify: "auto", retirement: "retired", status: "queued" } as Task;
  const retirementAsk: Escalation = {
    taskId: retired.id, class: "BLOCKED", summary: `${retired.id} stopped making progress`, detail: "The task has stalled.",
    options: [{ label: "inspect", detail: "inspect the stuck task" }], recommendation: "inspect",
  };
  f.file(retirementAsk);
  const plan = { tasks: [retired], byId: new Map([[retired.id, retired]]) };
  const reconcile = {
    ...f, clock: fixedClock(OLD_ENOUGH),
    closeIssue: () => assert.fail("the issue must stay open"),
    answerFleetDefault: () => assert.fail("the issue must stay unanswered"),
  };
  for (const read of [() => [fleetComment, personComment], () => { throw new Error("comments unreadable"); },
    () => [{ ...personComment, body: "I need to decide this.\n\n> _Opened automatically by Remudero (MASTER-PLAN §4 escalation taxonomy)" }],
    () => [{ ...fleetComment, user: null }], () => Array.from({ length: 100 }, () => fleetComment)]) {
    for (const state of ["OPEN", "CLOSED"] as const) {
      const github = buildBatchedGithub(OWNER, REPO, { fetchAll: () => [{ ...prRow, state }] });
      const paired = await candidates(f, { github, openPrRows: state === "OPEN" ? [prRow] : undefined, read }, plan);
      assert.equal(paired.length, 5);
      assert.equal((await runEscalationReconcile(paired, reconcile)).closed, 0);
    }
  }

  const github = buildBatchedGithub(OWNER, REPO, { fetchAll: () => [{ ...prRow, state: "CLOSED" }] });
  const paired = await candidates(f, { github }, plan);
  const closed: string[] = [];
  const summary = await runEscalationReconcile(paired.slice(0, 1), {
    ...reconcile, closeIssue: (url, comment) => {
      assert.match(comment, /closed without merging/);
      closed.push(url);
    },
  });
  assert.equal(summary.closed, 1);
  assert.deepEqual(closed, [f.open[0]!.url]);
});

test("W1-T14725 criterion 3: a human vote or an answer already in the ledger takes precedence over the default", async (t) => {
  const f = fixture(t);
  await fileDefaultAsks(f);
  const read = ([, path]: string[]) => {
    if (path?.includes("/issues/1/reactions")) return [{ user: personComment.user, content: "-1" }];
    if (path?.includes("/issues/2/reactions")) throw new Error("reactions unreadable");
    return [];
  };
  f.ledger.append([{
    ts: new Date(OLD_ENOUGH).toISOString(), task_id: "MEMORY-BUDGET", step: "panel.question_answered",
    origin: "issue#3:reaction:123", author_login: "owner", answer: "no",
  }]);
  const summary = await runEscalationReconcile(await candidates(f, { read }), {
    ...f, clock: fixedClock(OLD_ENOUGH), closeIssue: () => assert.fail("the issue must stay open"),
    readFleetDefaultIssue: () => ({ state: "open" }),
  });
  assert.deepEqual(summary.results.map(({ outcome }) => outcome), ["left-live", "left-live", "left-live"]);
  assert.equal(readLiveLedgerRows(f.ledger.path).filter((row) => row.step === "panel.question_answered").length, 1);
});

test("W1-T14725 criterion 3: operator-owned asks stay open and permitted fleet defaults share the close bound", async (t) => {
  const f = fixture(t);
  await gateFindingsUnreadEscalation(f)({ prUrl: PR_URL, headSha: OLD_HEAD, reason: "forbidden", files: ["plan/tasks.yaml"] });
  assert.match(f.open[0]?.body ?? "", /grant-log-access/);
  const human = { id: "W1-T1", verify: "human", status: "queued", pr: 42 } as Task;
  const plan = { tasks: [human], byId: new Map([[human.id, human]]) };
  for (const [taskId, cls, answer] of [
    [human.id, "BLOCKED", "release the human gate"],
    ["PR-42", "MANUAL", "loosen the gate or change a security finding"],
    ["PR-42", "GRILL", "change the instrument or plan record"],
    ["PR-42", "HARD_STOP", "change the policy or credential"],
    ["PR-42", "HARD_STOP", "spend money"],
    ["MAIN-HEALTH", "BLOCKED", "let automatic repair continue"],
    ["dep-review-refused-PR42", "BLOCKED", "decide the bump"],
  ] as const) {
    const ask: Escalation = {
      taskId, class: cls, summary: answer, detail: PR_URL, recommendation: answer,
      options: [{ label: answer, detail: "operator decision" }],
    };
    f.file(ask);
  }
  const protectedCount = f.open.length;
  const alert = memory();
  for (let i = 0; i < MAX_ESCALATION_CLOSES_PER_CYCLE + 1; i++) {
    f.file(alert);
  }
  const github = buildBatchedGithub(OWNER, REPO, { fetchAll: () => [{ ...prRow, state: "CLOSED" }] });
  const reads: string[] = [];
  const paired = await candidates(f, { github, read: ([, path]) => {
    if (!path?.includes("/comments?")) return [];
    reads.push(path);
    return [fleetComment];
  } }, plan);
  const answers: string[] = [];
  const closes: string[] = [];
  const summary = await runEscalationReconcile(paired, {
    ...f, clock: fixedClock(OLD_ENOUGH), closeIssue: (url) => { closes.push(url); },
    answerFleetDefault: ({ issueUrl }) => { answers.push(issueUrl); return true; },
    readFleetDefaultIssue: () => ({ state: "open" }),
  });
  assert.equal(MAX_ESCALATION_CLOSES_PER_CYCLE, 20);
  assert.equal(summary.closed, MAX_ESCALATION_CLOSES_PER_CYCLE);
  assert.equal(reads.length, MAX_ESCALATION_CLOSES_PER_CYCLE);
  assert.deepEqual(closes, f.open.slice(protectedCount, -1).map(({ url }) => url));
  assert.deepEqual(answers, closes);
});
