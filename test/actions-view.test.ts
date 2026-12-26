// W1-T5052 (arch Phase 4 P4-T13): the `actions` view answers GET /v1/action-results's body from the
// projector's external_effect.reconciled facts, materialized in the read-model worker.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildActionResultsRoute } from "#src/lib/action-results.js";
import { ACTIONS_VIEW_NAME, createActionsView, type ActionsData } from "#src/lib/actions-view.js";
import type { Clock } from "#src/lib/clock.js";
import { isFactStep, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { createReadModelTicker, ledgerSource, type ReadModelInstanceState, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { STATUS_BOARD_MIN_ROTATIONS, STATUS_BOARD_WINDOW_MS } from "#src/lib/status.js";
import { createViewShadow, type ShadowEvidence } from "#src/lib/view-shadow.js";
import { oldestAsOf, type ViewBodyEntry } from "#src/lib/views.js";
import { writeLedger, type LedgerFixture } from "#test/helpers/ledger-fixture.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

type TestCtx = { after: (fn: () => void) => void };

const NOW = Date.parse("2026-09-30T12:00:00.000Z");
const STEP = "external_effect.reconciled";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function effect(id: string, at: number): Record<string, unknown> {
  return {
    version: "external-effect-v1", originatingActionId: id, originatingReceiptId: `receipt-${id}`, capabilityGrantId: `grant-${id}`,
    connector: "provider", targetIdentity: "provider:account", requestedOperation: "rotate-secret", preconditionSnapshot: { status: "ready" },
    expectedPostconditions: [{ path: "status", equals: "ready" }], observation: { status: "fresh", observedAt: iso(at), ageMs: 10, maxAgeMs: 5_000 },
    idempotencyKey: `key-${id}`, reconciliationState: "applied", retryPath: { kind: "none", allowed: false, reason: "applied" },
    evidenceReference: `sha256:${"a".repeat(64)}`, safeToComplete: true,
  };
}

function reconciled(id: string, at: number): Record<string, unknown> {
  return { ts: iso(at), step: STEP, task_id: "W1-T1", external_effect: effect(id, at) };
}

/** Core's state dir: one reconciled row in a rotated archive, one in the live file, among rows of other steps. */
function seeded(t: TestCtx): { stateDir: string; instances: Array<{ name: string; ledgerDir: string }>; rows: LedgerFixture } {
  const root = readModelFixtureDir(t, "actions-view").dir;
  const stateDir = join(root, "state");
  const rows = writeLedger([reconciled("live-action", NOW - 60_000), { ts: iso(NOW - 30_000), step: "daemon.tick" }], {
    dir: stateDir,
    rotations: [{ at: iso(NOW - 3_600_000), rows: [{ ts: iso(NOW - 2 * 3_600_000), step: "run.start", run_id: "r1", task_id: "W1-T1" }, reconciled("archived-action", NOW - 2 * 3_600_000 + 1)] }],
  });
  return { stateDir, instances: [{ name: "core", ledgerDir: stateDir }], rows };
}

function movingClock(start: number): Clock & { set(ms: number): void } {
  let at = start;
  return { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString(), set: (ms) => void (at = ms) };
}

function bodiesOf(posted: readonly ReadModelWorkerMessage[]): ViewBodyEntry[] {
  return posted.flatMap((m) => (m.type === "body" && m.entry.view === ACTIONS_VIEW_NAME ? [m.entry] : []));
}

async function routeBody(ledgerPath: string): Promise<Record<string, unknown>> {
  let status = 0;
  let body = "";
  const response = { writeHead: (code: number) => void (status = code), end: (value: string) => void (body = value) } as never;
  await buildActionResultsRoute(ledgerPath).handler({ url: "/v1/action-results" } as never, response, { params: {} });
  assert.equal(status, 200);
  return JSON.parse(body) as Record<string, unknown>;
}

/** The route stamps its own request time; the view stamps its build time. */
function withoutGeneratedAt(value: object): Record<string, unknown> {
  const { generatedAt: _generatedAt, ...rest } = value as Record<string, unknown>;
  return rest;
}

test("W1-T5052: the actions view equals the action results route over the same ledger", async (t) => {
  const f = seeded(t);
  const view = createActionsView<ReadModelInstanceState>({ instances: f.instances, ledgerSource });
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(f.stateDir, [ACTIONS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir: f.stateDir, instances: f.instances, views: [view], clock: movingClock(NOW), holder: "actions-test", oracle: "off", post: (m) => posted.push(m) });
  ticker.start();
  ticker.tick();
  ticker.release();
  const bodies = bodiesOf(posted);
  assert.equal(bodies.length, 1, "one actions body per pass");
  assert.deepEqual(bodies[0]!.body.sources.map((s) => s.name), ["ledger:core"]);
  const data = bodies[0]!.body.data as ActionsData;
  assert.deepEqual(data.instances.map((i) => i.instance), ["core"]);

  const route = await routeBody(f.rows.path);
  // POSITIVE CONTROL: the route reaches the archived row, so a live-file-only fold cannot match it.
  assert.equal(isFactStep(STEP), true);
  assert.deepEqual((route.results as Array<{ originatingActionId: string }>).map((r) => r.originatingActionId), ["live-action", "archived-action"]);
  assert.deepEqual(withoutGeneratedAt(data.instances[0]!.results), withoutGeneratedAt(route));
});

test("unit test: the actions view rebuilds only when a reconciled fact is applied", (t) => {
  const f = seeded(t);
  const clock = movingClock(NOW);
  const view = createActionsView<ReadModelInstanceState>({ instances: f.instances, ledgerSource });
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(f.stateDir, [ACTIONS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir: f.stateDir, instances: f.instances, views: [view], clock, holder: "actions-test", oracle: "off", post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  ticker.tick();
  const datas = (): ActionsData[] => bodiesOf(posted).map((b) => b.body.data as ActionsData);
  const first = datas().at(-1)!;
  f.rows.append([{ ts: iso(NOW + 500), step: "run.start", run_id: "r2", task_id: "W1-T2" }]);
  clock.set(NOW + 1_000);
  ticker.tick();
  assert.deepEqual(datas().at(-1), first, "control: a fact of another step leaves the body as built");
  assert.equal(datas().at(-1)!.instances[0]!.results.generatedAt, iso(NOW), "it was not rebuilt");
  f.rows.append([reconciled("new-action", NOW + 1_500)]);
  clock.set(NOW + 2_000);
  ticker.tick();
  const rebuilt = datas().at(-1)!.instances[0]!.results;
  assert.equal(rebuilt.generatedAt, iso(NOW + 2_000));
  assert.deepEqual(rebuilt.results?.map((r) => r.originatingActionId), ["new-action", "live-action", "archived-action"]);
});

test("unit test: the actions shadow side reads the route's ledger union and an instance with no store answers unavailable", (t) => {
  const f = seeded(t);
  const instances = [...f.instances, { name: "orphan", ledgerDir: join(f.stateDir, "orphan") }];
  const view = createActionsView<ReadModelInstanceState>({ instances, ledgerSource });
  const state = (instance: string): ReadModelInstanceState => ({ instance, generation: 1, lease: "none", failures: 0, newestTs: null } as ReadModelInstanceState);
  // `orphan` has no store; `ghost` is projected but is no instance of this view.
  const widened = { name: view.name, version: view.version, materialize: (ctx: Parameters<typeof view.materialize>[0]) =>
    view.materialize({ ...ctx, instances: [...ctx.instances, { state: state("orphan") }, { state: state("ghost") }] }) };
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(f.stateDir, [ACTIONS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir: f.stateDir, instances: f.instances, views: [widened], clock: movingClock(NOW), holder: "actions-test", oracle: "off", post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  ticker.tick();
  const data = bodiesOf(posted)[0]!.body.data as ActionsData;
  assert.deepEqual(data.instances.map((i) => [i.instance, i.results.state, i.results.reason]), [["core", "verified", undefined], ["orphan", "unavailable", "ledger-unavailable"]]);
  // A row appended after the build is past the projector's frontier, so the shadow side does not read it as a diff.
  f.rows.append([reconciled("unapplied-action", NOW + 1_000)]);
  const legacy = view.legacy("", NOW + 60_000, data);
  assert.ok(legacy);
  assert.equal(legacy.asOfMs, NOW, "legacy is computed as of the body's build");
  assert.equal(data.instances[0]!.results.results?.length, 2, "control: the compared body has results");
  assert.deepEqual(legacy.data, data, "the route's union read, up to the projector's newest row, is the facts' body");
  assert.equal(view.legacy("", NOW, { instances: [] }), undefined, "a body this view did not build has no legacy side");
});

test("unit test: a reconciled row older than the route's window is in neither the actions view nor the route", async (t) => {
  const root = readModelFixtureDir(t, "actions-view-window").dir;
  const stateDir = join(root, "state");
  const HOUR = 3_600_000;
  // The floor's newest rotations, one an hour, then one stamped past the window before them: the route leaves it out.
  const recent = Array.from({ length: STATUS_BOARD_MIN_ROTATIONS }, (_, i) => ({ at: iso(NOW - (i + 1) * HOUR), rows: [{ ts: iso(NOW - (i + 1) * HOUR - 60_000), step: "daemon.tick" }] as Array<Record<string, unknown>> }));
  recent[3]!.rows.push(reconciled("windowed-action", NOW - 4 * HOUR - 30_000));
  const expiredAt = NOW - STATUS_BOARD_MIN_ROTATIONS * HOUR - STATUS_BOARD_WINDOW_MS - HOUR;
  const rows = writeLedger([reconciled("live-action", NOW - 60_000)], {
    dir: stateDir,
    rotations: [...recent, { at: iso(expiredAt), rows: [reconciled("expired-action", expiredAt - 60_000)] }],
  });
  const instances = [{ name: "core", ledgerDir: stateDir }];
  const view = createActionsView<ReadModelInstanceState>({ instances, ledgerSource });
  const posted: ReadModelWorkerMessage[] = [];
  switchViewsOn(stateDir, [ACTIONS_VIEW_NAME]);
  const ticker = createReadModelTicker({ stateDir, instances, views: [view], clock: movingClock(NOW), holder: "actions-test", oracle: "off", post: (m) => posted.push(m) });
  ticker.start();
  ticker.tick();
  ticker.release();
  // POSITIVE CONTROL: the projector holds the expired row as a fact, so only the window can keep it out.
  const db = openProjectorReadModel(stateDir, "core");
  onReadModelClose(t, () => db.close());
  assert.equal(Number(db.prepare("SELECT count(*) AS n FROM fact WHERE step = ?").get(STEP)?.n), 3);
  const data = bodiesOf(posted).at(-1)!.body.data as ActionsData;
  const route = await routeBody(rows.path);
  assert.deepEqual((route.results as Array<{ originatingActionId: string }>).map((r) => r.originatingActionId), ["live-action", "windowed-action"]);
  assert.deepEqual(withoutGeneratedAt(data.instances[0]!.results), withoutGeneratedAt(route));
});

// Serve reading 2026-12-24 00:11:48Z, just after a planned replacement: four comparisons of actions each found 40 real
// differences. The view said `ledger-unavailable` for all eight instances, whose stores its thread had not opened yet,
// and the route said `verified`. The streak went from 67 samples to 0.
const NO_EVIDENCE: ShadowEvidence = { legacyAsOfMs: null, viewAsOfMs: null, named: new Set(), namedBeforeHorizon: new Set(), namedInGap: new Set(), duplicateIds: new Set(), duplicateRows: 0 };

/** Two projected instances whose projectors are both caught up; `open` says which stores the view's thread has open. */
function twoInstances(t: TestCtx) {
  const f = seeded(t);
  const siteDir = join(f.stateDir, "site");
  writeLedger([reconciled("site-action", NOW - 50_000)], { dir: siteDir });
  const instances = [...f.instances, { name: "site", ledgerDir: siteDir }];
  // The ticker projects both ledgers and is released, so the stores hold the rows this view folds.
  const ticker = createReadModelTicker({ stateDir: f.stateDir, instances, views: [], clock: movingClock(NOW), holder: "actions-test", oracle: "off", post: () => {} });
  ticker.start();
  ticker.tick();
  ticker.release();
  const stores = new Map(instances.map(({ name }) => {
    const db = openProjectorReadModel(f.stateDir, name);
    onReadModelClose(t, () => db.close());
    return [name, db] as const;
  }));
  const view = createActionsView<ReadModelInstanceState>({ instances, ledgerSource });
  const shadow = createViewShadow({ clock: movingClock(NOW), log: () => {}, evidence: () => NO_EVIDENCE });
  const build = (open: readonly string[]) => view.materialize({ now: NOW, instances: instances.map(({ name }) => ({
    state: { instance: name, generation: 1, lease: "held", failures: 0, newestTs: iso(NOW - 30_000), tickedAt: NOW } as ReadModelInstanceState,
    ...(open.includes(name) ? { db: stores.get(name)! } : {}),
  })) })[0]!;
  const compare = (body: ReturnType<typeof build>, data: ActionsData = body.data) =>
    shadow.compare({ view: ACTIONS_VIEW_NAME, key: "", requests: 0, legacy: view.legacy("", NOW, body.data)!, body: { data, asOf: oldestAsOf(body.sources), sources: body.sources } });
  const streak = (): number | undefined => shadow.readiness().find((r) => r.view === ACTIONS_VIEW_NAME)?.streakSamples;
  return { build, compare, streak };
}

test("W1-T18533 criterion 1: a body built before an instance's store is open names it warming and is not compared", (t) => {
  const { build, compare, streak } = twoInstances(t);
  assert.deepEqual(compare(build(["core", "site"])).diffs, []);
  assert.equal(streak(), 1, "control: a sample with every store open counts");
  const body = build(["core"]);
  assert.deepEqual(body.data.instances.map((i) => [i.instance, i.results.state]), [["core", "verified"], ["site", "unavailable"]], "the body still says what it could not read");
  assert.deepEqual(body.sources.map((s) => [s.name, s.state, s.phase]), [["ledger:core", "fresh", undefined], ["ledger:site", "stale", "warming"]]);
  const compared = compare(body);
  assert.equal(compared.skipped, "view ledger:site warming", "the skip is named");
  assert.deepEqual(compared.diffs, []);
  assert.equal(streak(), 1, "the streak is kept");
});

test("W1-T18533 criterion 2: once every store is open the source is the worker's own judgment and the sample is compared", (t) => {
  const { build, compare, streak } = twoInstances(t);
  assert.ok(compare(build([])).skipped, "control: no store is open");
  const body = build(["core", "site"]);
  assert.deepEqual(body.sources.map((s) => [s.name, s.state, s.phase]), [["ledger:core", "fresh", undefined], ["ledger:site", "fresh", undefined]]);
  assert.deepEqual(body.data.instances.map((i) => i.results.results?.map((r) => r.originatingActionId)), [["live-action", "archived-action"], ["site-action"]], "the body is rebuilt with the opened stores");
  const compared = compare(body);
  assert.equal(compared.skipped, undefined);
  assert.deepEqual(compared.diffs, []);
  assert.equal(streak(), 1);
});

test("W1-T18533 criterion 3: with every store open an external-effect row missing from the view is still a real difference", (t) => {
  const { build, compare, streak } = twoInstances(t);
  const body = build(["core", "site"]);
  assert.deepEqual(compare(body).diffs, []);
  const missing = structuredClone(body.data);
  const site = missing.instances[1]!.results;
  assert.equal(site.results?.length, 1, "control: the row is there to lose");
  site.results = [];
  const compared = compare(body, missing);
  assert.equal(compared.skipped, undefined);
  assert.ok(compared.diffs.length > 0 && compared.diffs.every((d) => d.classification === "real"), JSON.stringify(compared.diffs));
  assert.equal(streak(), 0, "a real difference resets the streak");
});

/** `twoInstances`' core beside a registered project whose store serve opened and whose ledger nobody has written. */
function besideUnwritten(t: TestCtx) {
  const f = seeded(t);
  const instances = [...f.instances, { name: "fresh", ledgerDir: join(f.stateDir, "fresh") }];
  const posted: ReadModelWorkerMessage[] = [];
  const view = createActionsView<ReadModelInstanceState>({ instances, ledgerSource });
  switchViewsOn(f.stateDir, [ACTIONS_VIEW_NAME]);
  const clock = movingClock(NOW);
  const ticker = createReadModelTicker({ stateDir: f.stateDir, instances, views: [view], clock, holder: "actions-test", oracle: "off", post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  const pass = (at: number): ActionsData => {
    clock.set(at);
    ticker.tick();
    return bodiesOf(posted).at(-1)!.body.data as ActionsData;
  };
  return { view, pass, fresh: instances[1]!, core: f.stateDir };
}
const statesOf = (data: ActionsData): unknown => data.instances.map((i) => [i.instance, i.results.state, i.results.reason]);

test("W1-T18755 criterion 1: a registered project with an open store and no ledger answers unavailable, as the route does", async (t) => {
  const { view, pass, fresh, core } = besideUnwritten(t);
  const data = pass(NOW);
  assert.deepEqual(statesOf(data), [["core", "verified", undefined], ["fresh", "unavailable", "ledger-unavailable"]]);
  assert.equal(existsSync(join(fresh.ledgerDir, "ledger.ndjson")), false, "control: building the view writes no ledger");
  assert.deepEqual(withoutGeneratedAt(data.instances[1]!.results), withoutGeneratedAt(await routeBody(join(fresh.ledgerDir, "ledger.ndjson"))));
  assert.equal(data.instances[0]!.results.results?.length, 2, `control: ${core} has results`);
  const legacy = view.legacy("", NOW, data)!;
  assert.deepEqual([legacy.data, legacy.unready], [data, undefined], "the sample is compared, and it matches");
});

test("W1-T18755 criterion 2: the project's first ledger row of any step rebuilds the entry as verified, and a sample taken in between is skipped", async (t) => {
  const { view, pass, fresh } = besideUnwritten(t);
  const before = pass(NOW);
  writeLedger([{ ts: iso(NOW + 1_000), step: "daemon.tick" }], { dir: fresh.ledgerDir });
  assert.equal(view.legacy("", NOW + 1_000, before)!.unready, "the fresh ledger file appeared or went after this body");
  const after = pass(NOW + 60_000);
  assert.deepEqual(statesOf(after), [["core", "verified", undefined], ["fresh", "verified", undefined]]);
  assert.deepEqual(withoutGeneratedAt(after.instances[1]!.results), withoutGeneratedAt(await routeBody(join(fresh.ledgerDir, "ledger.ndjson"))));
  const legacy = view.legacy("", NOW + 60_000, after)!;
  assert.deepEqual([legacy.data, legacy.unready], [after, undefined]);
});

test("W1-T18755 criterion 3: a ledger file with no external-effect row still answers verified with no results", (t) => {
  const { pass, fresh } = besideUnwritten(t);
  const resultsOf = (data: ActionsData): unknown => [data.instances[1]!.results.state, data.instances[1]!.results.results];
  writeLedger([], { dir: fresh.ledgerDir });
  assert.deepEqual(resultsOf(pass(NOW)), ["verified", []], "a file without a row");
  writeLedger([{ ts: iso(NOW + 1_000), step: "daemon.tick" }], { dir: fresh.ledgerDir });
  assert.deepEqual(resultsOf(pass(NOW + 60_000)), ["verified", []], "a file with other rows");
});

/** `seeded`'s core beside a registered project whose folder this host does not have, in serve and in a thread that only reads. */
function besideNotInstalled(t: TestCtx) {
  const f = seeded(t);
  const mount = join(readModelFixtureDir(t, "actions-view-mounts").dir, "game");
  const instances = [...f.instances, { name: "game", ledgerDir: join(mount, "state") }];
  const posted: ReadModelWorkerMessage[] = [];
  const view = createActionsView<ReadModelInstanceState>({ instances, ledgerSource });
  switchViewsOn(f.stateDir, [ACTIONS_VIEW_NAME]);
  const clock = movingClock(NOW);
  const ticker = createReadModelTicker({ stateDir: f.stateDir, instances, views: [view], clock, holder: "actions-test", oracle: "off", post: (m) => posted.push(m) });
  onReadModelClose(t, () => ticker.release());
  ticker.start();
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => NO_EVIDENCE });
  const pass = (at: number) => {
    clock.set(at);
    ticker.tick();
    return bodiesOf(posted).at(-1)!.body;
  };
  /** The same view in a thread that has only the stores in `open`, by the states the worker published last. */
  const elsewhere = (open: readonly string[]) => {
    const states = posted.flatMap((m) => (m.type === "state" ? [m.instances] : [])).at(-1)!;
    const stores = new Map(open.map((name) => [name, openProjectorReadModel(f.stateDir, name)] as const));
    onReadModelClose(t, () => stores.forEach((db) => db.close()));
    if (stores.has("game")) assert.equal(Number(stores.get("game")!.prepare("SELECT count(*) AS n FROM fact").get()!.n), 0, "control: the game's store is open and empty");
    return view.materialize({ now: clock.now(), instances: states.map((state) => ({ state, ...(stores.has(state.instance) ? { db: stores.get(state.instance)! } : {}) })) })[0]!;
  };
  const compare = (body: { data: unknown; sources: Parameters<typeof oldestAsOf>[0] }) =>
    shadow.compare({ view: ACTIONS_VIEW_NAME, key: "", requests: 0, legacy: view.legacy("", clock.now(), body.data)!, body: { data: body.data, asOf: oldestAsOf(body.sources), sources: [...body.sources] } });
  const streak = (): number | undefined => shadow.readiness().find((r) => r.view === ACTIONS_VIEW_NAME)?.streakSamples;
  return { pass, elsewhere, compare, streak, game: instances[1]!, mount };
}
const gameSource = (body: { sources: ReadonlyArray<{ name: string; state: string; phase?: string }> }): unknown => {
  const source = body.sources.find((s) => s.name === "ledger:game")!;
  return [source.state, source.phase];
};

test("W1-T18970 criterion 1: a registered project that is not installed holds back no sample", (t) => {
  const { pass, elsewhere, compare, streak } = besideNotInstalled(t);
  for (const [at, body] of [pass(NOW), elsewhere(["core", "game"]), elsewhere(["core"])].entries()) {
    assert.deepEqual(gameSource(body), ["unavailable", undefined], `the project's lasting state, reading ${at}`);
    const compared = compare(body);
    assert.deepEqual([compared.skipped, compared.diffs], [undefined, []]);
    assert.equal(streak(), at + 1, "the sample counts");
  }
});

test("W1-T18970 criterion 2: a project that is installed and not open yet still holds the sample back", (t) => {
  const { pass, elsewhere, compare, streak, game, mount } = besideNotInstalled(t);
  pass(NOW);
  writeLedger([reconciled("game-action", NOW)], { dir: game.ledgerDir });
  assert.ok(existsSync(mount), "control: the project is installed now, and no try has read it yet");
  const body = elsewhere(["core"]);
  assert.deepEqual(gameSource(body), ["stale", "warming"]);
  assert.equal(compare(body).skipped, "view ledger:game warming");
  assert.ok(!streak(), "nothing is counted");
  const read = pass(NOW + 120_000);
  assert.deepEqual(gameSource(read), ["fresh", undefined]);
  assert.deepEqual([compare(read).skipped, compare(read).diffs], [undefined, []], "once it is read, samples count again");
});
