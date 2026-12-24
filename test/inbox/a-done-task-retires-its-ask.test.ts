import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { readPersistedInbox } from "#src/lib/fleet-lane.js";
import { defaultInboxGardenerPorts, runInboxGardener, INBOX_RECORD_LIST_HOLD_MS, INBOX_RECORD_LISTED_STEP } from "#src/lib/inbox-gardener.js";
import { readInboxGardenerStore, restoreInboxRetirement, validInboxTerminalProof, type InboxGardenerScope, type InboxTerminalProof } from "#src/lib/inbox-retirement.js";
import { appendThreadMessage, inboxThreadIdentity } from "#src/lib/inbox-thread.js";
import type { OpsCatalogSnapshot } from "#src/lib/ops-catalog-source.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { world } from "#test/helpers/why-me-world.js";

// W1-T13480. OBSERVED 2026-12-23: 93 of the 98 task asks in the Inbox were about tasks whose own record already settled them
// (81 finished, 12 released), and most of those records are only in the private plan, which the clean-up never read.
const record = (id: string, status: string, extra = "", verify = "human") =>
  `- id: ${id}\n  title: Human check for ${id}\n  repo: core\n  depends_on: []\n  type: implement\n  verify: ${verify}\n  status: ${status}\n${extra}`;
const DONE = "W1-T1400", REPLIED = "W1-T1401";
const MERGED = "W1-T1410", WITHDRAWN = "W1-T1411", RELEASED = "W1-T1412", WAITING = "W1-T1413", HELD = "W1-T1414", LEFTOVER = "W1-T1415";
const UNKNOWN = "W1-T1499";
const ASK = { done: `verify-human:${DONE}`, replied: `machine-judge:${REPLIED}`, merged: `machine-judge:${MERGED}`, withdrawn: `verify-human:${WITHDRAWN}`,
  released: `machine-judge:${RELEASED}`, waiting: `machine-judge:${WAITING}`, held: `machine-judge:${HELD}`, leftover: `machine-judge:${LEFTOVER}`,
  unknown: `verify-human:${UNKNOWN}` } as const;
const CLOSES = [ASK.done, ASK.merged, ASK.withdrawn, ASK.released, ASK.leftover].sort();
const OPS: Record<string, string> = {
  [MERGED]: record(MERGED, "merged"),
  [WITHDRAWN]: record(WITHDRAWN, "blocked", "  retirement: withdrawn\n"),
  [RELEASED]: record(RELEASED, "queued", "", "auto"),
  [WAITING]: record(WAITING, "queued"),
  [HELD]: record(HELD, "queued", "  dispatch_hold: true\n", "auto"),
  [LEFTOVER]: record(LEFTOVER, "merged", "  dispatch_hold: true\n"),
};

function opsCatalog(records: Record<string, string>): OpsCatalogSnapshot {
  const tasks = Object.entries(records).flatMap(([id, yaml]) => parseTasksFromYaml(yaml, `tasks.d/${id}.yaml`));
  return { outcome: "ok", plan: { tasks, byId: new Map(tasks.map(task => [task.id, task])) }, counts: { shards: tasks.length, bytes: 0 } as OpsCatalogSnapshot["counts"],
    binding: { repositoryId: 1, ref: "refs/heads/main", commit: "a".repeat(40), tasksYamlBlob: "b".repeat(40), shardTreeSha: "c".repeat(40),
      shardBlobs: Object.fromEntries(Object.keys(records).map((id, i) => [`${id}.yaml`, String(i % 10).repeat(40)])) } };
}

async function fixture(t: Parameters<typeof world>[0], publicRecords = "") {
  const w = await world(t), git = gitRepo({ kind: "inbox-task-record" });
  t.after(() => git.cleanup());
  appendFileSync(w.planPath, publicRecords); // in the plan that the snapshot reads too, so the older closing rule may act on it
  mkdirSync(join(git.dir, "plan"));
  const planPath = join(git.dir, "plan", "tasks.yaml");
  const commit = (doneStatus: string) => {
    writeFileSync(planPath, readFileSync(w.planPath, "utf8") + record(DONE, doneStatus) + record(REPLIED, "done"));
    git.git("add", "plan/tasks.yaml"); git.git("commit", "-m", `the record says ${doneStatus}`);
  };
  commit("done");
  const registry = JSON.parse(readFileSync(w.registry, "utf8")) as { proposals: Array<Record<string, unknown>> };
  const add = (ids: readonly string[]) => {
    for (const id of ids) registry.proposals.push({ id, summary: `This still needs a person (${id})`, evidenceAnchors: [] });
    writeFileSync(w.registry, JSON.stringify(registry));
  };
  add(Object.values(ASK));
  appendThreadMessage(inboxThreadIdentity(ASK.replied), "reply", "Wait, I still need to look at this", { threadStorePath: join(w.state, "inbox-threads.jsonl") });
  await w.refresh();
  const now = Date.now(), scope: InboxGardenerScope = { repository: w.repository, instance: w.instance, root: w.root };
  const ops = { records: { ...OPS }, readable: true };
  /** One pass, `hours` after the first. No later pass has a fresh snapshot, so only the records can close an ask. */
  const pass = async (hours: number, mode: "act" | "shadow" = "act") => {
    const clock = fixedClock(now + hours * 3_600_000);
    const ports = defaultInboxGardenerPorts({ stateDir: w.state, scope, planPath, codeSha: "d".repeat(40), clock, githubJson: async () => [],
      opsSnapshot: async () => { if (!ops.readable) throw new Error("the private plan cannot be reached"); return opsCatalog(ops.records); } });
    return await runInboxGardener({ stateDir: w.state, scope, ports, mode, clock }) as Record<string, unknown>;
  };
  const store = () => { const read = readInboxGardenerStore(w.state, scope); return read.state === "observed" ? read.store : assert.fail("store observed"); };
  const closed = () => store().events.filter(e => e.receipt.kind === "retire").map(e => e.receipt.scope.proposalId).sort();
  const shown = (id: string) => readPersistedInbox(w.state)!.classifications.find(c => c.proposalId === id);
  const listed = () => readFileSync(join(w.state, "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
    .filter(row => row.step === INBOX_RECORD_LISTED_STEP);
  return { ...w, scope, ops, add, commit, pass, store, closed, shown, listed, planPath, now };
}

test("W1-T13480 criterion 1: an ask closes once its task's own record is merged, done, withdrawn or released, in either plan", async t => {
  const f = await fixture(t);
  assert.equal(f.shown(ASK.done)?.state === "retired", false, "positive control: the ask starts open");
  await f.pass(0);
  assert.equal((await f.pass(25)).record_retired, CLOSES.length);
  assert.deepEqual(f.closed(), CLOSES);
  const done = f.store().events.find(e => e.receipt.scope.proposalId === ASK.done)!;
  assert.match(done.reason, /says it is done/);
  assert.match(f.store().events.find(e => e.receipt.scope.proposalId === ASK.released)!.reason, /released to the fleet/);
  assert.equal(f.store().events.every(e => e.mirrored), true, "each closing is in the ledger and in its thread");
  await f.refresh();
  for (const id of CLOSES) assert.equal(f.shown(id)?.state, "retired", id);
  // The proof itself: a finished task's record, for that task's ask alone.
  const proposal = { id: ASK.done, summary: "", evidenceAnchors: [] }, proof = done.proof;
  assert.equal(validInboxTerminalProof(proof, f.scope, proposal), true);
  assert.equal(validInboxTerminalProof({ ...proof, taskId: MERGED } as InboxTerminalProof, f.scope, proposal), false);
  assert.equal(validInboxTerminalProof({ ...proof, retirement: "queued" } as InboxTerminalProof, f.scope, proposal), false);
  const { byRecord: _mark, ...unmarked } = proof as Extract<InboxTerminalProof, { kind: "plan-retirement" }>;
  assert.equal(validInboxTerminalProof(unmarked, f.scope, proposal), false, "done is not a plan retirement");
});

test("W1-T13480 criterion 2: a record that goes back from done to queued opens its ask again", async t => {
  const f = await fixture(t);
  await f.pass(0); await f.pass(25);
  f.commit("queued");
  assert.equal((await f.pass(26)).record_reopened, 1);
  await f.refresh();
  assert.equal(f.shown(ASK.done)?.retirement?.state, "restored_for_review");
  assert.equal(f.shown(ASK.merged)?.state, "retired", "the other asks stay closed");
  f.commit("done");
  assert.equal((await f.pass(27)).record_reopened, undefined);
  await f.refresh();
  assert.equal(f.shown(ASK.done)?.state, "retired", "and it closes again with the record");
  assert.equal(f.closed().filter(id => id === ASK.done).length, 1);
});

test("W1-T13480 criterion 3: an ask that a person must still answer stays open", async t => {
  const f = await fixture(t);
  await f.pass(0);
  const result = await f.pass(25);
  for (const id of [ASK.waiting, ASK.held, ASK.replied, ASK.unknown, "verify-human:W1-T216"]) assert.equal(f.closed().includes(id), false, id);
  assert.deepEqual(result.record_left, [ASK.unknown], "an ask whose task is in no plan is named");
  // One that a person brought back is not closed again.
  const event = f.store().events.find(e => e.receipt.scope.proposalId === ASK.merged)!;
  const restored = await restoreInboxRetirement(f.state, f.scope, { proposalId: ASK.merged, retirementId: event.receipt.id, snapshotKey: event.receipt.snapshotKey,
    taskId: MERGED, reason: "Look at this one again" }, "operator:alice", "restore-record-0001", fixedClock(f.now + 26 * 3_600_000).iso());
  assert.equal("status" in restored && restored.status, 200);
  assert.equal((await f.pass(27)).record_retired, 0);
  await f.refresh();
  assert.equal(f.shown(ASK.merged)?.retirement?.state, "restored_for_review");
});

test("W1-T13480 criterion 4: a pass that lacks a source closes what the others prove and names what it left", async t => {
  const f = await fixture(t);
  await f.pass(0);
  f.ops.readable = false;
  // The snapshot is 25 hours old and the whole ledger is gone, so the rest of the pass cannot run at all.
  renameSync(join(f.state, "ledger.ndjson"), join(f.state, "kept-aside"));
  const partial = await f.pass(25);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.record_sources_missing, ["ops-plan: Error: the private plan cannot be reached"]);
  assert.deepEqual([...(partial.record_left as string[])].sort(), Object.values(ASK).filter(id => ![ASK.done, ASK.replied].includes(id as never)).sort());
  assert.deepEqual(f.closed(), [ASK.done], "the public plan's own record still closes its ask");
  f.ops.readable = true;
  renameSync(join(f.state, "ledger.ndjson"), join(f.state, "written-meanwhile"));
  renameSync(join(f.state, "kept-aside"), join(f.state, "ledger.ndjson"));
  await f.pass(26);
  assert.deepEqual(f.closed(), CLOSES);
  // One record that differs from its commit leaves only its own ask open.
  const g = await fixture(t);
  await g.pass(0);
  appendFileSync(g.planPath, "# not committed\n");
  const unproven = (await g.pass(25)).record_unproven as Array<{ ask: string; reason: string }>;
  assert.deepEqual(unproven.map(u => u.ask), [ASK.done]);
  assert.match(unproven[0]!.reason, /differs from its authoritative committed blob/);
  assert.deepEqual(g.closed(), CLOSES.filter(id => id !== ASK.done));
});

test("W1-T13480 criterion 5: the first pass only lists what it would close, and nothing closes for a day", async t => {
  const f = await fixture(t);
  f.ops.readable = false;
  await f.pass(0);
  assert.deepEqual(f.listed(), [], "a pass without the private plan has no full list yet");
  f.ops.readable = true;
  assert.equal((await f.pass(1)).record_closable, CLOSES.length);
  assert.deepEqual(f.listed().map(row => row.task_id).sort(), CLOSES);
  assert.equal(f.listed().find(row => row.task_id === ASK.withdrawn)?.record, "withdrawn");
  assert.equal(f.listed()[0]?.closes_from, fixedClock(f.now + 3_600_000 + INBOX_RECORD_LIST_HOLD_MS).iso());
  await f.pass(24.9);
  assert.deepEqual(f.closed(), []);
  await f.pass(25.1, "shadow");
  assert.deepEqual(f.closed(), [], "shadow mode closes nothing");
  await f.pass(25.1);
  assert.deepEqual(f.closed(), CLOSES);
  assert.equal(f.listed().length, CLOSES.length, "the list is written once");
});

// W1-T18548. OBSERVED 2026-12-24: 14 asks named machine-judge-release:<task> were open, and every one of their tasks was settled.
const release = (id: string) => `machine-judge-release:${id}`;
const RELEASES = [MERGED, WITHDRAWN, RELEASED, LEFTOVER, DONE].map(release).sort();

test("W1-T18548 criterion 1: a leftover release ask closes with its task's record, a day after its own list", async t => {
  const f = await fixture(t);
  await f.pass(0); await f.pass(25);
  assert.deepEqual(f.closed(), CLOSES, "the first list and its day are over");
  f.add(RELEASES);
  await f.refresh();
  await f.pass(30);
  const listed = f.listed().filter(row => String(row.task_id).startsWith("machine-judge-release:"));
  assert.deepEqual(listed.map(row => row.task_id).sort(), RELEASES);
  assert.equal(listed[0]?.closes_from, fixedClock(f.now + 30 * 3_600_000 + INBOX_RECORD_LIST_HOLD_MS).iso());
  await f.pass(53.9);
  assert.deepEqual(f.closed(), CLOSES, "no release ask closes on the day of the first list");
  assert.equal((await f.pass(54.1)).record_retired, RELEASES.length);
  assert.deepEqual(f.closed(), [...CLOSES, ...RELEASES].sort());
  await f.refresh();
  for (const id of RELEASES) assert.equal(f.shown(id)?.state, "retired", id);
  assert.equal(f.listed().length, CLOSES.length + RELEASES.length, "each ask is listed once");
});

test("W1-T18548 criterion 2: a release ask whose task still waits for a person stays open", async t => {
  const f = await fixture(t), open = [WAITING, HELD, UNKNOWN, "W1-T216", REPLIED].map(release);
  f.add([...open, release(MERGED)]);
  appendThreadMessage(inboxThreadIdentity(release(REPLIED)), "reply", "Wait, I still need to look at this", { threadStorePath: join(f.state, "inbox-threads.jsonl") });
  await f.refresh();
  await f.pass(0); await f.pass(25);
  assert.equal(f.closed().includes(release(MERGED)), true, "positive control: a settled one closes in the same pass");
  for (const id of open) assert.equal(f.closed().includes(id), false, id);
});

test("W1-T18548 criterion 3: nothing but the listed record closes a release ask", async t => {
  const RETIRED = "W1-T1420", f = await fixture(t, record(RETIRED, "blocked", "  retirement: withdrawn\n"));
  f.add([`verify-human:${RETIRED}`, release(RETIRED)]);
  await f.refresh();
  await f.pass(0);
  assert.deepEqual(f.closed(), [`verify-human:${RETIRED}`], "the older rule closes the verify-human ask at once and leaves the release ask");
  const proof = f.store().events[0]!.proof, ask = { id: release(RETIRED), summary: "", evidenceAnchors: [] };
  assert.equal(validInboxTerminalProof(proof, f.scope, ask), false);
  assert.equal(validInboxTerminalProof({ ...proof, byRecord: true } as InboxTerminalProof, f.scope, ask), true);
  await f.pass(25);
  assert.equal(f.closed().includes(release(RETIRED)), true);
});
