/**
 * W1-T18005 — AN APPROVAL THAT COULDN'T BE FILED IS FILED AGAIN WITHOUT A SECOND PRESS.
 *
 * On 2026-12-22 an approval was refused because an unrelated record on main named a dead task id. Its job was deleted with
 * the run, so the yes was spent for nothing. These fixtures press Approve over HTTP and drive the daemon's real pump, job
 * store and ledger reader; only the `bin/rmd` child is replaced, by one that writes the rows the real one writes.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";

import { daemonApprovalJobPump } from "#src/cli/commands/daemon.js";
import { APPROVAL_JOBS_DIR, approvalJobsWaiting, approvalWaitMs, currentApprovalSubject, judgeApproval, publishApprovalJob, queuedJobPath, queueApprovalJob, readApprovalJob, readApprovalProgress, returnedJobPath, type ApprovalJob } from "#src/lib/approval-jobs.js";
import { threadEventsForRow } from "#src/lib/inbox.js";
import { machineTokens, plainInboxMessage, plainWithApproval } from "#src/lib/inbox-plain.js";
import { listThreadViews } from "#src/lib/inbox-responder.js";
import { operatorThreadItemsOf } from "#src/lib/inbox-thread-items.js";
import { buildPanelGraphRoutes, inboxLanes, inboxListRow, ratifyCliGateway, type PanelGraphDeps, type RatifyCliTree } from "#src/lib/panel-graph.js";
import { createService } from "#src/lib/service.js";
import type { GitHub } from "#src/lib/status.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const WRITE_TOKEN = "approval-retry-write";
const ID = "P-18005";
const MINUTE = 60_000;
const OUTSIDE = "id reservation failed: the remote hung up";
const LINT = "plan-PR preflight refused the approve push: [plan-lint] W1-T901: a proof names no test";

const fragment = (title: string) => `
- id: W1-T900
  title: "${title}"
  repo: remudero
  depends_on: []
  type: implement
  verify: auto
  risk: medium
  status: queued
  attempts: 0
  origin: architect
  files: [src/lib/plan.ts]
  design: |
    NO-INVARIANTS: the fixture drafts one new task only; no prior behavior changes.
  acceptance:
    - claim: "the candidate does the thing"
      proof: "unit test: fixture X -> observable Y"
`;

const stateOf = (root: string) => join(root, "state");
const setDraft = (root: string, id: string, title: string) => writeFileSync(join(stateOf(root), "inbox-drafts.json"), JSON.stringify({ [id]:
  { proposalId: id, fragmentYaml: fragment(title), stampLine: `- ${id} (plan) — RATIFIED 2026-12-22 -> W1-T900.`, anchorFingerprint: "" } }));
const setRegistry = (root: string, ids: string[], summary = "a ready proposal") =>
  writeFileSync(join(stateOf(root), "inbox-proposals.json"), JSON.stringify({ proposals: ids.map((id) => ({ id, summary, evidenceAnchors: [] })) }));

function readyRoot(id = ID): string {
  const repo = gitRepo({ kind: "w18005-control-root" });
  mkdirSync(join(repo.dir, "plan"), { recursive: true });
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), "[]\n");
  mkdirSync(stateOf(repo.dir), { recursive: true });
  setRegistry(repo.dir, [id]);
  setDraft(repo.dir, id, "drafted task one");
  repo.git("add", "-A");
  repo.git("commit", "--quiet", "-m", "fixture");
  return repo.dir;
}

type Child = { rows?: Array<Record<string, unknown>>; code?: number; sha?: string };
/** A daemon whose approve child writes `children[n]`'s rows on its nth run. `later` brings the waiting job's next try closer,
 *  so every row and every job keeps the one real clock they are compared on. */
function daemon(root: string, children: Child[], id = ID) {
  const ledgerPath = join(stateOf(root), "ledger.ndjson");
  let runs = 0, sha = "";
  const spawn = (() => {
    const child = children[runs++] ?? {};
    const proc = Object.assign(new EventEmitter(), { pid: 50_000 + runs, unref() {} });
    for (const row of child.rows ?? []) appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), run_id: `APPROVE-${id}-${runs}`, task_id: id, lane: "approve", ...row })}\n`);
    setImmediate(() => proc.emit("exit", child.code ?? 1, null));
    return proc;
  }) as unknown as RatifyCliTree["spawn"];
  const gateway = ratifyCliGateway(root, join(stateOf(root), "logs"), { ledgerPath, spawn,
    freshTree: (action) => { sha = children[runs]?.sha ?? "a".repeat(40); return action({ path: join(root, "fresh-tree"), sha }); } });
  const logged: Array<Record<string, unknown>> = [];
  const later = (ms: number) => {
    const job = readApprovalJob(queuedJobPath(stateOf(root), id))!;
    publishApprovalJob(queuedJobPath(stateOf(root), id), { ...job, notBefore: new Date(Date.parse(job.notBefore!) - ms).toISOString() }, false);
  };
  const tick = async () => {
    const pump = daemonApprovalJobPump({ stateDir: stateOf(root), gateway, admit: () => undefined, runner: "daemon-1", held: () => false, intervalMs: 3_600_000,
      log: (step, extra) => { logged.push({ step, ...extra }); appendFileSync(ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), run_id: "DAEMON", step, ...extra })}\n`); } });
    pump.stop();
    await pump.settled();
  };
  return { gateway, tick, logged, runs: () => runs, later, ledgerPath };
}

const statusGithub: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const panelDeps = (root: string, ratify: PanelGraphDeps["ratify"]): PanelGraphDeps => ({ root, inboxRoot: root, planPath: join(root, "plan", "tasks.yaml"),
  ledgerPath: join(stateOf(root), "ledger.ndjson"), github: { prView: () => null }, statusGithub, ratify });

async function press(root: string, gateway: PanelGraphDeps["ratify"], proposalId = ID): Promise<number> {
  const server = createService({ tokens: { read: "approval-retry-read", write: WRITE_TOKEN }, routes: buildPanelGraphRoutes(panelDeps(root, gateway)) });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/v1/inbox/approve`, {
      method: "POST", headers: { authorization: `Bearer ${WRITE_TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ proposalId }),
    })).status;
  } finally { server.close(); }
}

const jobOf = (root: string, id = ID) => readApprovalJob(queuedJobPath(stateOf(root), id));
const steps = (d: ReturnType<typeof daemon>) => d.logged.map((row) => row.step);
const failed = (error: string, extra: Partial<Child> = {}): Child => ({ rows: [{ step: "approve.error", error }], ...extra });
const progressOf = (root: string, id = ID) => readApprovalProgress(stateOf(root), [{ id }])[id];

test("W1-T18005: an approval refused for a reason outside its draft is filed on a later try with one press", async () => {
  const root = readyRoot();
  const d = daemon(root, [failed(OUTSIDE), { rows: [{ step: "ratify.approved" }], code: 0 }]);
  assert.equal(await press(root, d.gateway), 200);

  await d.tick();
  assert.equal(d.runs(), 1);
  assert.equal(jobOf(root)?.tries, 1, "the approval is still in the queue after a refused filing");
  assert.equal(jobOf(root)?.refusal?.reason, OUTSIDE);
  assert.equal(approvalJobsWaiting(stateOf(root)), true, "an idle daemon stays up for it");

  d.later(4 * MINUTE);
  await d.tick();
  assert.equal(d.runs(), 1, "it waits before the next try");

  d.later(2 * MINUTE);
  await d.tick();
  assert.equal(d.runs(), 2);
  assert.deepEqual(readdirSync(join(stateOf(root), APPROVAL_JOBS_DIR)), [], "a filed approval leaves the queue");
  assert.equal(steps(d).filter((step) => step === "ratify.approval_retry_scheduled").length, 1);
});

test("W1-T18005: the wait grows after each refusal and the tries never run out", async () => {
  assert.deepEqual([1, 2, 3, 4, 7, 8, 500].map((tries) => approvalWaitMs(tries) / MINUTE), [5, 10, 20, 40, 320, 360, 360]);
  const root = readyRoot();
  const d = daemon(root, Array.from({ length: 12 }, () => failed("GitHub answered HTTP 502")));
  await press(root, d.gateway);
  for (let n = 1; n <= 12; n++) {
    await d.tick();
    assert.equal(d.runs(), n);
    assert.equal(jobOf(root)?.tries, n);
    const wait = Date.parse(jobOf(root)!.notBefore!) - Date.now();
    assert.ok(wait <= approvalWaitMs(n) && wait > approvalWaitMs(n) - MINUTE, `try ${n} waits ${approvalWaitMs(n)} ms, got ${wait}`);
    d.later(approvalWaitMs(n));
  }
});

test("W1-T18005: an approval never files a draft the operator did not approve", async () => {
  for (const change of ["draft", "summary"] as const) {
    const root = readyRoot();
    const d = daemon(root, [failed(OUTSIDE), { code: 0 }]);
    await press(root, d.gateway);
    await d.tick();
    if (change === "draft") setDraft(root, ID, "another task"); else setRegistry(root, [ID], "another question");
    assert.equal(progressOf(root), undefined, "the changed proposal is asked afresh at once");
    d.later(6 * MINUTE);
    await d.tick();
    assert.equal(d.runs(), 1, "the changed draft is not filed");
    assert.equal(jobOf(root), undefined);
    assert.equal(d.logged.at(-1)?.cause, "draft_changed");
    assert.equal(progressOf(root)?.state, "returned");
  }

  const root = readyRoot();
  const d = daemon(root, [{ code: 0 }]);
  await press(root, d.gateway);
  setDraft(root, ID, "another task");
  await d.tick();
  assert.equal(d.runs(), 0, "nor on its first run, when the draft changed while it was queued");
});

test("W1-T18005: a draft the same check refuses on two mains goes back to the operator with the reason", async () => {
  const root = readyRoot();
  const refuse = (id: string, sha: string): Child => ({ sha: sha.repeat(40), rows: [{ step: "approve.id_materialized", ids: [id] }, { step: "approve.error", error: LINT.replace("W1-T901", id) }] });
  const d = daemon(root, [refuse("W1-T901", "a"), refuse("W1-T902", "a"), refuse("W1-T903", "b")]);
  await press(root, d.gateway);
  await d.tick();
  d.later(6 * MINUTE);
  await d.tick();
  assert.equal(jobOf(root)?.tries, 2, "the same main proves nothing about the draft");
  d.later(11 * MINUTE);
  await d.tick();
  assert.equal(jobOf(root), undefined);
  assert.equal(existsSync(returnedJobPath(stateOf(root), ID)), true);
  assert.deepEqual([d.logged.at(-1)?.step, d.logged.at(-1)?.cause], ["ratify.approval_returned", "draft_refused"]);
  assert.match(progressOf(root)?.reason ?? "", /a proof names no test/);
  assert.equal(approvalJobsWaiting(stateOf(root)), false, "a returned approval keeps no daemon up");

  assert.equal(await press(root, d.gateway), 200);
  assert.equal(progressOf(root)?.state, "queued", "approving it again starts over");
});

test("W1-T18005: a decline, a new-draft request or a proposal that left the Inbox ends the waiting approval", async () => {
  for (const [cause, act] of [
    ["withdrawn", (root: string) => appendFileSync(join(stateOf(root), "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "panel.proposal_declined", task_id: ID })}\n`)],
    ["withdrawn", (root: string) => appendFileSync(join(stateOf(root), "ledger.ndjson"), `${JSON.stringify({ ts: new Date().toISOString(), step: "panel.proposal_reframe_requested", task_id: ID })}\n`)],
    ["left_inbox", (root: string) => setRegistry(root, [])],
  ] as const) {
    const root = readyRoot();
    const d = daemon(root, [failed(OUTSIDE), { code: 0 }]);
    await press(root, d.gateway);
    await d.tick();
    act(root);
    d.later(6 * MINUTE);
    await d.tick();
    assert.equal(d.runs(), 1);
    assert.deepEqual([d.logged.at(-1)?.step, d.logged.at(-1)?.cause], ["ratify.approval_ended", cause]);
    assert.deepEqual(readdirSync(join(stateOf(root), APPROVAL_JOBS_DIR)), []);
  }
});

test("W1-T18005: an approval filed by a run whose outcome was lost is not filed twice", async () => {
  const root = readyRoot();
  const d = daemon(root, [{ code: 1 }, { code: 0 }]);
  await press(root, d.gateway);
  await d.tick();
  assert.match(jobOf(root)?.refusal?.reason ?? "", /ended without an answer \(exit 1\)/);
  appendFileSync(d.ledgerPath, `${JSON.stringify({ ts: new Date().toISOString(), step: "ratify.approved", task_id: ID })}\n`);
  d.later(6 * MINUTE);
  await d.tick();
  assert.equal(d.runs(), 1);
  assert.equal(jobOf(root), undefined);
});

test("W1-T18005: a finding the fleet files itself is left to the fleet's own retry", async () => {
  const id = "followup:W1-T1-1:2026-12-22T00:00:00.000Z:0";
  const root = readyRoot(id);
  const d = daemon(root, [failed(OUTSIDE), failed(OUTSIDE)], id);
  queueApprovalJob(stateOf(root), d.ledgerPath, id);
  await d.tick();
  assert.equal(jobOf(root, id), undefined);
  assert.equal(d.logged.at(-1)?.cause, "fleet_retries");
  writeFileSync(join(stateOf(root), "FLEET_LANE_OFF-followup"), "");
  queueApprovalJob(stateOf(root), d.ledgerPath, id);
  await d.tick();
  assert.equal(jobOf(root, id)?.tries, 1, "with that lane switched off the approval is kept here");
});

test("W1-T18005: the Inbox shows an approval that is being tried again as waiting on the fleet", async () => {
  const root = readyRoot();
  const d = daemon(root, [failed(OUTSIDE)]);
  const proposal = currentApprovalSubject(stateOf(root), ID)!.proposal;
  const classification = { proposalId: ID, state: "ready" as const, reasons: [], draft: JSON.parse(readFileSync(join(stateOf(root), "inbox-drafts.json"), "utf8"))[ID] };
  const show = () => {
    const stores = { fleetDecisions: {}, plainMessages: {}, approvals: readApprovalProgress(stateOf(root), [proposal]) };
    const lanes = inboxLanes({ proposals: [proposal], classifications: [classification], ledgerLines: Object.assign([], { torn: 0, present: true }), stores }, root);
    const [thread] = listThreadViews(operatorThreadItemsOf({ proposals: [proposal], classifications: [classification], stores }, {}), new Map(), {});
    return { item: lanes.ready[0]!, asks: lanes.counts.needsYou.ready, attention: thread!.attention, waitingOn: thread!.waitingOn };
  };
  const before = show();
  assert.deepEqual([before.asks, before.attention, before.item.approval], [1, "decision", undefined], "never pressed: it asks");

  await press(root, d.gateway);
  assert.equal(show().item.approval?.state, "queued");
  await d.tick();
  const waiting = show();
  assert.deepEqual([waiting.asks, waiting.attention, waiting.waitingOn], [0, "awaiting_daemon", "daemon"]);
  assert.deepEqual([waiting.item.approval?.state, waiting.item.approval?.tries, waiting.item.approval?.reason], ["waiting", 1, OUTSIDE]);
  assert.equal(waiting.item.approval?.nextTryAt, jobOf(root)?.notBefore);
  assert.match(waiting.item.plain.whatHappened, /^You approved this\. .*try again by itself/);
  assert.equal(waiting.item.plain.whatWeNeed, "Nothing. Your approval is kept.");
  assert.deepEqual(inboxListRow(waiting.item).approval, waiting.item.approval, "the list carries it too");

  setDraft(root, ID, "another task");
  d.later(6 * MINUTE);
  await d.tick();
  const back = show();
  assert.deepEqual([back.asks, back.attention, back.item.approval?.state], [1, "decision", "returned"], "handed back: it asks again");

  for (const state of ["queued", "running", "waiting", "returned"] as const) {
    const plain = plainWithApproval(plainInboxMessage(proposal, {}), { state, approvedAt: "2026-12-22T20:00:00.000Z", tries: 1 });
    assert.deepEqual(machineTokens(`${plain.whatHappened} ${plain.whatWeNeed} ${plain.ifNothingHappens}`), []);
  }
  const event = (step: string) => threadEventsForRow({ step, ts: "2026-12-22T20:00:00.000Z", run_id: "D", task_id: ID, reason: "why" }).map((e) => e.text);
  assert.deepEqual(event("ratify.approval_retry_scheduled"), ["The fleet could not file this yet and will try again by itself: why"]);
  assert.deepEqual(event("ratify.approval_returned"), ["Your approval was not used, so this needs your decision again: why"]);
});

test("W1-T18005: a press while an approval waits approves what is there now and tries at once", async () => {
  const root = readyRoot();
  const d = daemon(root, [failed(OUTSIDE), { code: 0 }]);
  await press(root, d.gateway);
  await d.tick();
  setDraft(root, ID, "another task");
  assert.equal(await press(root, d.gateway), 200);
  assert.deepEqual([jobOf(root)?.tries, jobOf(root)?.notBefore], [undefined, undefined]);
  await d.tick();
  assert.equal(d.runs(), 2, "the newly approved draft is filed without waiting");
});

test("W1-T18005: a press on an undrafted proposal is tied to the draft it asked for", async () => {
  const root = readyRoot();
  writeFileSync(join(stateOf(root), "inbox-drafts.json"), "{}");
  const d = daemon(root, [failed(OUTSIDE), { code: 0 }]);
  queueApprovalJob(stateOf(root), d.ledgerPath, ID);
  setDraft(root, ID, "the draft it asked for");
  await d.tick();
  assert.equal(jobOf(root)?.subject?.draft, currentApprovalSubject(stateOf(root), ID)?.subject.draft);
  setDraft(root, ID, "a later draft");
  d.later(6 * MINUTE);
  await d.tick();
  assert.equal(d.runs(), 1);
});

test("W1-T18005: an unreadable Inbox never costs the approval", async () => {
  const root = readyRoot();
  const d = daemon(root, [{ code: 0 }]);
  await press(root, d.gateway);
  const registry = join(stateOf(root), "inbox-proposals.json"), good = readFileSync(registry, "utf8");
  writeFileSync(registry, "{torn");
  await d.tick();
  assert.equal(d.runs(), 0);
  assert.match(jobOf(root)?.refusal?.reason ?? "", /could not be read: the proposal registry cannot be read/);
  writeFileSync(registry, good);
  d.later(6 * MINUTE);
  await d.tick();
  assert.equal(d.runs(), 1);
  assert.equal(jobOf(root), undefined);
});

test("W1-T18005: a finished run is judged from its own rows", () => {
  const subject = { proposal: "p", draft: "d" }, at = "2026-12-22T20:00:00.000Z";
  const job: ApprovalJob = { version: "approval-job-v1", proposalId: "verify-human:W1-T5", queuedAt: at, startedAt: at, subject };
  const judge = (...rows: Array<Record<string, unknown>>) => judgeApproval(job, rows.map((row) => ({ ts: at, task_id: job.proposalId, ...row })), { subject, fleetRetries: false });
  assert.deepEqual(judge({ step: "approve.release_refused", task_id: "W1-T5" }), { next: "ended", cause: "fleet_retries" }, "the stuck-state gardener re-runs a refused release");
  assert.deepEqual(judge({ step: "ratify.approve_refused", state: "retired", reason: "gone" }), { next: "ended", cause: "withdrawn" });
  assert.equal(judge({ step: "ratify.approve_refused", state: "not_ready", reason: "stale" }).next, "retry", "one refusal of the draft is tried once more");
  assert.deepEqual(judge({ step: "ratify.cli_exited", verb: "approve", code: null, signal: "SIGKILL" }), { next: "retry", reason: "the approve run ended without an answer (exit SIGKILL)" });
  assert.deepEqual(judge({ step: "ratify.approved", ts: "2026-12-21T00:00:00.000Z" }).next, "retry", "a row from before the press is not this approval's");
});
