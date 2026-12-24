/**
 * W1-T18573: serve's held inbox copy is renewed only by a read. After ten quiet minutes the first read found a copy past
 * its age limit and was refused with 503 inbox_snapshot_stale, although the slow lane had kept the file current.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock, type Clock } from "#src/lib/clock.js";
import { createConsoleSnapshotCache } from "#src/lib/console-snapshot-cache.js";
import { inboxLegacyView, refreshInboxClassification } from "#src/lib/inbox-view.js";
import { INBOX_STALE_AFTER_MS } from "#src/lib/nav-badge-view.js";
import { buildInboxAttentionCensusRoute, buildInboxRoute, buildSlowLaneInbox, readSlowLaneInbox, renewLateInbox, type InboxBuildInput, type InboxBuildOutcome, type PanelGraphDeps } from "#src/lib/panel-graph.js";
import { createService, type Route } from "#src/lib/service.js";
import { buildReadModelViewRoutes } from "#src/lib/views.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

/** serve holds a copy written just past the age limit ago; `persist` writes a newer file, as the slow lane does. */
async function afterABreak(t: TestContext, fresh = true) {
  const root = readModelFixtureDir(t, "inbox-after-a-break").dir;
  const state = join(root, "state");
  mkdirSync(state);
  mkdirSync(join(root, "plan"));
  const planPath = join(root, "plan", "tasks.yaml"), ledgerPath = join(state, "ledger.ndjson");
  writeFileSync(planPath, "[]\n");
  writeFileSync(ledgerPath, "");
  const builds: InboxBuildInput[] = [];
  const pending: Array<() => void> = [];
  let hold = false;
  const base: PanelGraphDeps = { root, inboxRoot: root, planPath, ledgerPath, inboxFromSlowLane: true,
    inboxAuditScope: { instance: "core", repository: "o/r" }, github: { prView: () => null }, statusGithub: fakeGitHub(),
    ratify: { approve: () => undefined, reframe: () => undefined }, inboxMainSha: () => "a".repeat(40), inboxGrepAnchor: () => true };
  const deps: PanelGraphDeps = { ...base, inboxBuildOffLoop: true, inboxBuild: (input) => new Promise<InboxBuildOutcome>((resolve) => {
    builds.push(input);
    const finish = () => resolve({ ok: true, ...buildSlowLaneInbox(input) });
    if (hold) pending.push(finish); else setImmediate(finish);
  }) };
  const persist = async (count: number, at: number) => {
    const clock: Clock = { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString() };
    writeFileSync(join(state, "inbox-proposals.json"), JSON.stringify({ proposals: Array.from({ length: count }, (_, i) => ({ id: `ruling:break-${count}-${i}`, summary: `${i} operator context`, evidenceAnchors: [] })) }));
    await refreshInboxClassification({ ...base }, {}, clock);
  };
  const now = systemClock.now();
  await persist(2, now - INBOX_STALE_AFTER_MS - 60_000);
  assert.equal(readSlowLaneInbox(deps)!.classified.proposals.length, 2, "serve holds the old copy");
  await persist(5, fresh ? now : now - INBOX_STALE_AFTER_MS - 30_000);
  return { deps, builds, persist, holdBuilds: () => { hold = true; }, release: () => { for (const finish of pending.splice(0)) finish(); } };
}

async function serve(t: TestContext, routes: Route[]) {
  const server = createService({ tokens: { read: "r", write: "w" }, routes });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onReadModelClose(t, () => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (path: string, body?: unknown) => {
    const answer = await fetch(`${url}${path}`, { method: body ? "POST" : "GET", headers: { authorization: "Bearer r", "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
}

const viewRoutes = (deps: PanelGraphDeps): Route[] => buildReadModelViewRoutes({ legacy: [inboxLegacyView(deps)], servedByDefault: ["inbox"], readModelViews: [] });
const cached = (route: Route): Route => ({ ...route, handler: createConsoleSnapshotCache(route, { budgetMs: 1_000, fallbackBody: () => ({}) }).handler });

test("W1-T18573 criterion 1: the first inbox read after a break is answered from the current file on every route that refused it", async (t) => {
  const reads: Array<[string, (deps: PanelGraphDeps) => Route[], string, unknown?]> = [
    ["the inbox route", (deps) => [buildInboxRoute(deps)], "/v1/inbox"],
    ["the cached inbox route", (deps) => [cached(buildInboxRoute(deps))], "/v1/inbox"],
    ["the attention census", (deps) => [buildInboxAttentionCensusRoute(deps)], "/v1/inbox/attention-census"],
    ["the cached attention census", (deps) => [cached(buildInboxAttentionCensusRoute(deps))], "/v1/inbox/attention-census"],
    ["the inbox view", viewRoutes, "/v1/views/inbox?section=notReady"],
    ["the inbox view in a batch", viewRoutes, "/v1/views/batch", { reads: [{ view: "inbox", params: { section: "notReady" } }] }],
  ];
  for (const [name, routes, path, body] of reads) {
    const w = await afterABreak(t);
    const get = await serve(t, routes(w.deps));
    const first = await get(path, body);
    assert.equal(first.status, 200, `${name}: ${JSON.stringify(first.body)}`);
    if (path === "/v1/inbox") assert.equal(first.body.counts.notReady + first.body.counts.ready + first.body.counts.drafting, 5, `${name} shows the current file`);
    if (path.startsWith("/v1/views/inbox")) assert.equal(first.body.data.page.total, 5, `${name} shows the current file`);
    if (body) assert.equal(JSON.stringify(first.body).includes("inbox_snapshot_stale"), false, name);
    assert.equal(w.builds.length, 1, `${name}: one renewal`);
  }
});

test("W1-T18573 criterion 2: a file that is itself past the age limit is still refused after its renewal", async (t) => {
  const w = await afterABreak(t, false);
  const get = await serve(t, [cached(buildInboxRoute(w.deps)), ...viewRoutes(w.deps)]);
  for (const path of ["/v1/inbox", "/v1/views/inbox?section=notReady"]) {
    const answer = await get(path);
    assert.deepEqual([answer.status, answer.body.error], [503, "inbox_snapshot_stale"], path);
  }
});

test("W1-T18573 criterion 3: a read waits only for a running renewal of a copy that is too old, and never past its bound", async (t) => {
  const w = await afterABreak(t);
  w.holdBuilds();
  const started = systemClock.now();
  await renewLateInbox(w.deps, 30);
  assert.ok(systemClock.now() - started < 2_000, "the bound ends the wait while the build still runs");
  const waiting = renewLateInbox(w.deps);
  assert.ok(waiting);
  w.release();
  await waiting;
  assert.equal(readSlowLaneInbox(w.deps)!.classified.proposals.length, 5);
  assert.equal(renewLateInbox(w.deps), undefined, "a current copy answers at once");
  assert.equal(renewLateInbox({ ...w.deps, inboxFromSlowLane: false }), undefined, "an inbox classified by the read itself holds no copy");
  assert.equal(w.builds.length, 1);
  await w.persist(6, systemClock.now());
  assert.equal(renewLateInbox(w.deps), undefined, "a copy inside its age limit answers while its renewal runs");
  assert.equal(w.builds.length, 2, "and that renewal is running");
  w.release();
});

test("W1-T18573 criterion 4: a renewal that outlasts the wait is reported as pending, never as a stale or failed Inbox, and the next read is answered", async (t) => {
  const w = await afterABreak(t);
  w.holdBuilds();
  // serve answers the census without the route cache, so both forms of each route are read.
  const bare = await serve(t, [buildInboxRoute(w.deps), buildInboxAttentionCensusRoute(w.deps), ...viewRoutes(w.deps)]);
  const held = await serve(t, [cached(buildInboxRoute(w.deps)), cached(buildInboxAttentionCensusRoute(w.deps))]);
  const batch = { reads: [{ view: "inbox", params: { section: "notReady" } }] };
  const reads = (): Array<Promise<{ status: number; body: Record<string, any> }>> => [bare("/v1/inbox"), bare("/v1/inbox/attention-census"),
    bare("/v1/views/inbox?section=notReady"), held("/v1/inbox"), held("/v1/inbox/attention-census")];
  const [late, lateBatch] = await Promise.all([Promise.all(reads()), bare("/v1/views/batch", batch)]);
  for (const answer of late) {
    assert.deepEqual([answer.status, answer.body.error], [503, "inbox_snapshot_pending"]);
    assert.match(String(answer.body.detail), /read again/);
  }
  assert.match(JSON.stringify(lateBatch.body), /inbox_snapshot_pending/);
  w.release();
  for (const answer of await Promise.all(reads())) assert.equal(answer.status, 200, JSON.stringify(answer.body));
  assert.equal(w.builds.length, 1);
});
