import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { gzipSync } from "node:zlib";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { ProductIntentStore } from "#src/lib/product-intent-store.js";
import type { StoredProduct } from "#src/lib/product-intent.js";
import {
  DRAINED_QUEUE_FAILED_RETRY_MS, DRAINED_QUEUE_IDLE_WINDOW_MS, PLAN_ANSWER_LIMITS, ProductPlanOperationService, PRODUCT_STEER_REFERENCE_PREFIX, drainedQueueBrief, drainedQueuePlanner,
  planAnswerReader, type DrainedQueue, type DrainedQueuePlannerOptions,
} from "#src/lib/product-plan-operation.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = { owner: "craigoley", name: "wreckterra" };
const queue: DrainedQueue = { merged: [{ id: "WRECK-T1", title: "Drive the first car" }], admissionHold: () => undefined };
const HEADING = /The operator has settled these questions/;

/** The real planner over a real ledger file. Only the clock and the plan child are faked; `exit` is that child's exit code. */
function fixture(t: TestContext, over: Partial<DrainedQueuePlannerOptions> = {}) {
  const root = ownedFixtureDir(t, "plan-answers").dir, stateDir = join(root, "state"), repo = gitRepo({ scope: t }), checkout = repo.dir;
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  mkdirSync(stateDir, { recursive: true });
  const ledgerPath = join(stateDir, "ledger.ndjson");
  let nowMs = Date.parse("2026-12-20T00:00:00.000Z");
  const clock: Clock = { ...fixedClock(0), now: () => nowMs, iso: () => new Date(nowMs).toISOString() };
  const rows: Array<Record<string, unknown>> = [];
  const write = (row: Record<string, unknown>, path = ledgerPath) => {
    rows.push({ ts: clock.iso(), ...row });
    writeFileSync(path, `${rows.map((each) => JSON.stringify(each)).join("\n")}\n`);
  };
  write({ run_id: "seed", task_id: "DAEMON", step: "daemon.start" });
  const briefs: string[] = [];
  const child = { exit: 0 };
  const options: DrainedQueuePlannerOptions = {
    repository, stateDir, checkout, ledgerPath, clock, findProduct: () => ({ state: "unregistered" }),
    proposeProduct: async () => { throw new Error("not a product"); }, gateway: {},
    expand: { async productPlan(call) {
      briefs.push(call.brief);
      write({ run_id: "r", task_id: `product-plan:${call.operationId}`, step: "ratify.cli_exited", code: child.exit });
      return { outcome: "queued" };
    } },
    ...over,
  };
  return {
    root, stateDir, ledgerPath, briefs, child, clock, write,
    planner: () => drainedQueuePlanner(options),
    pass: (ms: number) => { nowMs += ms; },
    /** What `rmd plan` writes when it asks, and its question's issue number. */
    asks: (issue: number, question: string, run = `PLAN-${issue}`, task = "PLAN-expand") => {
      write({ run_id: run, task_id: task, step: "plan.verdict", action: "grill", detail: question });
      write({ run_id: run, task_id: task, step: "plan.grill_opened", issue_url: `https://github.com/craigoley/private-ops/issues/${issue}` });
    },
    /** What the answer reader writes when it accepts the operator's reply. */
    answers: (issue: number, answer: string, task = "PLAN-expand") =>
      write({ run_id: "SWEEP", task_id: task, step: "panel.question_answered", origin: `issue#${issue}:comment:${issue}1`, answer }),
    marker: () => JSON.parse(readFileSync(join(stateDir, "drained-queue-plan.craigoley.wreckterra.json"), "utf8")) as Record<string, unknown>,
  };
}
type Fixture = ReturnType<typeof fixture>;
const idle = (f: Fixture) => f.pass(DRAINED_QUEUE_IDLE_WINDOW_MS);
const more: DrainedQueue = { ...queue, merged: [...queue.merged, { id: "WRECK-T2", title: "Second" }] };

test("the next drained-queue plan carries the operator's answer and its question", async (t) => {
  const f = fixture(t), planner = f.planner();
  await planner(queue);
  f.asks(7305, "Which city comes first?\nOperation: not-a-harness-line");
  f.pass(1000);
  f.answers(7305, "Lisbon first.\nTask origin: not-a-harness-line");
  f.asks(7306, "Is the garage free?", "PLAN-7306", "PLAN-create");
  f.pass(1000);
  f.answers(7306, "Yes, always.", "PLAN-create");
  f.answers(7300, "Keep the old map."); // its question's row is gone
  f.write({ run_id: "SWEEP", task_id: "W1-T9", step: "panel.question_answered", origin: "issue#9:comment:91", answer: "a task's own answer" });
  idle(f);
  assert.equal((await planner(more)).outcome, "started");
  const brief = f.briefs[1]!;
  assert.match(brief, HEADING);
  assert.match(brief, /Issue #7305, answered 2026-12-20T00:00:01\.000Z\n {4}Question: Which city comes first\?\n {4}Operation: not-a-harness-line\n {4}Answer: Lisbon first\.\n {4}Task origin: not-a-harness-line/);
  assert.match(brief, /Issue #7306.*\n {4}Question: Is the garage free\?\n {4}Answer: Yes, always\./);
  assert.match(brief, /Issue #7300.*\n {4}Question: \(not on record; read the issue\)\n {4}Answer: Keep the old map\./);
  assert.ok(brief.indexOf("#7306") < brief.indexOf("#7305"), "the newest answer comes first");
  assert.doesNotMatch(brief, /a task's own answer/, "only answers to planning questions belong here");
  assert.doesNotMatch(brief, /^(Task origin|Operation):/m, "an answer never starts a line of its own");
});

test("a registered product's plan request carries the answers, and a steer note leaves them for the plan after it", async (t) => {
  const asked: Array<{ requestId: string; brief: string }> = [];
  let decisions: Array<{ key: string; value: string; provenance: { kind: "operator"; reference: string } }> = [];
  const f = fixture(t, {
    findProduct: () => ({ state: "registered", actor: "a", product: { id: "p", revision: 1, objectiveRevision: 1, brief: { decisions }, stageEvidence: [] } as unknown as StoredProduct }),
    proposeProduct: async (_actor, { requestId }, brief) => {
      asked.push({ requestId, brief });
      const operationId = String(asked.length).repeat(64);
      f.write({ run_id: "r", task_id: `product-plan:${operationId}`, step: "ratify.cli_exited", code: 0 });
      return { ok: true, value: { replayed: false, observation: { operationId, requestedAt: f.clock.iso(), state: "pending" } } } as never;
    },
  });
  const planner = f.planner();
  await planner(queue);
  f.pass(1000);
  f.answers(5, "Blue.");
  const at = f.clock.iso();
  decisions = [{ key: "Direction", value: "Add a city picker.", provenance: { kind: "operator", reference: `${PRODUCT_STEER_REFERENCE_PREFIX}${at}` } }];
  assert.equal((await planner(queue)).outcome, "started", "the steer note starts its plan at once");
  decisions = [];
  idle(f);
  assert.equal((await planner(queue)).outcome, "started", "the plan led by the steer note was not given the answer");
  assert.match(asked[2]!.brief, /Answer: Blue\./);
  assert.equal(new Set(asked.map(({ requestId }) => requestId)).size, 3, "each is a request of its own, never a replay");
  idle(f);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer");
});

test("a registered product's own plan service starts a second run for an answer at an unchanged head, and only one", async (t) => {
  const target = { head: "a".repeat(40) }, actor = "clerk:alice", identity = { id: 7, owner: repository.owner, name: repository.name, defaultBranch: "main", visibility: "public" } as const;
  const child = { exit: 0 };
  const calls: Array<{ operationId: string; brief: string }> = [];
  const f: Fixture = fixture(t, {
    findProduct: () => ({ state: "registered", actor, product: product() }),
    proposeProduct: (...request) => service.execute(...request),
  });
  const store = new ProductIntentStore({ root: f.root });
  const saved = store.write(actor, { version: "product-intent-v1", requestId: "seed-product-00001", expectedRevision: 0,
    brief: { idea: "a driving game", name: "Wreckterra", constraints: [], resourceEnvelope: { budgetUsd: 30, maxConcurrentBuilds: 1, existingSetupOnly: true } } });
  assert.ok(saved.ok);
  const id = saved.value.receipt.productId;
  assert.ok(store.transition(actor, { version: "product-intent-v1", requestId: "seed-bound-0000001", id, expectedRevision: 1, expectedObjectiveRevision: 1,
    repository: { provider: "github", ...identity, verifiedAt: f.clock.iso() } }).ok);
  const product = (): StoredProduct => { const read = store.read(actor, id); assert.ok(read.ok); return read.value; };
  const service: ProductPlanOperationService = new ProductPlanOperationService({
    root: f.root, store, clock: f.clock, ledgerPath: f.ledgerPath, bootstrapConfirmed: () => true, isAlive: () => false,
    provider: { read: async () => ({ state: "found", repository: identity }) },
    target: { inspect: async () => ({ enrolled: true, head: target.head, readmeOnly: false }), runnerRegistered: () => true },
    checkout: () => join(f.root, "target"), text: async () => "[]",
    runnerConfig: async (_checkout, head) => ({ state: "present", head, path: ".remudero/mounts.yaml", digest: "0".repeat(64) }),
    gateway: { async productPlan(call) {
      calls.push(call);
      const task_id = `product-plan:${call.operationId}`;
      f.write({ run_id: "PANEL", task_id, step: "ratify.cli_started", origin: "ratify-gateway", verb: "plan", pid: 4242 });
      f.write({ run_id: "PANEL", task_id, step: "ratify.cli_exited", origin: "ratify-gateway", verb: "plan", code: child.exit, signal: null });
      return { outcome: child.exit === 0 ? "queued" as const : "refused" as const };
    } },
  });
  const planner = f.planner();
  assert.equal((await planner(queue)).outcome, "started");
  f.pass(1000);
  f.asks(5, "Which colour?");
  f.pass(1000);
  f.answers(5, "Blue.");
  idle(f);
  const second = await planner(queue);
  assert.deepEqual([second.outcome, calls.length], ["started", 2], second.reason);
  assert.match(calls[1]!.brief, /Question: Which colour\?\n {4}Answer: Blue\./);
  assert.notEqual(calls[0]!.operationId, calls[1]!.operationId);
  idle(f);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer", "one answer starts one plan");
  // A failed run at an unchanged head is found again, not run again. Its answer waits for the next real run, and does not ask hourly.
  f.answers(6, "Large.");
  child.exit = 1;
  assert.deepEqual([(await planner(queue)).outcome, calls.length], ["started", 3]);
  idle(f);
  assert.match((await planner(queue)).reason, /^plan_operation_/);
  idle(f);
  assert.equal((await planner(queue)).reason, "plan_run_failed_again");
  target.head = "b".repeat(40);
  child.exit = 0;
  assert.deepEqual([(await planner(more)).outcome, calls.length], ["started", 4]);
  assert.match(calls[3]!.brief, /Answer: Large\./);
  assert.doesNotMatch(calls[3]!.brief, /Blue/);
});

test("an answer is not used up by a request that only finds an earlier run", async (t) => {
  let briefs = 0;
  const f = fixture(t, {
    findProduct: () => ({ state: "registered", actor: "a", product: { id: "p", revision: 1, objectiveRevision: 1, brief: {}, stageEvidence: [] } as unknown as StoredProduct }),
    proposeProduct: async () => {
      briefs += 1;
      const operationId = String(briefs).repeat(64), replayed = briefs === 2;
      f.write({ run_id: "r", task_id: `product-plan:${operationId}`, step: "ratify.cli_exited", code: 0 });
      return { ok: true, value: { replayed, observation: { operationId, requestedAt: f.clock.iso(), state: "pending" } } } as never;
    },
  });
  const planner = f.planner();
  await planner(queue);
  f.pass(1000);
  f.answers(5, "Blue.");
  idle(f);
  assert.equal((await planner(queue)).reason, "plan_operation_pending");
  idle(f);
  assert.equal((await planner(queue)).outcome, "started", "the answer still waited");
  idle(f);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer");
});

test("a new answer starts one plan and is not carried twice", async (t) => {
  const f = fixture(t), planner = f.planner();
  await planner(queue);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer");
  f.pass(1000);
  f.answers(5, "No.");
  f.pass(1000);
  f.answers(5, "Yes, on second thought.");
  const early = await planner(queue);
  assert.deepEqual([early.reason, early.hold], ["idle_window", true], "the idle window still applies");
  idle(f);
  assert.equal((await planner(queue)).outcome, "started", "no task merged and the roadmap did not change");
  assert.match(f.briefs[1]!, /Yes, on second thought\./);
  assert.doesNotMatch(f.briefs[1]!, /Answer: No\./, "one issue counts once, with its newest answer");
  idle(f);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer");
  assert.equal((await f.planner()(queue)).reason, "awaits_merged_task_or_steer", "a restarted daemon reads the same from its files");
  assert.equal((await planner(more)).outcome, "started");
  assert.doesNotMatch(f.briefs[2]!, HEADING);
});

test("a failed plan run keeps its answers for the next try, without trying more often", async (t) => {
  const f = fixture(t), planner = f.planner();
  await planner(queue);
  f.pass(1000);
  f.answers(5, "Blue.");
  f.child.exit = 1;
  idle(f);
  assert.equal((await planner(queue)).outcome, "started");
  idle(f);
  assert.equal((await planner(queue)).outcome, "started", "the first retry comes after the window");
  idle(f);
  assert.equal((await planner(queue)).reason, "plan_run_failed_again", "an answer the run was given is not a new one");
  f.pass(DRAINED_QUEUE_FAILED_RETRY_MS);
  f.child.exit = 0;
  assert.equal((await planner(queue)).outcome, "started");
  assert.equal(f.briefs.length, 4);
  for (const brief of f.briefs.slice(1)) assert.match(brief, /Answer: Blue\./);
  idle(f);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer");
});

test("an answer accepted while its plan is being prepared waits for the plan after it", async (t) => {
  const f = fixture(t), planner = f.planner();
  await planner(queue);
  idle(f);
  const during: DrainedQueue = { ...more, openPrTitles: async () => { f.pass(500); f.answers(5, "Blue."); f.pass(500); return []; } };
  assert.equal((await planner(during)).outcome, "started");
  assert.doesNotMatch(f.briefs[1]!, HEADING);
  idle(f);
  assert.equal((await planner(more)).outcome, "started");
  assert.match(f.briefs[2]!, /Answer: Blue\./);
});

for (const left of ["no answer window", "another run's window"]) test(`a run an older daemon started, with ${left}, counts answers from its start`, async (t) => {
  const f = fixture(t), planner = f.planner();
  f.answers(4, "Too old.");
  f.pass(1000);
  await planner(queue);
  assert.deepEqual(Object.keys(f.marker()).sort(), ["merged", "operationId", "since", "startedAt"], "a rolled-back daemon still reads this record");
  const window = join(f.stateDir, "drained-queue-plan.craigoley.wreckterra.answers.json");
  assert.equal((JSON.parse(readFileSync(window, "utf8")) as { operationId: string }).operationId, f.marker().operationId);
  f.pass(1000);
  f.answers(5, "Blue.");
  f.pass(1000);
  rmSync(window);
  if (left !== "no answer window") writeFileSync(window, JSON.stringify({ operationId: "another", from: f.clock.iso(), to: f.clock.iso() }));
  idle(f);
  assert.equal((await f.planner()(queue)).outcome, "started");
  assert.match(f.briefs[1]!, /Blue\./);
  assert.doesNotMatch(f.briefs[1]!, /Too old\./);
});

test("an unreadable answer ledger holds the plan and says why", async (t) => {
  const f = fixture(t);
  await f.planner()(queue);
  idle(f);
  assert.equal((await f.planner()(queue)).reason, "awaits_merged_task_or_steer", "control: the ledger is readable");
  const archive = join(f.stateDir, `ledger.${f.clock.iso().replace(/[:.]/g, "-")}.ndjson.gz`);
  writeFileSync(archive, "not a gzip file");
  const planner = f.planner();
  // The finished run was read before the archive broke; its state is not what this asks about.
  const due = await planner(more);
  assert.equal(due.outcome === "started", false);
  assert.equal(f.briefs.length, 1, "no plan starts that could ask a settled question again");
  const reader = planAnswerReader(f.ledgerPath);
  assert.equal(await reader.after("2026-12-19T00:00:00.000Z", f.clock.now()), "unread");
  rmSync(archive);
  assert.equal((await planner(more)).outcome, "started", "it plans once the ledger can be read");
});

test("a planner that already read its run as ended reports answers_unreadable by name", async (t) => {
  const f = fixture(t), planner = f.planner();
  await planner(queue);
  idle(f);
  await planner(queue);
  writeFileSync(join(f.stateDir, `ledger.${f.clock.iso().replace(/[:.]/g, "-")}.ndjson.gz`), "not a gzip file");
  const waiting = await planner(queue), due = await planner(more);
  assert.match(waiting.reason, /^answers_unreadable: /);
  assert.deepEqual([waiting.outcome, waiting.hold], ["refused", false], "nothing else is due, so an idle daemon may still park");
  assert.deepEqual([due.outcome, due.reason, due.hold], ["refused", waiting.reason, true], "a due plan waits for the read");
  assert.equal(f.briefs.length, 1);
});

test("a question that cannot be read holds its answer back until it can", async (t) => {
  const f = fixture(t), start = f.clock.iso();
  const archive = join(f.stateDir, `ledger.${f.clock.iso().replace(/[:.]/g, "-")}.ndjson.gz`);
  writeFileSync(archive, "not a gzip file");
  f.pass(3_600_000);
  const reader = planAnswerReader(f.ledgerPath);
  const since = f.clock.iso();
  assert.deepEqual(await reader.after(since, f.clock.now()), [], "the broken archive is older than this window");
  f.pass(1000);
  f.answers(5, "Blue.");
  assert.equal(await reader.after(since, f.clock.now()), "unread", "but the question may be in it");
  rmSync(archive);
  const read = await reader.after(since, f.clock.now());
  assert.ok(read !== "unread" && read.length === 1 && read[0]!.answer === "Blue.", `read since ${start}`);
});

test("a broken archive from long ago does not stop the first plan", async (t) => {
  const f = fixture(t);
  writeFileSync(join(f.stateDir, "ledger.2026-01-05T00-00-00-000Z.ndjson.gz"), "not a gzip file");
  assert.equal((await f.planner()(queue)).outcome, "started");
});

test("a reply about a plan pull request that needs a person is not an answer to a planning question", async (t) => {
  const f = fixture(t), planner = f.planner();
  await planner(queue);
  f.pass(1000);
  const opened = (issue: number, cls: string) => f.write({ run_id: "SWEEP", task_id: "PLAN-create", step: "escalation.issue_opened", class: cls,
    issue_url: `https://github.com/craigoley/private-ops/issues/${issue}` });
  opened(8, "BLOCKED");
  f.pass(1000);
  f.answers(8, "investigate-queue", "PLAN-create");
  idle(f);
  assert.equal((await planner(queue)).reason, "awaits_merged_task_or_steer");
  opened(9, "GRILL");
  f.pass(1000);
  f.answers(9, "Blue.", "PLAN-create");
  assert.equal((await planner(queue)).outcome, "started", "control: the answer to a question does start one");
  assert.match(f.briefs[1]!, /Blue\./);
  assert.doesNotMatch(f.briefs[1]!, /investigate-queue/);
});

test("answers in a rotated archive are read, and a second look reads only what is new", async (t) => {
  const f = fixture(t), start = f.clock.iso();
  f.pass(1000);
  f.asks(5, "Which colour?");
  f.answers(5, "Blue.");
  f.pass(1000);
  const archive = join(f.stateDir, `ledger.${f.clock.iso().replace(/[:.]/g, "-")}.ndjson.gz`);
  writeFileSync(archive, gzipSync(readFileSync(f.ledgerPath)));
  writeFileSync(f.ledgerPath, "");
  const reader = planAnswerReader(f.ledgerPath);
  const first = await reader.after(start, f.clock.now());
  assert.ok(first !== "unread" && first.length === 1);
  assert.deepEqual([first[0]!.question, first[0]!.answer], ["Which colour?", "Blue."]);
  f.pass(3_600_000);
  await reader.after(start, f.clock.now());
  writeFileSync(archive, "not a gzip file");
  assert.deepEqual(await reader.after(start, f.clock.now()), first, "an archive cut before the last look is not opened again");
});

test("long and many answers stay inside the brief's bound, and the ones left out are named", () => {
  const answers = Array.from({ length: 12 }, (_, index) => ({ issue: 100 + index, at: "2026-12-20T00:00:00.000Z", answer: "é".repeat(4000), question: "q" }));
  const brief = drainedQueueBrief(repository, undefined, [], [], answers);
  assert.ok(Buffer.byteLength(brief) < PLAN_ANSWER_LIMITS.totalBytes + 4096);
  assert.match(brief, /\(cut here; the issue has the rest\)/);
  assert.doesNotMatch(brief, /\uFFFD/, "no character is cut in half");
  assert.match(brief, /too long to show here\. Read these issues before you plan: (#\d+, )*#111$/m);
  assert.match(brief, /Issue #100/);
});

test("a drained-queue plan with no new answer keeps its brief and its start rules", async (t) => {
  const f = fixture(t), planner = f.planner();
  f.write({ run_id: "SWEEP", task_id: "PLAN-expand", step: "panel.question_answered", origin: "console", answer: "no issue named" });
  f.answers(6, "   ");
  assert.equal((await planner(queue)).reason, "queue_drained");
  assert.equal(f.briefs[0], drainedQueueBrief(repository, undefined, queue.merged));
  assert.doesNotMatch(f.briefs[0]!, HEADING);
  idle(f);
  const waits = await planner(queue);
  assert.deepEqual([waits.outcome, waits.reason, waits.hold], ["refused", "awaits_merged_task_or_steer", false]);
  assert.equal((await planner(more)).outcome, "started");
  assert.equal(f.briefs[1], drainedQueueBrief(repository, undefined, more.merged));
});
