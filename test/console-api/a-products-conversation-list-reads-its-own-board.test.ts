/**
 * W1-T18570: every product's conversation list said "The board source is unavailable" from 2026-11-05 to 2026-12-24,
 * because its board reader was a fixed answer. A question that had no reply yet was therefore missing from that list.
 */
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock, systemClock } from "#src/lib/clock.js";
import { daemonInstanceRegistryPath } from "#src/lib/deployer.js";
import { boardFlagsOfNow, buildEscalationIndexSnapshot, createEscalationConversationIndexReader, keepLastFlags, type EscalationIndexBoard } from "#src/lib/escalation-conversation-index.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { NOW_DECISIONS_CAP } from "#src/lib/now-decisions.js";
import { createNowView, NOW_VIEW_NAME, NOW_VIEW_VERSION, type NowViewContext, type NowViewData } from "#src/lib/now-view.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { acquireLease } from "#src/lib/read-model-db.js";
import { createReadModelTicker, readScopeOf, viewsReadBy, type ReadModelView, type ReadModelViewFactory, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { buildServeServer, stopServeReadModel, type ServeDeps } from "#src/lib/serve.js";
import type { GitHub } from "#src/lib/status.js";
import type { ViewSource } from "#src/lib/views.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = { after: (fn: () => void | Promise<void>) => void };
const REPOSITORY = "o/product";
const T0 = Date.parse("2026-12-24T03:00:00.000Z");
const at = (secondsAgo: number): string => new Date(T0 - secondsAgo * 1_000).toISOString();
const url = (n: number, repo = REPOSITORY): string => `https://github.com/${repo}/issues/${n}`;
const SILENT_WORKER = new URL("data:text/javascript,setInterval(() => {}, 1000)");
const FRESH: ViewSource[] = [{ name: "github:site", asOf: at(0), state: "fresh" }];

/** The `now` body that the real view builds for a product whose ledger opened these questions. */
function nowBody(t: TestCtx, questions: { taskId: string; issue: number }[], issueState: (url: string) => string | undefined = () => "OPEN"): { data: NowViewData; sources: ViewSource[] } {
  const root = readModelFixtureDir(t, "product-board").dir;
  const ledgerDir = join(root, "site", "state");
  mkdirSync(ledgerDir, { recursive: true });
  appendFileSync(join(ledgerDir, "ledger.ndjson"), questions.map((q, i) => `${JSON.stringify({ ts: at(500 - i), step: "escalation.issue_opened",
    run_id: "r", task_id: q.taskId, class: "BLOCKED", issue_url: url(q.issue) })}\n`).join(""));
  const clock = fixedClock(T0);
  const db = openProjectorReadModel(join(root, "home"), "site", clock);
  onReadModelClose(t, () => db.close());
  const leased = acquireLease(db, { clock, ttlMs: 1e12 });
  assert.ok(leased.ok);
  const projector = createLedgerProjector({ ledgerDir, db, lease: leased.lease, clock });
  for (let i = 0; i < 20; i++) projector.tick();
  const planned = { id: "SITE-T1", title: "Planned", repo: "product", depends_on: [], type: "implement", risk: "medium", verify: "auto", status: "queued", attempts: 0 } as unknown as Plan["tasks"][number];
  const plan: Plan = { tasks: [planned], byId: new Map([[planned.id, planned]]) };
  const github = { readFailed: () => false, prByRef: () => null, findMergedByTrailer: () => null, findMergedByHeadBranch: () => [],
    listMergedHeadBranches: () => [], listOpenHeadBranches: () => [], headRefName: () => undefined, prBody: () => undefined,
    issueByUrl: (issue: string) => { const state = issueState(issue); return state ? { state, title: `Title of ${issue.split("/").at(-1)}` } : null; } } as unknown as GitHub;
  const view = createNowView({
    instances: [{ name: "site", ledgerDir, repo: REPOSITORY }], clock, readPlan: () => plan,
    github: () => ({ github, generation: "g", source: { asOf: at(0), state: "fresh" } }),
    hostProbe: { readLive: () => [], diskFree: () => 1_000_000, rateLimit: () => 5_000 },
    dependencyGates: () => [], planBehind: () => ({ commits: 0 }), listGrilling: () => [],
  });
  const ctx: NowViewContext = { now: T0, switches: { views: { now: "serve" } }, instances: [{
    state: { instance: "site", generation: Number(db.meta("generation")), lease: "held", failures: 0, tickedAt: T0, newestTs: null }, db, lease: leased.lease }] };
  const [body] = view.materialize(ctx);
  assert.ok(body, "the product's now body was built");
  return body as { data: NowViewData; sources: ViewSource[] };
}

const list = (board: EscalationIndexBoard) => buildEscalationIndexSnapshot({ repository: REPOSITORY, threadStorePath: "unused",
  readThreads: () => ({ status: "ok", threads: new Map() }), readBoard: () => board });

test("W1-T18570 criterion 1: a product's list holds every open question of its board, also one with no planned task and past the display cap", (t) => {
  const many = Array.from({ length: NOW_DECISIONS_CAP + 5 }, (_, i) => ({ taskId: `daemon:cause-${i}`, issue: 100 + i }));
  const body = nowBody(t, [{ taskId: "SITE-T1", issue: 1 }, ...many]);
  assert.ok(body.data.decisions.length <= NOW_DECISIONS_CAP, "the display list is capped, so the test covers what it leaves out");
  const snapshot = list(boardFlagsOfNow({ data: body.data, sources: FRESH }));
  assert.equal(snapshot.rows.length, many.length + 1);
  assert.deepEqual(snapshot.coverage.sources, { threads: "complete", board: "complete" });
  assert.equal(snapshot.complete, true);
  const row = snapshot.rows.find((r) => r.issueUrl === url(100));
  assert.deepEqual(row?.source, { kind: "board_flag", taskId: "daemon:cause-0", headline: "Title of 100" });
  assert.equal(row?.lastActivityAt, at(499));
});

test("W1-T18570 criterion 2: a board that is late, not fully read or absent is named unavailable, and its last questions stay listed", (t) => {
  const { data } = nowBody(t, [{ taskId: "SITE-T1", issue: 1 }]);
  const late = boardFlagsOfNow({ data, sources: [{ name: "ledger:site", state: "stale", reason: "projector 900 s behind" }] });
  assert.equal(late.state, "unavailable");
  assert.equal(late.state === "unavailable" && late.reason, "projector 900 s behind");
  const unread = boardFlagsOfNow({ data: nowBody(t, [{ taskId: "SITE-T1", issue: 1 }], () => undefined).data, sources: FRESH });
  assert.equal(unread.state, "unavailable", "an issue whose state GitHub did not give is not a complete board");
  for (const board of [late, unread]) {
    const snapshot = list(board);
    assert.ok(board.state === "unavailable" && snapshot.coverage.reasons.some((said) => said.endsWith(`unavailable: ${board.reason}`)), "the list itself names the reason");
    assert.deepEqual(snapshot.rows.map((r) => r.issueUrl), [url(1)], "the question is still shown");
    assert.equal(snapshot.coverage.sources.board, "unavailable");
    assert.equal(snapshot.complete, false);
  }
  for (const absent of [undefined, { data: {}, sources: FRESH }]) {
    const board = boardFlagsOfNow(absent);
    assert.equal(board.state, "unavailable");
    assert.equal(list(board).complete, false);
    assert.deepEqual(list(board).coverage.reasons, ["The current board flags are unavailable: this instance has no now body with its decisions yet"]);
  }
  // The reason holds a running age. A reader in the middle of the pages keeps their place while only that number moves.
  let behind = 900;
  const read = createEscalationConversationIndexReader({ repository: REPOSITORY, threadStorePath: "unused", readThreads: () => ({ status: "ok", threads: new Map() }),
    readBoard: () => ({ state: "unavailable", reason: `projector ${behind++} s behind`, lastFlags: [{ taskId: "SITE-T1", issueUrl: url(1) }, { taskId: "SITE-T2", issueUrl: url(2) }] }) });
  const first = read({ limit: "1" });
  assert.ok(first.state === "served" && first.page.nextCursor);
  const second = read({ limit: "1", cursor: first.page.nextCursor });
  assert.ok(second.state === "served", "the next page is served, not refused as a changed mailbox");
  assert.deepEqual([first.coverage.reasons, second.coverage.reasons].map(([said]) => said), ["The current board flags are unavailable: projector 900 s behind", "The current board flags are unavailable: projector 901 s behind"]);
  const unnamed = boardFlagsOfNow({ data: { humanGates: { gates: [], sources: [] } }, sources: [{ name: "plan:site", state: "stale" }] });
  assert.equal(unnamed.state === "unavailable" && unnamed.reason, "plan:site is stale");
  assert.equal(boardFlagsOfNow({ data: { humanGates: { gates: [], sources: [] } }, sources: FRESH }).state, "unavailable", "a body that names no escalations source proves nothing");
  assert.equal(boardFlagsOfNow({ data, sources: [{ name: "host-probe:site", state: "stale" }] }).state, "ready", "whether a daemon runs says nothing about its questions");
});

test("W1-T18570 criterion 6: a late core board lists what the now body knows, and a current one is left alone", () => {
  const flag = { taskId: "W1-T1", issueUrl: url(1) };
  const late: EscalationIndexBoard = { state: "unavailable", reason: "projection_stale" };
  assert.deepEqual(keepLastFlags(late, () => ({ state: "ready", flags: [flag] })), { ...late, lastFlags: [flag] });
  assert.deepEqual(keepLastFlags(late, () => ({ state: "unavailable", reason: "late too", lastFlags: [flag] })), { ...late, lastFlags: [flag] });
  assert.deepEqual(keepLastFlags(late, () => ({ state: "unavailable", reason: "absent" })), { ...late, lastFlags: [] });
  const ready: EscalationIndexBoard = { state: "ready", flags: [flag] };
  assert.equal(keepLastFlags(ready, () => assert.fail("a current board asks nothing else")), ready);
});

test("W1-T18570 criterion 3: a closed question leaves the list, and the list is then complete and empty", (t) => {
  const { data } = nowBody(t, [{ taskId: "SITE-T1", issue: 1 }, { taskId: "daemon", issue: 2 }], () => "CLOSED");
  const snapshot = list(boardFlagsOfNow({ data, sources: FRESH }));
  assert.deepEqual(snapshot.rows, []);
  assert.equal(snapshot.complete, true);
});

test("W1-T18570 criterion 4: the running service answers a product's list from that product's own now body, and core's from core's while its board is late", async (t) => {
  const base = readModelFixtureDir(t, "product-board-serve").dir;
  const stateBase = join(base, "instances");
  const world = (root: string, repo: string) => {
    const checkout = join(root, "repos", repo), planPath = join(checkout, "plan", "tasks.yaml"), ledgerPath = join(root, "state", "ledger.ndjson");
    mkdirSync(join(root, "state"), { recursive: true });
    mkdirSync(join(checkout, "plan"), { recursive: true });
    writeFileSync(ledgerPath, `${JSON.stringify({ ts: at(10), run_id: "r", task_id: "T-1", step: "run.start" })}\n`);
    writeFileSync(planPath, `- id: T-1\n  title: t\n  repo: ${repo}\n  type: implement\n  depends_on: []\n  status: queued\n`);
    return { checkout, planPath, ledgerPath, stateDir: join(root, "state") };
  };
  const core = world(join(base, "core-root"), "remudero"), site = world(join(stateBase, "site"), "product");
  mkdirSync(join(core.checkout, ".remudero"), { recursive: true });
  writeFileSync(daemonInstanceRegistryPath(core.checkout), ["instances:",
    "  core:\n    repo: remudero\n    project: remudero\n    github_repo: o/remudero\n    state_dir: /host/core-state",
    "  site:\n    repo: product\n    project: remudero\n    github_repo: o/product\n    state_dir: /host/site-state", ""].join("\n"));
  // The previous serve committed one now body per instance; the new serve holds them at boot.
  const data = (issueUrl: string) => ({ humanGates: { gates: [{ kind: "escalation", key: "escalation:x:T-1", url: issueUrl, openedAt: at(10), reason: "Ask", ownerSurface: "inbox", resolutionVerb: "mark_handled" }],
    sources: [{ name: "escalations", instance: "x", state: "complete" }] } });
  const now: ReadModelView = { name: NOW_VIEW_NAME, version: NOW_VIEW_VERSION, materialize: () => [
    { key: "instance=core", data: data("https://github.com/o/remudero/issues/5"), sources: [{ name: "github:core", asOf: systemClock.iso(), state: "fresh" }] },
    { key: "instance=site", data: data(url(7)), sources: [{ name: "github:site", asOf: systemClock.iso(), state: "fresh" }] }] };
  mkdirSync(join(core.stateDir, "read-model"), { recursive: true });
  writeFileSync(join(core.stateDir, "read-model", "switches.json"), JSON.stringify({ views: { now: "serve" } }));
  const posted: ReadModelWorkerMessage[] = [];
  const ticker = createReadModelTicker({ stateDir: core.stateDir, instances: [{ name: "core", ledgerDir: core.stateDir }], views: [now], oracle: "off", post: (m) => void posted.push(m) });
  for (let pass = 0; pass < 20 && posted.filter((m) => m.type === "body" && m.entry.view === NOW_VIEW_NAME).length < 2; pass++) ticker.tick();
  ticker.release();
  const github = fakeGitHub();
  const deps: ServeDeps = {
    board: { plan: loadPlan(core.planPath), ledgerPath: core.ledgerPath, github },
    panelGraph: { root: core.checkout, planPath: core.planPath, ledgerPath: core.ledgerPath, github: { prView: () => null }, statusGithub: github, ratify: { approve() {}, reframe() {} } },
    ledgerPath: core.ledgerPath, issues: { close() { assert.fail("a list read never closes a question"); } },
    fleetControlRoot: join(base, "core-root"), questionsRoot: core.checkout, assistantRepository: "o/remudero",
    tokens: { read: "read-token", write: "write-token" }, consoleSha: "f".repeat(40), resolveCurrentSha: () => "f".repeat(40),
    gatewayCheckout: async () => ({ state: "clean" }) as never,
    githubAppRefresh: { start: () => ({ armed: false, stop() {} }) as never }, daemonHealth: { exec: () => "{}" },
    boardSnapshotSource: { current: () => ({ state: "unavailable", reason: "projection_stale" }) } as never,
    instances: { stateBase, github: () => github }, readModel: { workerUrl: SILENT_WORKER, stopWaitMs: 20 },
  };
  const server = buildServeServer(deps);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const read = async (path: string) => {
      const answer = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers: { authorization: "Bearer read-token" } });
      assert.equal(answer.status, 200);
      return await answer.json() as { items: { issueUrl: string }[]; coverage: { sources: Record<string, string> }; counts: { complete: boolean } };
    };
    const body = await read("/v1/i/site/escalation/threads");
    assert.deepEqual(body.items.map((item) => item.issueUrl), [url(7)], "the product's question, and none of core's");
    assert.deepEqual(body.coverage.sources, { threads: "complete", board: "complete" });
    assert.equal(body.counts.complete, true);
    const late = await read("/v1/escalation/threads");
    assert.deepEqual(late.items.map((item) => item.issueUrl), ["https://github.com/o/remudero/issues/5"], "core's board is late, and its last known question is still listed");
    assert.equal(late.coverage.sources.board, "unavailable", "and the list says that its board did not answer");
    assert.equal(late.counts.complete, false);
  } finally {
    stopServeReadModel(server); server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("W1-T18570 criterion 5: reading a product's list keeps that product's now body building, and no other's", (t) => {
  const names = ["now", "needs-you"];
  assert.deepEqual(viewsReadBy("/v1/i/site/escalation/threads", names), ["now"]);
  assert.deepEqual(readScopeOf("/v1/i/site/escalation/threads"), { direct: "now", instance: "site" });
  assert.deepEqual(viewsReadBy("/v1/escalation/threads", names), [], "core's list has its own board");

  // The running ticker, with every now unit slowed down because nobody read it for an hour.
  let ms = T0;
  const clock = { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString() };
  const stateDir = readModelFixtureDir(t, "list-paces").dir;
  const instances = ["core", "site", "other"].map((name) => {
    const ledgerDir = readModelFixtureDir(t, `list-paces-${name}`).dir;
    writeFileSync(join(ledgerDir, "ledger.ndjson"), `${JSON.stringify({ ts: at(10), run_id: "r", task_id: "T-1", step: "run.start" })}\n`);
    return { name, ledgerDir };
  });
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(join(stateDir, "read-model", "switches.json"), JSON.stringify({ views: { now: "shadow" } }));
  const posted: ReadModelWorkerMessage[] = [];
  const projector = createReadModelTicker({ stateDir, instances, clock, holder: "list-paces", views: [], oracle: "off", post: (m) => void posted.push(m) });
  onReadModelClose(t, () => void projector.release());
  projector.start();
  projector.tick();
  const states = posted.flatMap((m) => m.type === "state" ? [m.instances] : []).at(-1)!;
  let builds: string[] = [];
  const now: ReadModelViewFactory = { name: "now", perInstance: true, readPaced: true, create: () => ({ name: "now", version: 1, perInstance: true,
    materialize: (ctx) => ctx.instances.map(({ state }) => { builds.push(state.instance); ms += 400; return { key: `instance=${state.instance}`, data: {}, sources: [] }; }) }) };
  const ticker = createReadModelTicker({ stateDir, instances, clock, holder: "list-paces", views: [now], viewsOnly: true, oracle: "off", post: () => {} });
  onReadModelClose(t, () => void ticker.release());
  ticker.observe(states);
  const run = (span: number): void => { for (const end = ms + span; ms < end;) { ms += 250; ticker.tick(); } };
  const builtAfter = (path: string): string[] => {
    run(60 * 60_000);
    builds = [];
    ticker.read(path);
    run(1_000);
    return [...new Set(builds)];
  };
  assert.deepEqual(builtAfter("/v1/i/site/escalation/threads"), ["site"], "the product's body is built again at once, and no other");
  assert.deepEqual(builtAfter("/v1/i/core/escalation/threads"), [], "core's own copy of the route is core's list");
  assert.deepEqual(builtAfter("/v1/escalation/threads"), []);
});
