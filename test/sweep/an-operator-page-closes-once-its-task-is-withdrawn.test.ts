// A page of class GRILL or MANUAL waited for the operator even after the operator had withdrawn the task it asked about,
// because the reconciler never read the comments of an operator page unless a pull request had merged.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { escalationIssueTitle, renderIssueBody, type Escalation, type OpenIssue } from "#src/lib/escalate.js";
import type { Plan, Task } from "#src/lib/plan.js";
import { buildBatchedGithub } from "#src/lib/status.js";
import { MAX_ESCALATION_CLOSES_PER_CYCLE, runEscalationReconcile } from "#src/lib/sweep.js";
import { buildEscalationReconcileCandidatesAsync } from "#src/lib/tick-read-worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const ID = "W1-T900";
const HELD = `${ID} is held from dispatch and the redesign Architect could not amend or retire it`;
const OPERATOR_CLASSES = ["GRILL", "MANUAL", "HARD_STOP"] as const;
const page = (cls: Escalation["class"], summary = HELD): Escalation => ({
  taskId: ID, class: cls, summary, detail: "The task cannot start as it is written.",
  options: [{ label: "amend", detail: "amend the task" }], recommendation: "amend",
});
const comment = (login: string, type: string, body: string) => ({ created_at: "2027-01-02T00:05:00Z", user: { login, type }, body });
const FLEET = comment("fleet[bot]", "Bot", "Still open.");
const PERSON = comment("owner", "User", "Leave this open, I am still reading.");

interface Scene { record?: Partial<Task>; pr?: "OPEN" | "CLOSED"; thread?: () => unknown[] }

/** The read plane's builder and the sweep's reconciler, wired as the daemon wires them. */
async function reconcile(t: TestContext, pages: Escalation[], { record = { retirement: "withdrawn" }, pr, thread = () => [FLEET] }: Scene = {}) {
  const task = { id: ID, title: "a task", repo: "r", depends_on: [], type: "implement", verify: "auto", risk: "medium", status: "blocked",
    attempts: 0, origin: "architect", acceptance: [], ...(pr ? { pr: 77 } : {}), ...record } as unknown as Task;
  const plan: Plan = { tasks: [task], byId: new Map([[ID, task]]) };
  const open: OpenIssue[] = pages.map((e, i) => ({
    number: i + 1, url: `https://github.com/o/r/issues/${i + 1}`, title: escalationIssueTitle(e), body: renderIssueBody(e), state: "open",
  }));
  const prs = pr === undefined ? [] : [{ number: 77, url: "https://github.com/o/r/pull/77", state: pr, headRefName: `run-${ID}-1784000000000`, body: "" }];
  const ledger = writeLedger([], { scope: t });
  const reads: string[] = [];
  const candidates = await buildEscalationReconcileCandidatesAsync("o", "r", plan, ledger.path, undefined, {
    issues: { create: () => assert.fail("no page is filed"), listOpen: () => open }, evidenceRootFor: () => undefined,
    github: buildBatchedGithub("o", "r", { fetchAll: () => prs }),
    read: async ([, path]) => { reads.push(String(path)); return thread(); },
  });
  const closed: string[] = [];
  const rows: Array<Record<string, unknown>> = [];
  await runEscalationReconcile(candidates, {
    ledgerPath: ledger.path, runId: "test", closeIssue: (_url, text) => { closed.push(text); },
    appendLine: ((_: string, row: Record<string, unknown>) => void rows.push(row)) as never,
  });
  return { closed, reads, rows };
}

test("an operator page about a withdrawn or retired task closes and names the record", async (t) => {
  for (const cls of OPERATOR_CLASSES) {
    for (const retirement of ["withdrawn", "retired"] as const) {
      const { closed, rows } = await reconcile(t, [page(cls)], { record: { retirement } });
      assert.equal(closed.length, 1, `${cls} ${retirement}`);
      assert.match(closed[0]!, new RegExp(`the task was ${retirement}`));
      assert.deepEqual([rows[0]!.resolution, rows[0]!.retirement], ["task-retired", retirement]);
    }
  }
});

test("an operator page about a withdrawn task whose pull request closed unmerged closes too", async (t) => {
  const { closed, rows } = await reconcile(t, [page("MANUAL")], { pr: "CLOSED" });
  assert.equal(closed.length, 1);
  assert.equal(rows[0]!.resolution, "closed", "the pull request is still the first reason");
});

test("an operator page about a task that is not withdrawn stays open and unread", async (t) => {
  for (const record of [{}, { status: "queued" }, { retirement: "closed" }, { verify: "human" }] as Partial<Task>[]) {
    const { closed, reads } = await reconcile(t, OPERATOR_CLASSES.map((cls) => page(cls)), { record });
    assert.deepEqual([closed, reads], [[], []], JSON.stringify(record));
  }
});

test("a person's comment or an unreadable thread keeps an operator page about a withdrawn task open", async (t) => {
  for (const thread of [() => [FLEET, PERSON], () => { throw new Error("comments unreadable"); }, () => [{ ...FLEET, user: null }]]) {
    assert.deepEqual((await reconcile(t, [page("GRILL")], { thread })).closed, []);
  }
});

test("an operator page that asks about more than the withdrawn task stays open and unread", async (t) => {
  const others = [
    page("GRILL", `${ID}: its record and W1-T950 claim the same file`),
    page("MANUAL", `${ID}: https://github.com/o/r/pull/77 needs an answer`),
    page("HARD_STOP", "the daily budget is spent"),
  ];
  assert.deepEqual(await reconcile(t, others).then(({ closed, reads }) => [closed, reads]), [[], []]);
  assert.deepEqual((await reconcile(t, [page("GRILL")], { pr: "OPEN" })).closed, [], "its pull request is still open");
});

test("operator pages about withdrawn tasks share the read and close limits of one pass", async (t) => {
  const many = Array.from({ length: MAX_ESCALATION_CLOSES_PER_CYCLE + 3 }, () => page("GRILL"));
  const { closed, reads } = await reconcile(t, many);
  assert.deepEqual([closed.length, reads.length], [MAX_ESCALATION_CLOSES_PER_CYCLE, MAX_ESCALATION_CLOSES_PER_CYCLE]);
});
