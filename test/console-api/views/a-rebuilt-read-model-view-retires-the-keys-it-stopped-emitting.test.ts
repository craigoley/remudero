/**
 * W1-T17098: a rebuilt read-model view retires the keys it stopped emitting, so superseded Inbox thread-list pages
 * leave serve's memory.
 *
 * Before the fix, only a view that declared `inputsFingerprint` retired a key its rebuild no longer emitted. The
 * `inbox-threads` view declares none and keys every page after the first by a cursor bound to the list's identity,
 * so every list change left the old list's pages behind: in serve's memory, in the home store, and in every warm boot
 * that loaded the store. These tests drive the real ticker and read the real home store as a warm boot does.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock, type Clock } from "#src/lib/clock.js";
import { appendThreadMessage, inboxThreadIdentity } from "#src/lib/inbox-thread.js";
import { inboxThreadStoreFile } from "#src/lib/inbox-thread-view.js";
import {
  createInboxThreadsView, INBOX_THREADS_VIEW_NAME, inboxThreadsViewKey, validateInboxThreadsRequest, type InboxThreadsViewData,
} from "#src/lib/inbox-threads-view.js";
import { refreshInboxClassification } from "#src/lib/inbox-view.js";
import type { Proposal } from "#src/lib/inbox.js";
import type { PanelGraphDeps } from "#src/lib/panel-graph.js";
import { flushReadModelTransactions } from "#src/lib/read-model-db.js";
import {
  createReadModelTicker, loadCommittedViewBodies, readModelSwitchesPath,
  type ReadModelBodyEntry, type ReadModelView, type ReadModelWorkerMessage,
} from "#src/lib/read-model-worker.js";
import type { ViewBodyEntry, ViewBodySource } from "#src/lib/views.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { closeReadModelFixture, readModelFixtureDir } from "#test/helpers/read-model-fixture.js";

/** What serve holds after the worker's messages: each key's newest body, less every key the worker dropped. */
function held(messages: ReadModelWorkerMessage[], view: string): Map<string, ReadModelBodyEntry> {
  const bodies = new Map<string, ReadModelBodyEntry>();
  for (const m of messages) {
    if (m.type === "body" && m.entry.view === view) bodies.set(m.entry.key, m.entry);
    if (m.type === "drop" && m.view === view) bodies.delete(m.key);
  }
  return bodies;
}

/** The keys a warm boot would load for `view` from the home store. */
async function stored(stateDir: string, view: string): Promise<string[]> {
  await flushReadModelTransactions();
  const loaded = loadCommittedViewBodies(stateDir, "core");
  assert.equal(loaded.reason, undefined, "control: the home store was readable");
  return loaded.bodies.filter((entry) => entry.view === view).map((entry) => entry.key).sort();
}

const okData = (entry: ReadModelBodyEntry | undefined) => {
  const data = entry?.body.data as InboxThreadsViewData | undefined;
  assert.equal(data?.state, "ok", JSON.stringify(data));
  return data as Extract<InboxThreadsViewData, { state: "ok" }>;
};

/** A real classified inbox of more than one page of threads, as serve's slow lane persists it. */
async function inbox(t: TestContext) {
  const COUNT = 130;
  const repository = gitRepo({ seedCommit: false, kind: "inbox-threads-retire" }), root = repository.dir;
  mkdirSync(join(root, "state"));
  mkdirSync(join(root, "plan"));
  const stateDir = join(root, "state");
  const planPath = join(root, "plan/tasks.yaml"), ledgerPath = join(stateDir, "ledger.ndjson");
  const proposals: Proposal[] = Array.from({ length: COUNT }, (_, i) => ({ id: `ruling:retire-${String(i).padStart(3, "0")}`, summary: `Ruling ${i}: which policy applies?`, evidenceAnchors: [] }));
  writeFileSync(planPath, "[]\n");
  writeFileSync(ledgerPath, "");
  repository.git("add", "plan/tasks.yaml");
  repository.git("commit", "-qm", "fixture plan");
  writeFileSync(join(stateDir, "inbox-proposals.json"), JSON.stringify({ proposals }));
  const deps: PanelGraphDeps = { root, inboxRoot: root, planPath, ledgerPath, github: { prView: () => null }, statusGithub: fakeGitHub(),
    inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true, ratify: { approve: () => undefined, reframe: () => undefined },
    inboxAuditScope: { instance: "core", repository: "owner/core" } };
  const write = (i: number, role: "escalation" | "reply", body: string, ts: number) =>
    appendThreadMessage(inboxThreadIdentity(proposals[i]!.id), role, body, { threadStorePath: inboxThreadStoreFile(root), now: () => ts });
  const now = systemClock.now();
  for (let i = 0; i < COUNT; i += 3) write(i, "escalation", `Which policy should ruling ${i} use?`, now - 60_000 + i);
  await refreshInboxClassification(deps, {}, systemClock);
  return { root, write };
}

test("W1-T17098 criterion 1: a rebuilt inbox-threads list retires the old list's pages from serve's memory and the home store", async (t) => {
  const f = await inbox(t);
  let at = systemClock.now();
  const clock: Clock = { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString() };
  const stateDir = readModelFixtureDir(t, "inbox-threads-retire-rm");
  const ledgerDir = join(stateDir, "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(join(ledgerDir, "ledger.ndjson"), "");
  const messages: ReadModelWorkerMessage[] = [];
  const view = createInboxThreadsView({ inboxRoot: f.root });
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, holder: "inbox-threads-retire",
    oracle: "off", views: [view], post: (m) => void messages.push(m) });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  const tick = (n: number) => { for (let i = 0; i < n; i++) { ticker.tick(); at += 1_000; } };
  tick(2);
  const before = held(messages, INBOX_THREADS_VIEW_NAME);
  const oldList = okData(before.get(inboxThreadsViewKey()));
  const oldCursor = oldList.page.nextCursor;
  assert.ok(oldCursor, "positive control: the list spans more than one page");
  assert.ok(before.size > 1 && before.has(inboxThreadsViewKey(oldCursor)), "positive control: a page-2 body is held");
  const oldKeys = [...before.keys()].sort();
  assert.deepEqual(await stored(stateDir, INBOX_THREADS_VIEW_NAME), oldKeys, "positive control: the store holds the first list's pages");

  // A reply moves the list: every page after the first gets a new cursor key.
  f.write(1, "reply", "A new answer.", systemClock.now());
  tick(2);
  const after = held(messages, INBOX_THREADS_VIEW_NAME);
  const newList = okData(after.get(inboxThreadsViewKey()));
  assert.notEqual(newList.threadListKey, oldList.threadListKey, "control: the list moved");
  const stale = oldKeys.filter((key) => key !== inboxThreadsViewKey());
  assert.ok(stale.length > 0 && stale.every((key) => !after.has(key)), "serve holds none of the old list's later pages");
  // Every held key is on the new list's one cursor chain, from the first page.
  const chain: string[] = [];
  for (let key: string | undefined = inboxThreadsViewKey(); key !== undefined;) {
    chain.push(key);
    const page = okData(after.get(key));
    assert.equal(page.threadListKey, newList.threadListKey);
    key = page.page.nextCursor === undefined ? undefined : inboxThreadsViewKey(page.page.nextCursor);
  }
  assert.deepEqual([...after.keys()].sort(), chain.sort(), "serve holds exactly the new list's pages");
  assert.deepEqual(await stored(stateDir, INBOX_THREADS_VIEW_NAME), chain.sort(), "a warm boot loads exactly the new list's pages");
});

test("W1-T17098 criterion 2: a Console client holding the old list's page-2 cursor gets 409 restartRequired and recovers from page 1", async (t) => {
  const f = await inbox(t);
  let at = systemClock.now();
  const clock: Clock = { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString() };
  const stateDir = readModelFixtureDir(t, "inbox-threads-restart-rm");
  const ledgerDir = join(stateDir, "ledger");
  mkdirSync(ledgerDir, { recursive: true });
  writeFileSync(join(ledgerDir, "ledger.ndjson"), "");
  const messages: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, holder: "inbox-threads-restart",
    oracle: "off", views: [createInboxThreadsView({ inboxRoot: f.root })], post: (m) => void messages.push(m) });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  const tick = (n: number) => { for (let i = 0; i < n; i++) { ticker.tick(); at += 1_000; } };
  // Serve's body source over what it holds, as GET /v1/views/inbox-threads reads it.
  const source = (): Pick<ViewBodySource, "body"> => {
    const bodies = held(messages, INBOX_THREADS_VIEW_NAME);
    return { body: (name, key = "") => name === INBOX_THREADS_VIEW_NAME ? bodies.get(key) as unknown as ViewBodyEntry | undefined : undefined };
  };
  tick(2);
  const cursor = okData(held(messages, INBOX_THREADS_VIEW_NAME).get(inboxThreadsViewKey())).page.nextCursor;
  assert.ok(cursor, "positive control: the first page names a second");
  assert.equal(validateInboxThreadsRequest(new URLSearchParams({ cursor }), source()), undefined, "control: the open client's cursor is served before the list moves");

  f.write(1, "reply", "A new answer.", systemClock.now());
  tick(2);
  assert.ok(messages.some((m) => m.type === "drop" && m.view === INBOX_THREADS_VIEW_NAME && m.key === inboxThreadsViewKey(cursor)),
    "control: the page the client holds a cursor to was retired");
  const refused = validateInboxThreadsRequest(new URLSearchParams({ cursor }), source());
  assert.equal(refused?.status, 409, JSON.stringify(refused));
  assert.equal(refused?.error, "inbox_snapshot_changed");
  assert.equal(refused?.restartRequired, true);
  // The Console restarts at page 1: it is accepted and held, and its own cursor leads to a held page.
  assert.equal(validateInboxThreadsRequest(new URLSearchParams(), source()), undefined);
  const first = okData(source().body(INBOX_THREADS_VIEW_NAME, inboxThreadsViewKey()) as unknown as ReadModelBodyEntry);
  assert.ok(first.page.nextCursor, "the reloaded first page names its next page");
  assert.equal(validateInboxThreadsRequest(new URLSearchParams({ cursor: first.page.nextCursor }), source()), undefined);
  okData(source().body(INBOX_THREADS_VIEW_NAME, inboxThreadsViewKey(first.page.nextCursor)) as unknown as ReadModelBodyEntry);
});

/** An undeclared view whose keys the test sets, with a failing and an unready build on demand. */
function undeclared(t: TestContext, opts: { perInstance?: true; demand?: true } = {}) {
  const dir = readModelFixtureDir(t, "undeclared-retire");
  const names = opts.perInstance ? ["core", "ops"] : ["core"];
  const instances = names.map((name) => {
    const ledgerDir = join(dir, name);
    mkdirSync(ledgerDir);
    writeFileSync(join(ledgerDir, "ledger.ndjson"), JSON.stringify({ ts: new Date().toISOString(), step: "daemon.tick" }) + "\n");
    return { name, ledgerDir };
  });
  mkdirSync(join(dir, "read-model"));
  writeFileSync(readModelSwitchesPath(dir), JSON.stringify({ projector: "on", views: { pages: "serve" } }));
  let now = Date.now();
  const messages: ReadModelWorkerMessage[] = [];
  const keys = new Map<string, string[]>(names.map((name) => [name, []]));
  let mode: "ok" | "throw" | "unready" = "ok";
  let builds = 0;
  const view: ReadModelView = {
    name: "pages", version: 1,
    ...(opts.perInstance ? { perInstance: true } : {}),
    ...(opts.demand ? { demand: true as const } : {}),
    prepare: () => mode !== "unready",
    materialize: (ctx) => {
      builds++;
      if (mode === "throw") throw new Error("fixture: the build failed part way");
      const name = ctx.instances[0]!.state.instance;
      return (keys.get(name) ?? []).map((key) => ({ key, data: { key }, sources: [{ name: `file:${name}`, asOf: new Date(now).toISOString(), state: "fresh" as const }] }));
    },
  };
  const ticker = createReadModelTicker({ stateDir: dir, instances, views: [view], oracle: "off", holder: "undeclared-retire",
    clock: { now: () => now, date: () => new Date(now), iso: () => new Date(now).toISOString() }, post: (m) => { messages.push(m); } });
  closeReadModelFixture(t, () => ticker.release());
  ticker.start();
  ticker.tick();
  const build = () => { now += 1; for (const name of names) appendFileSync(join(dir, name, "ledger.ndjson"), JSON.stringify({ ts: new Date(now).toISOString(), step: "run.start" }) + "\n"); ticker.tick(); ticker.buildNow(view.name); };
  return { dir, messages, build, builds: () => builds, keys: (instance: string, next: string[]) => keys.set(instance, next),
    mode: (next: typeof mode) => { mode = next; },
    held: () => [...held(messages, view.name).keys()].sort(), drops: () => messages.filter((m) => m.type === "drop").length };
}

test("W1-T17098 criterion 3: only a whole build retires keys; a failed, unready or empty build drops nothing", async (t) => {
  const f = undeclared(t);
  f.keys("core", ["", "cursor=a1", "cursor=a2"]);
  f.build();
  assert.deepEqual(f.held(), ["", "cursor=a1", "cursor=a2"], "positive control: the first build is held");
  f.keys("core", ["", "cursor=b1"]);
  f.mode("throw");
  const thrown = f.builds();
  f.build();
  assert.ok(f.builds() > thrown, "control: the failing build ran");
  assert.equal(f.drops(), 0, "a build that threw part way drops nothing");
  f.mode("unready");
  f.build();
  assert.equal(f.drops(), 0, "a build whose preparation is not done drops nothing");
  f.mode("ok");
  f.keys("core", []);
  f.build();
  assert.equal(f.drops(), 0, "a build that emitted no key drops nothing");
  assert.deepEqual(await stored(f.dir, "pages"), ["", "cursor=a1", "cursor=a2"], "the store keeps every key through those builds");
  f.keys("core", ["", "cursor=b1"]);
  f.build();
  assert.deepEqual(f.held(), ["", "cursor=b1"], "the whole build retires the keys it stopped emitting");
  assert.deepEqual(await stored(f.dir, "pages"), ["", "cursor=b1"], "and deletes them from the home store");
});

test("W1-T17098 criterion 4: a per-instance unit retires only its own instance's keys, and a demand view keeps its own eviction", async (t) => {
  const f = undeclared(t, { perInstance: true });
  f.keys("core", ["instance=core&p=1", "instance=core&p=2"]);
  f.keys("ops", ["instance=ops&p=1"]);
  f.build();
  assert.deepEqual(f.held(), ["instance=core&p=1", "instance=core&p=2", "instance=ops&p=1"], "positive control: both instances built");
  f.keys("core", ["instance=core&p=3"]);
  f.build();
  assert.deepEqual(f.held(), ["instance=core&p=3", "instance=ops&p=1"], "core's unit retires core's old keys and leaves ops's");
  const d = undeclared(t, { demand: true });
  d.keys("core", ["a", "b"]);
  d.build();
  d.keys("core", ["a"]);
  d.build();
  assert.ok(d.builds() >= 2, "control: the demand view was built twice");
  assert.ok(!d.messages.some((m) => m.type === "drop" && m.view === "pages" && m.key === "b"), "a demand view's build drops no key it did not emit");
});
