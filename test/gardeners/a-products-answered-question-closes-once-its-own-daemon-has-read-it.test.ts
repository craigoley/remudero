import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";
import { fixedClock } from "#src/lib/clock.js";
import { withCodeRepositoryField } from "#src/lib/escalate.js";
import { readEscalationAnswers, type EscalationAnswerGateway } from "#src/lib/escalation-answers.js";
import { feedbackEntryPath, type FeedbackEntry } from "#src/lib/feedback.js";
import { issueRevalidationPolicyForTarget } from "#src/lib/garden-registry.js";
import {
  ISSUE_REVALIDATION_FAILED_STEP, loadIssueRevalidationPolicy, productionIssueRevalidationPorts, runIssueRevalidationGarden,
} from "#src/lib/issue-revalidation-garden.js";
import { appendLedger } from "#src/lib/ledger.js";
import { writeDaemonTargetRecord } from "#src/lib/repo-location.js";
import { makeTempDir, withTempDir } from "#src/lib/tmp.js";

const OWNER = "acme";
const TARGET = "game";
const POOL = "private-plan";
const NOW = Date.now();
const iso = (hoursAgo: number) => fixedClock(NOW - hoursAgo * 3_600_000).iso();
const url = (n: number) => `https://github.com/${OWNER}/${POOL}/issues/${n}`;

interface Page { cls?: string; task?: string; openedHoursAgo?: number; replies: Reply[] }
interface Reply { id: number; at: string; body: string; login?: string; association?: string }

/** One product daemon: its answer reader writes under `install`, and its garden reads the product's own checkout. */
async function product(t: TestContext, stateDir: string, pages: Record<number, Page>,
  { target = true, feedback = {} }: { target?: boolean; feedback?: Record<string, Partial<FeedbackEntry>> } = {}) {
  const route = process.env.RMD_ESCALATION_REPOSITORY;
  process.env.RMD_ESCALATION_REPOSITORY = `${OWNER}/${POOL}`;
  t.after(() => {
    if (route === undefined) delete process.env.RMD_ESCALATION_REPOSITORY;
    else process.env.RMD_ESCALATION_REPOSITORY = route;
  });
  const install = makeTempDir("answers-install");
  const checkout = makeTempDir("answers-checkout");
  const ledgerPath = join(stateDir, "ledger.ndjson");
  for (const [id, fields] of Object.entries(feedback)) {
    const path = feedbackEntryPath(checkout, id);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, stringify({ id, ts: iso(90), raw: id, attachments: [], origin: "issue", status: "new", proposal_pr: null, ...fields }));
  }
  if (target) assert.deepEqual(writeDaemonTargetRecord(stateDir, { owner: OWNER, repo: TARGET, isSelf: false, checkoutRoot: checkout }), { written: true });
  const issues = Object.entries(pages).map(([n, page]) => ({
    number: Number(n), html_url: url(Number(n)), title: `[${page.cls ?? "GRILL"}] PLAN-expand: which goal comes next?`,
    created_at: iso(page.openedHoursAgo ?? 8), updated_at: iso(1), labels: [{ name: "needs-human" }],
    body: withCodeRepositoryField([`**Class:** ${page.cls ?? "GRILL"}`, `**Task:** ${page.task ?? "PLAN-expand"}`, "", "Which goal comes next?", ""].join("\n"), `${OWNER}/${TARGET}`),
  }));
  const repliesTo = (n: number) => pages[n]!.replies.map((r) => ({ login: "op", association: "OWNER", ...r }));
  const read = () => readEscalationAnswers(install, "SWEEP-test", {
    listOpen: () => issues.map((i) => ({ number: i.number, url: i.html_url, title: i.title, body: i.body })),
    listComments: (n) => repliesTo(n).map((r) => ({ id: r.id, body: r.body, authorLogin: r.login, authorAssociation: r.association, authorType: "User" })),
    reactPlusOne: () => {},
    operatorLogins: ["op"],
  } satisfies EscalationAnswerGateway, { ledgerPath }, fixedClock(NOW - 60_000));
  const closed = new Map<string, string>();
  const judged: number[] = [];
  const failures: Array<Record<string, unknown>> = [];
  const ports = productionIssueRevalidationPorts({
    owner: OWNER, repo: TARGET, stateDir, repoRoot: checkout, clock: fixedClock(NOW), managedTarget: true, operatorLogins: ["op"],
    policy: () => issueRevalidationPolicyForTarget(loadIssueRevalidationPolicy(), false),
    hasReferent: () => false, referentVerdicts: async () => new Map(), runGit: () => "",
    judgeText: async (_prompt, n) => { judged.push(n); return "REVALIDATION_VERDICT: resolved\nREVALIDATION_REASON: guessed\nREVALIDATION_CITATION: merged at abc1234"; },
    readText: async ([, endpoint]) => {
      if (endpoint === `repos/${OWNER}/${POOL}/issues?state=open&per_page=100`) return JSON.stringify(issues);
      if (endpoint === `repos/${OWNER}/${TARGET}/issues?state=open&per_page=100`) return "[]";
      const n = /\/issues\/(\d+)\/comments/.exec(endpoint ?? "")?.[1];
      if (n === undefined) throw new Error(`unexpected GitHub read ${endpoint}`);
      return JSON.stringify(repliesTo(Number(n)).map((r) => ({ id: r.id, body: r.body, user: { login: r.login, type: "User" }, author_association: r.association, created_at: r.at })));
    },
    log: (step, fields) => {
      if (step === ISSUE_REVALIDATION_FAILED_STEP) failures.push({ ...fields });
      appendLedger(ledgerPath, { run_id: "GARDEN-test", task_id: "DAEMON", step, ...fields }, { clock: fixedClock(NOW) });
    },
    issues: { closeWithComment: async (issueUrl: string, comment: string) => void closed.set(issueUrl, comment), comment: async () => { throw new Error("a shadow pass comments nowhere"); } },
  });
  return { ports, closed, judged, failures, read };
}

test("W1-T18958 criterion 1: a product's garden closes a question once its own daemon has recorded the answer", async (t) => {
  await withTempDir("product-answers", async (stateDir) => {
    const p = await product(t, stateDir, {
      11: { replies: [{ id: 1101, at: iso(5), body: "goal-5-first" }] },
      12: { cls: "MANUAL", replies: [{ id: 1201, at: iso(5), body: "done by hand" }] },
    });
    await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed], [], "before the daemon reads the answers, both pages stay");
    assert.equal((await p.read()).accepted, 2);
    const summary = await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed.keys()].sort(), [url(11), url(12)]);
    assert.match(p.closed.get(url(11))!, /answer "goal-5-first" by op at .* \(comment 1101\)/);
    assert.deepEqual(summary.rows.map((r) => [r.issueNumber, r.action, r.acted]).sort(), [[11, "close", true], [12, "close", true]]);
    assert.deepEqual(p.failures, []);
  });
  // A question from triage whose answer is recorded closes too, whatever triage has made of the answer since.
  await withTempDir("product-answers", async (stateDir) => {
    const p = await product(t, stateDir, { 13: { task: "TRIAGE-fb-q13", replies: [{ id: 1301, at: iso(5), body: "file-as-task" }] } }, { feedback: {
      "fb-q13": { status: "answered", answered_by: "fb-a13" },
      "fb-a13": { ts: iso(4), status: "rejected", submission_key: "issue#13:comment:1301" },
    } });
    assert.equal((await p.read()).accepted, 1);
    await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed.keys()], [url(13)]);
  });
});

test("W1-T18958 criterion 2: an answer nobody recorded, or a newer reply, keeps the product's question open", async (t) => {
  await withTempDir("product-answers", async (stateDir) => {
    const replies: Reply[] = [{ id: 2101, at: iso(5), body: "goal-5-first" }];
    const p = await product(t, stateDir, { 21: { replies }, 22: { replies: [] } });
    assert.equal((await p.read()).accepted, 1);
    replies.push({ id: 2102, at: iso(1), body: "wait, one more thing" });
    await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed], [], "the newer reply is not recorded, and page 22 has no answer");
    assert.equal((await p.read()).accepted, 1);
    await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed.keys()], [url(21)], "once the newer reply is recorded, its page closes; the unanswered one stays");
  });
});

test("W1-T18958 criterion 3: a sighting after the answer keeps the page open, and one before it does not", async (t) => {
  await withTempDir("product-answers", async (stateDir) => {
    const sighting = (id: number, hoursAgo: number): Reply => ({
      id, at: iso(hoursAgo), body: "Another escalation observed the same condition (task PLAN-expand) while this issue was already open", login: "fleet[bot]", association: "NONE",
    });
    const p = await product(t, stateDir, {
      25: { replies: [{ id: 2501, at: iso(5), body: "goal-5-first" }, sighting(2502, 1)] },
      26: { replies: [sighting(2601, 6), { id: 2602, at: iso(5), body: "goal-5-first" }] },
    });
    assert.equal((await p.read()).accepted, 2);
    await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed.keys()], [url(26)]);
  });
});

test("W1-T18958 invariant: a product's other pages stay in shadow, and so does an answered question of a target this daemon does not run", async (t) => {
  await withTempDir("product-answers", async (stateDir) => {
    const p = await product(t, stateDir, { 31: { cls: "BLOCKED", replies: [{ id: 3101, at: iso(5), body: "retire-task" }] } });
    assert.equal((await p.read()).accepted, 1);
    const summary = await runIssueRevalidationGarden(p.ports);
    assert.deepEqual(p.judged, [31], "a blocked page still asks the judge");
    assert.deepEqual([...p.closed], []);
    assert.deepEqual(summary.rows.map((r) => r.acted), [false]);
  });
  await withTempDir("product-answers", async (stateDir) => {
    const p = await product(t, stateDir, { 41: { replies: [{ id: 4101, at: iso(5), body: "goal-5-first" }] } }, { target: false });
    assert.equal((await p.read()).accepted, 1);
    await runIssueRevalidationGarden(p.ports);
    assert.deepEqual([...p.closed], []);
  });
  // Answered in the Console and settled by triage, with no answer the daemon recorded: previewed as before, never closed.
  await withTempDir("product-answers", async (stateDir) => {
    const p = await product(t, stateDir, { 51: { task: "TRIAGE-fb-q51", openedHoursAgo: 100, replies: [] } }, { feedback: {
      "fb-q51": { status: "answered", answered_by: "fb-a51" },
      "fb-a51": { ts: iso(5), status: "rejected", submission_key: "console-1" },
    } });
    assert.equal((await p.read()).accepted, 0);
    const summary = await runIssueRevalidationGarden(p.ports);
    assert.deepEqual(summary.rows.map((r) => [r.action, r.acted]), [["close", false]]);
    assert.deepEqual([...p.closed], []);
  });
});
