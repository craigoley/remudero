// W1-T18684: a needs-human question about a task that was later withdrawn or retired stayed open until somebody closed it
// by hand, at least ten times from 2026-12-21 to 12-24. The reconciler knew only merged and closed pull requests.
import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { renderIssueBody, type Escalation } from "#src/lib/escalate.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { MAX_ESCALATION_CLOSES_PER_CYCLE, runEscalationReconcile } from "#src/lib/sweep.js";
import { attachEscalationConditions, buildEscalationReconcileCandidates } from "#src/lib/tick-read-worker.js";

const OWNER = "craigoley";
const REPO = "remudero";
const ID = "W1-T900";
const BREAKER = `${ID}: dispatch circuit breaker tripped — repeated dispatch with no new owned PR`;

type Comment = { created_at: string; body: string; user: { login: string; type: string } };
const personComment: Comment = { created_at: "2026-12-24T10:00:00Z", body: "bring it back", user: { login: "cao825", type: "User" } };
const botComment: Comment = { created_at: "2026-12-24T10:00:00Z", body: "seen again", user: { login: "fleet[bot]", type: "Bot" } };

function issue(number: number, summary = BREAKER) {
  const escalation: Escalation = {
    class: "BLOCKED", taskId: ID, summary, detail: "The task was dispatched again and again.",
    options: [{ label: "amend", detail: "amend the task" }], recommendation: "amend",
  };
  return { number, url: `https://github.com/${OWNER}/${REPO}/issues/${number}`, state: "open",
    title: `[BLOCKED] ${ID}: ${summary}`, body: renderIssueBody(escalation) };
}

/** Builder, comment read and reconciler, wired as the read plane and the sweep wire them. */
async function drive(record: Partial<Task>, opts: {
  issues?: ReturnType<typeof issue>[]; comments?: Comment[] | Error; pr?: "OPEN" | "CLOSED";
} = {}) {
  const task = { id: ID, title: "a task", repo: REPO, depends_on: [], type: "implement", verify: "auto", risk: "medium", status: "blocked",
    attempts: 0, origin: "architect", acceptance: [], ...(opts.pr ? { pr: 77 } : {}), ...record } as unknown as Task;
  const plan: Plan = { tasks: [task], byId: new Map([[ID, task]]) };
  const ledgerPath = join(mkdtempSync(join(tmpdir(), "rmd-t18684-")), "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  const prs = opts.pr === undefined ? [] : [{ number: 77, url: `https://github.com/${OWNER}/${REPO}/pull/77`, state: opts.pr,
    headRefName: `run-${ID}-1784000000000`, body: "" }];
  const built = buildEscalationReconcileCandidates(OWNER, REPO, plan, ledgerPath, undefined, {
    issues: { listOpen: () => opts.issues ?? [issue(1)] } as never,
    github: buildBatchedGithub(OWNER, REPO, { fetchAll: () => prs }),
    evidenceRootFor: () => undefined,
  });
  const reads: string[] = [];
  const candidates = await attachEscalationConditions(OWNER, REPO, built, undefined, async (args) => {
    reads.push(args[1]!);
    if (opts.comments instanceof Error) throw opts.comments;
    return opts.comments ?? [botComment];
  });
  const closes: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  const summary = await runEscalationReconcile(candidates, {
    closeIssue: (_url, comment) => void closes.push(comment),
    appendLine: ((_: string, row: Record<string, unknown>) => void rows.push(row)) as never,
    ledgerPath, runId: "TEST",
  });
  return { closes, rows, reads, outcomes: summary.results.map((r) => r.outcome) };
}

test("W1-T18684 criterion 1: a question about a withdrawn or retired task closes, and the comment and the ledger say why", async () => {
  for (const retirement of ["withdrawn", "retired"] as const) {
    const { closes, rows } = await drive({ retirement, superseded_by: "W1-T901" });
    assert.equal(closes.length, 1);
    assert.match(closes[0]!, new RegExp(`the task was ${retirement}`));
    assert.match(closes[0]!, /W1-T900[^]*W1-T901[^]*Nobody answered this question/);
    assert.equal(rows[0]!.step, "sweep.escalation_closed");
    assert.equal(rows[0]!.resolution, "task-retired");
    assert.equal(rows[0]!.retirement, retirement);
  }
});

test("W1-T18684 criterion 2: invariant: a question stays open when the record does not say withdrawn or retired", async () => {
  for (const record of [{}, { status: "queued" }, { retirement: "closed" }] as Partial<Task>[]) {
    const { closes, outcomes } = await drive(record);
    assert.deepEqual([closes.length, outcomes], [0, ["left-live"]]);
  }
});

test("W1-T18684 criterion 3: invariant: a question about something other than the withdrawn task stays open", async () => {
  const others = [
    `PR https://github.com/${OWNER}/${REPO}/pull/77 needs a clarification`,
    `${ID}: its record and W1-T950 claim the same file`,
    "the daily budget is spent",
  ];
  const asked = await drive({ retirement: "withdrawn" }, { issues: others.map((summary, i) => issue(i + 1, summary)) });
  assert.deepEqual(asked.closes, []);
  assert.deepEqual((await drive({ retirement: "withdrawn" }, { pr: "OPEN" })).closes, [], "its pull request is still open");
});

test("W1-T18684 criterion 4: invariant: a question that a person commented on, or whose comments cannot be read, stays open", async () => {
  assert.deepEqual((await drive({ retirement: "withdrawn" }, { comments: [botComment, personComment] })).closes, []);
  assert.deepEqual((await drive({ retirement: "withdrawn" }, { comments: new Error("rate limited") })).closes, []);
  const many = Array.from({ length: MAX_ESCALATION_CLOSES_PER_CYCLE + 3 }, (_, i) => issue(i + 1));
  const { reads, closes } = await drive({ retirement: "withdrawn" }, { issues: many });
  assert.equal(reads.length <= MAX_ESCALATION_CLOSES_PER_CYCLE && closes.length <= MAX_ESCALATION_CLOSES_PER_CYCLE, true);
});

test("W1-T18684 criterion 5: invariant: a merged or closed pull request of the task still names itself as the reason", async () => {
  const { closes, rows, reads } = await drive({ retirement: "withdrawn" }, { pr: "CLOSED" });
  assert.match(closes[0]!, /closed without merging/);
  assert.equal(rows[0]!.resolution, "closed");
  assert.deepEqual(reads, []);
});
