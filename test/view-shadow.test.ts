import assert from "node:assert/strict";
import { createServer, get, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fixedClock, type Clock } from "#src/lib/clock.js";
import { createLedgerProjector, openProjectorReadModel } from "#src/lib/ledger-projector.js";
import { acquireLease, type ReadModelDb } from "#src/lib/read-model-db.js";
import { createReadModelTicker, createReadModelWorker, readModelStatusView, runReadModelWorker, type ReadModelView, type ReadModelWorkerMessage } from "#src/lib/read-model-worker.js";
import { legacyRepositories, repositoriesSourcesPath } from "#src/lib/repositories-view.js";
import { snapshotCursor } from "#src/lib/read-page.js";
import {
  VIEW_SHADOW_DIFF_STEP,
  VIEW_SHADOW_SAMPLE_MS,
  classifyShadowDiff,
  createShadowSampler,
  createViewShadow,
  diffViewData,
  legacyRowIndex,
  legacyViewSampler,
  movedIds,
  memberEntities,
  sumEntities,
  readShadowEvidence,
  fileShadowStore,
  shadowReadiness,
  storedShadowReadiness,
  viewShadowPath,
  withViewShadow,
  type ShadowEvidence,
  type ShadowLatest,
  type ShadowRequest,
  type ShadowReadiness,
  type ViewShadowState,
} from "#src/lib/view-shadow.js";
import { buildReadModelViewRoutes, viewKey, type ViewBodyEntry, type ViewDefinition } from "#src/lib/views.js";
import { switchViewsOn } from "#test/helpers/read-model-switches.js";
import { SPEC, violations } from "#test/helpers/openapi-strict.js";
import { onReadModelClose, readModelFixtureDir } from "#test/helpers/read-model-fixture-dir.js";

const T0 = Date.parse("2026-09-30T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
type TestCtx = Pick<TestContext, "after" | "diagnostic">;
/** The prefix test/view-shadow-stops-its-workers-before-cleanup.test.ts reads the cleanup order by. */
const VIEW_SHADOW_CLEANUP_NOTE = "view-shadow cleanup:";
interface Cleanup {
  closers: Array<[string, () => unknown]>;
}
const cleanups = new WeakMap<TestCtx, Cleanup>();

/**
 * ONE after-hook per test owns the order. node:test runs `t.after` hooks first-registered-first and
 * skips the rest once one throws, so the `rmSync` hook `scratch` registered ran while a live
 * read-model thread still wrote (ENOTEMPTY on `.../read-model`) and the stop registered behind it
 * never ran; the live thread held coverage-shard (3/8) open to its bound, twice. Everything holding a
 * scratch dir closes first; W1-T11411: the shared read-model fixture then flushes the diagnostic publisher and removes it.
 */
function cleanupOf(t: TestCtx): Cleanup {
  const known = cleanups.get(t);
  if (known) return known;
  const cleanup: Cleanup = { closers: [] };
  cleanups.set(t, cleanup);
  onReadModelClose(t, () => {
    for (const [what, close] of cleanup.closers) {
      close();
      t.diagnostic(`${VIEW_SHADOW_CLEANUP_NOTE} ${what}`);
    }
    t.diagnostic(`${VIEW_SHADOW_CLEANUP_NOTE} scratch removed`);
  });
  return cleanup;
}

function scratch(t: TestCtx, kind: string): string {
  const { dir } = readModelFixtureDir(t, kind);
  cleanupOf(t);
  return dir;
}

/** Runs `close` in the test's one cleanup hook, before any scratch dir is removed. */
function closesFirst(t: TestCtx, what: string, close: () => unknown): void {
  cleanupOf(t).closers.push([what, close]);
}

function persistentStore(t: TestCtx, ...args: Parameters<typeof fileShadowStore>) {
  const store = fileShadowStore(...args);
  closesFirst(t, "shadow store closed", () => store.close?.());
  return store;
}

function steppedClock(start = T0): Clock & { advance(ms: number): void } {
  let ms = start;
  return { now: () => ms, date: () => new Date(ms), iso: () => new Date(ms).toISOString(), advance: (by) => void (ms += by) };
}

function row(ms: number, step: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ts: new Date(ms).toISOString(), step, ...extra });
}

/** A projected read model whose ledger names W1-T1 long ago, W1-T2 in the last hour, and W1-T3 twice. */
function evidenceDb(t: TestCtx): ReadModelDb {
  const dir = scratch(t, "shadow-rows");
  const lines = [
    row(T0 - 30 * DAY, "run.start", { task_id: "W1-T1", run_id: "a" }),
    row(T0 - 30 * 60_000, "run.start", { task_id: "W1-T2", run_id: "b" }),
    row(T0 - 20 * 60_000, "worker.activity", { note: "unnamed" }),
    row(T0 - 2 * DAY, "run.start", { task_id: "W1-T3", run_id: "c" }),
  ];
  writeFileSync(join(dir, "ledger.ndjson"), `${lines.join("\n")}\n`);
  const clock = fixedClock(T0);
  const db = openProjectorReadModel(scratch(t, "shadow-state"), "core", clock);
  closesFirst(t, "db closed", () => db.close());
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error("lease");
  createLedgerProjector({ ledgerDir: dir, db, lease: got.lease, clock }).tick();
  return db;
}

const NONE: ShadowEvidence = {
  legacyAsOfMs: T0, viewAsOfMs: T0, named: new Set(), namedBeforeHorizon: new Set(), namedInGap: new Set(), duplicateIds: new Set(), duplicateRows: 0,
};

/** A producer-owned manifest; exact routing keys change while logical page identities remain scoped. */
function inboxQualificationFixture(clock: Clock) {
  const policy = "inbox-current-pages-v1";
  let snapshotKey = "a".repeat(64);
  let active = [{ index: 0, incarnation: "first-0" }];
  const scope = { instance: "core", repository: "craigoley/remudero" };
  const population = () => ({ policy, generation: policy, snapshotKey, scope,
    pages: active.map(({ index, incarnation }) => ({
      key: viewKey(new URLSearchParams(index === 0 ? { section: "needsYou" } : { section: "needsYou", cursor: snapshotCursor({ snapshotKey, section: "needsYou", offset: index }) })),
      logicalKey: JSON.stringify([scope.instance, scope.repository, "needsYou", index, []]),
      section: "needsYou", index, incarnation,
    })),
  });
  const history: ViewShadowState = { requests: 41, firstRequestMs: T0 - DAY, samples: 99,
    diffs: { legacy_horizon: 1, timing: 2, dedupe: 3, real: 4 }, streakSamples: 8,
    streakSinceMs: T0, lastRealMs: T0, streakKeys: ["historic-cursor"] };
  const saved: Record<string, ViewShadowState> = { inbox: structuredClone(history) };
  const shadow = createViewShadow({ clock, log() {}, evidence: () => NONE,
    qualifications: { inbox: policy },
    ...{ populations: () => ({ inbox: population() }) },
    store: { load: () => structuredClone(saved), save: (key, state) => { saved[key] = structuredClone(state); } },
  });
  const sample = (index: number, requests = 0) => {
    const page = population().pages.find(page => page.index === index)!;
    const data = { snapshotKey, section: page.section, page: { index, of: active.length, total: active.length }, items: [{ id: `page-${index}` }] };
    return shadow.compare({ view: "inbox", key: page.key, requests, qualificationGeneration: policy,
      legacy: { data, asOfMs: clock.now(), qualificationGeneration: policy },
      body: { data, asOf: clock.iso() },
    });
  };
  return { shadow, sample, saved, history, setSnapshot: (key: string) => { snapshotKey = key; },
    setPages: (pages: typeof active) => { active = pages; } };
}

test("W1-T10917: Inbox snapshot churn qualifies stable current pages without rewriting history", () => {
  const clock = steppedClock(), f = inboxQualificationFixture(clock);
  f.setPages(Array.from({ length: 11 }, (_, index) => ({ index, incarnation: `first-${index}` })));
  for (let minute = 0; minute <= 60; minute++) {
    f.setSnapshot(minute.toString(16).padStart(64, "0"));
    for (let index = 0; index < 11; index++) f.sample(index);
    if (minute < 60) clock.advance(VIEW_SHADOW_SAMPLE_MS);
  }
  const current = f.shadow.readiness().find(row => row.view === "inbox")!;
  assert.equal(current.keys, 11, "current qualification counts logical pages, not every retired cursor");
  assert.equal(current.streakSamples, 671, "new qualification starts fresh instead of borrowing historical counters");
  assert.equal(current.requiredSamples, 11 * 1440);
  assert.equal(current.ready, false, "one hour is not a full day");
  assert.deepEqual(f.saved.inbox, f.history, "the complete old measured state remains unchanged");
});

test("W1-T10917: every active Inbox page earns its own full day and cadence", () => {
  const clock = steppedClock(), f = inboxQualificationFixture(clock);
  for (let minute = 0; minute < 3 * 1440; minute++) { f.sample(0); clock.advance(VIEW_SHADOW_SAMPLE_MS); }
  assert.equal(f.shadow.readiness().find(row => row.view === "inbox")!.ready, true, "positive control: the original page qualified");
  f.setPages([{ index: 0, incarnation: "first-0" }, { index: 1, incarnation: "first-1" }]);
  f.sample(1);
  assert.equal(f.shadow.readiness().find(row => row.view === "inbox")!.ready, false, "old global samples cannot qualify a just-added page");
  for (let minute = 1; minute <= 1440; minute++) {
    clock.advance(VIEW_SHADOW_SAMPLE_MS); f.sample(0); f.sample(1);
  }
  assert.equal(f.shadow.readiness().find(row => row.view === "inbox")!.ready, true, "both pages now have their own full-day evidence");
  f.setPages([{ index: 0, incarnation: "first-0" }]); f.sample(0);
  assert.equal(f.shadow.readiness().find(row => row.view === "inbox")!.ready, true, "retiring a page preserves the still-active page's qualification");
  f.setPages([{ index: 0, incarnation: "first-0" }, { index: 1, incarnation: "returned-1" }]); f.sample(1);
  assert.equal(f.shadow.readiness().find(row => row.view === "inbox")!.ready, false, "a returning page cannot reuse its retired incarnation's evidence");
});

test("a shadow diff names the differing fields and its classification", (t) => {
  const db = evidenceDb(t);
  const logged: Array<[string, Record<string, unknown>]> = [];
  const shadow = createViewShadow({ clock: fixedClock(T0), log: (step, extra) => logged.push([step, extra]), evidence: (input) => readShadowEvidence([db], input) });
  const legacy = { board: { tasks: [{ taskId: "W1-T9", status: "queued" }], counts: { running: 1 } }, generatedAt: "then" };
  const view = { board: { tasks: [{ taskId: "W1-T9", status: "running" }], counts: { running: 1 } }, generatedAt: "now" };
  const result = shadow.compare({ view: "now", key: "instance=core", requests: 1, legacy: { data: legacy, asOfMs: T0 }, body: { data: view, asOf: new Date(T0).toISOString() } });
  assert.deepEqual(result.diffs.map((d) => [d.path, d.classification]), [["board.tasks[taskId=W1-T9].status", "real"]]);
  assert.equal(logged.length, 1);
  assert.equal(logged[0]![0], VIEW_SHADOW_DIFF_STEP);
  assert.deepEqual(logged[0]![1].diffs, result.diffs.map((d) => ({ ...d, legacy: '"queued"', view: '"running"' })), "a real diff's row carries both sides");
  assert.deepEqual(logged[0]![1].classes, { legacy_horizon: 0, timing: 0, dedupe: 0, real: 1 });
  assert.equal(logged[0]![1].view, "now");
  assert.equal(logged[0]![1].key, "instance=core");
});

test("a diff about a task only a row older than the legacy horizon names is legacy_horizon", (t) => {
  const db = evidenceDb(t);
  const diffs = diffViewData({ groups: { blocked: [] } }, { groups: { blocked: ["W1-T1"] } });
  assert.deepEqual(diffs.map((d) => [d.path, d.ids]), [["groups.blocked", ["W1-T1"]]]);
  const ev = readShadowEvidence([db], { ids: diffs[0]!.ids, legacyAsOfMs: T0, viewAsOfMs: T0, legacyHorizonMs: T0 - DAY });
  assert.equal(classifyShadowDiff(diffs[0]!, ev).classification, "legacy_horizon");
  const noHorizon = readShadowEvidence([db], { ids: diffs[0]!.ids, legacyAsOfMs: T0, viewAsOfMs: T0 });
  assert.equal(classifyShadowDiff(diffs[0]!, noHorizon).classification, "real", "without a horizon the same diff is a bug");
});

test("a diff about a task a row between the two sources' ages names is timing", (t) => {
  const db = evidenceDb(t);
  const [diff] = diffViewData({ tasks: [{ taskId: "W1-T2", status: "queued" }] }, { tasks: [{ taskId: "W1-T2", status: "running" }] });
  const ev = readShadowEvidence([db], { ids: diff!.ids, legacyAsOfMs: T0 - HOUR, viewAsOfMs: T0 });
  assert.equal(classifyShadowDiff(diff!, ev).classification, "timing");
  const sameAge = readShadowEvidence([db], { ids: diff!.ids, legacyAsOfMs: T0, viewAsOfMs: T0 });
  assert.equal(classifyShadowDiff(diff!, sameAge).classification, "real", "equal ages explain nothing");
  const [old] = diffViewData({ tasks: [{ taskId: "W1-T1", status: "queued" }] }, { tasks: [{ taskId: "W1-T1", status: "running" }] });
  const olderTask = readShadowEvidence([db], { ids: old!.ids, legacyAsOfMs: T0 - HOUR, viewAsOfMs: T0 });
  assert.equal(classifyShadowDiff(old!, olderTask).classification, "real", "a busy gap does not explain a task no gap row names");
  assert.equal(classifyShadowDiff({ path: "health.lastPollAgeMs", legacy: 1, view: 2, ids: [] }, { ...NONE, legacyAsOfMs: T0 - 1 }).classification, "timing");
  assert.equal(classifyShadowDiff({ path: "counts.running", legacy: 1, view: 2, ids: [] }, { ...NONE, legacyAsOfMs: T0 - 1 }).classification, "real", "a busy gap does not explain a count no member names");
});

test("W1-T18882 criterion 1: evidence across a long gap never reads the table that names every ledger row", (t) => {
  const db = evidenceDb(t);
  const input = { ids: ["W1-T1", "W1-T2"], legacyAsOfMs: T0 - HOUR, viewAsOfMs: T0, legacyHorizonMs: T0 - DAY };
  const before = readShadowEvidence([db], input);
  assert.deepEqual([[...before.named].sort(), [...before.namedBeforeHorizon], [...before.namedInGap]], [["W1-T1", "W1-T2"], ["W1-T1"], ["W1-T2"]]);
  db.exec("DROP TABLE seen");
  assert.deepEqual(readShadowEvidence([db], input), before);
});

test("W1-T18882 criterion 2: a timing diff keeps its verdict and says how far apart the sources are", (t) => {
  const ev = readShadowEvidence([evidenceDb(t)], { ids: ["W1-T1", "W1-T2"], legacyAsOfMs: T0 - HOUR, viewAsOfMs: T0 });
  const judge = (taskId: string) => classifyShadowDiff(diffViewData({ tasks: [{ taskId, status: "queued" }] }, { tasks: [{ taskId, status: "running" }] })[0]!, ev);
  assert.deepEqual(judge("W1-T2"), { classification: "timing", reason: `sources ${HOUR} ms apart` });
  assert.equal(judge("W1-T1").classification, "real", "no row between the two ages names it");
});

test("a diff where legacy counted duplicate rows is dedupe", (t) => {
  const db = evidenceDb(t);
  const [list] = diffViewData({ ids: ["a", "b", "a"] }, { ids: ["a", "b"] });
  assert.equal(classifyShadowDiff(list!, NONE).classification, "dedupe");
  const [count] = diffViewData({ repos: [{ id: "W1-T3", runs7d: 3 }] }, { repos: [{ id: "W1-T3", runs7d: 1 }] });
  const ev = readShadowEvidence([db], { ids: count!.ids, legacyAsOfMs: T0, viewAsOfMs: T0, duplicates: { rows: 2, ids: ["W1-T3"] } });
  assert.equal(classifyShadowDiff(count!, ev).classification, "dedupe");
  assert.equal(classifyShadowDiff(count!, readShadowEvidence([db], { ids: count!.ids, legacyAsOfMs: T0, viewAsOfMs: T0 })).classification, "real");
  assert.equal(classifyShadowDiff({ path: "count", legacy: 5, view: 3, ids: [] }, { ...NONE, duplicateRows: 2 }).classification, "real", "duplicates legacy read elsewhere do not explain a count with no members");
});

/** Classifies one count diff the way `compare` does: its members attached and their differing ids looked up. */
function countClass(db: ReadModelDb, legacy: string[], view: string[], extra: { legacyAsOfMs?: number; legacyHorizonMs?: number } = {}): { classification: string; reason: string } {
  const [diff] = diffViewData({ counts: { queued: legacy.length } }, { counts: { queued: view.length } });
  const members = { legacy, view };
  const ev = readShadowEvidence([db], { ids: memberEntities(members), legacyAsOfMs: extra.legacyAsOfMs ?? T0, viewAsOfMs: T0, legacyHorizonMs: extra.legacyHorizonMs ?? T0 - DAY });
  return classifyShadowDiff({ ...diff!, members }, ev);
}

test("a count diff whose differing members only pre-horizon rows name is legacy_horizon", (t) => {
  const db = evidenceDb(t);
  const got = countClass(db, ["W1-T2"], ["W1-T2", "W1-T1", "W1-T3"]);
  assert.equal(got.classification, "legacy_horizon", got.reason);
  assert.match(got.reason, /2 legacy_horizon/);
  assert.equal(countClass(db, ["W1-T1", "W1-T2"], ["W1-T2"]).classification, "legacy_horizon", "legacy counting a task it cannot see the end of");
  assert.equal(countClass(db, [], ["W1-T1"], { legacyHorizonMs: T0 - 40 * DAY }).classification, "real", "a member legacy could see is not a horizon effect");
  const gap = countClass(db, [], ["W1-T2"], { legacyAsOfMs: T0 - HOUR });
  assert.equal(gap.classification, "timing", gap.reason);
});

test("a count diff whose extra members legacy counted twice is dedupe", (t) => {
  const db = evidenceDb(t);
  const got = countClass(db, ["W1-T9", "W1-T9", "W1-T8", "W1-T8", "W1-T8"], ["W1-T9", "W1-T8"]);
  assert.equal(got.classification, "dedupe", got.reason);
  assert.match(got.reason, /3 dedupe/);
  assert.equal(countClass(db, ["W1-T9"], ["W1-T9", "W1-T9"]).classification, "real", "the view counting a task twice is a view bug");
});

test("a count diff with an unexplained member is real even when part of it is explained", (t) => {
  const db = evidenceDb(t);
  const got = countClass(db, ["W1-T8", "W1-T8"], ["W1-T8", "W1-T1", "W1-T9"]);
  assert.equal(got.classification, "real", got.reason);
  assert.match(got.reason, /no measured row explains W1-T9 \(1 legacy_horizon, 1 dedupe, 1 real\)/);
  const [diff] = diffViewData({ n: 2 }, { n: 3 });
  const short = classifyShadowDiff({ ...diff!, members: { legacy: ["W1-T1"], view: ["W1-T1", "W1-T3"] } }, NONE);
  assert.equal(short.classification, "real");
  assert.match(short.reason, /do not account for 2 vs 3/);
});

test("compare attaches the legacy side's members to a count diff", (t) => {
  const db = evidenceDb(t);
  const shadow = createViewShadow({ clock: fixedClock(T0), log: () => {}, evidence: (input) => readShadowEvidence([db], input) });
  const legacy = { data: { counts: { queued: 1 } }, asOfMs: T0, horizonMs: T0 - DAY, members: { "counts.queued": { legacy: ["W1-T2"], view: ["W1-T2", "W1-T1"] } } };
  const result = shadow.compare({ view: "now", key: "", requests: 1, legacy, body: { data: { counts: { queued: 2 } }, asOf: new Date(T0).toISOString() } });
  assert.deepEqual(result.diffs.map((d) => [d.path, d.classification]), [["counts.queued", "legacy_horizon"]]);
  const bare = shadow.compare({ view: "now", key: "", requests: 1, legacy: { ...legacy, members: {} }, body: { data: { counts: { queued: 2 } }, asOf: new Date(T0).toISOString() } });
  assert.deepEqual(bare.diffs.map((d) => d.classification), ["real"], "the same count without members stays real");
});

/** Classifies one sum diff the way `compare` does: its rows attached and their entities looked up. */
function sumClass(db: ReadModelDb, legacy: Array<[string, number]>, view: Array<[string, number]>, extra: { legacyAsOfMs?: number; precision?: number } = {}): { classification: string; reason: string } {
  const total = (rows: Array<[string, number]>): number => rows.reduce((acc, [, x]) => acc + x, 0);
  const [diff] = diffViewData({ cost: total(legacy) }, { cost: total(view) });
  const sum = { legacy, view, ...(extra.precision !== undefined ? { precision: extra.precision } : {}) };
  const ev = readShadowEvidence([db], { ids: sumEntities(sum), legacyAsOfMs: extra.legacyAsOfMs ?? T0, viewAsOfMs: T0, legacyHorizonMs: T0 - DAY });
  return classifyShadowDiff({ ...diff!, sum }, ev);
}

test("a sum diff is judged by the rows each side added", (t) => {
  const db = evidenceDb(t);
  const dup = sumClass(db, [["W1-T3#a", 5], ["W1-T3#a", 5], ["W1-T8#b", 2]], [["W1-T3#a", 5], ["W1-T8#b", 2]]);
  assert.equal(dup.classification, "dedupe", dup.reason);
  assert.match(dup.reason, /dedupe 5/);
  assert.equal(sumClass(db, [], [["W1-T1#a", 3]]).classification, "legacy_horizon", "a row whose task only pre-horizon rows name");
  assert.equal(sumClass(db, [], [["W1-T2#a", 3]], { legacyAsOfMs: T0 - HOUR }).classification, "timing", "a row between the two ages");
  const residual = sumClass(db, [["W1-T3#a", 5], ["W1-T3#a", 5]], [["W1-T3#a", 5], ["W1-T9#c", 1.5]]);
  assert.equal(residual.classification, "real", residual.reason);
  assert.match(residual.reason, /a residual of 1.5 no measured row explains \(W1-T9#c; dedupe 5, real 1.5\)/);
  assert.equal(sumClass(db, [["W1-T3#a", 5]], [["W1-T3#a", 6]]).classification, "real", "one row with two amounts is not a duplicate");
  assert.equal(sumClass(db, [["W1-T3#a", 5]], [["W1-T3#a", 5], ["W1-T3#a", 5]]).classification, "real", "the view adding a row twice is a view bug");
  const [cash] = diffViewData({ cash: 1.26 }, { cash: 1.25 });
  const rounded = classifyShadowDiff({ ...cash!, sum: { legacy: [["W1-T3#a", 1.254], ["W1-T3#a", 1.254]], view: [["W1-T3#a", 1.254]], precision: 0.01 } }, NONE);
  assert.match(rounded.reason, /do not account for 1.26 vs 1.25/, "two copies of 1.254 sum past the value legacy reports");
  const [within] = diffViewData({ cash: 2.51 }, { cash: 1.25 });
  assert.equal(classifyShadowDiff({ ...within!, sum: { legacy: [["W1-T3#a", 1.254], ["W1-T3#a", 1.254]], view: [["W1-T3#a", 1.254]], precision: 0.01 } }, NONE).classification, "dedupe", "rounding to the cent is not a residual");
});

test("a latest-time diff is explained only by the later side's own row", (t) => {
  const db = evidenceDb(t);
  const at = (ms: number): string => new Date(ms).toISOString();
  const classify = (latest: { legacy: string | null; view: string | null }, legacyAsOfMs = T0): string => {
    const [diff] = diffViewData({ last_run: at(T0 - 2 * HOUR) }, { last_run: at(T0 - 30 * 60_000) });
    const ev = readShadowEvidence([db], { ids: [latest.legacy, latest.view].flatMap((r) => (r ? [r.split("#")[0]!] : [])), legacyAsOfMs, viewAsOfMs: T0, legacyHorizonMs: T0 - DAY });
    return classifyShadowDiff({ ...diff!, latest }, ev).classification;
  };
  assert.equal(classify({ legacy: "W1-T3#x", view: "W1-T2#y" }, T0 - HOUR), "timing");
  assert.equal(classify({ legacy: "W1-T3#x", view: "W1-T1#y" }), "legacy_horizon");
  assert.equal(classify({ legacy: "W1-T3#x", view: "W1-T9#y" }), "real");
  assert.equal(classify({ legacy: "W1-T3#x", view: null }), "real");
});

test("a rate computed from two counts is explained only when a count it reads is", (t) => {
  const db = evidenceDb(t);
  const shadow = createViewShadow({ clock: fixedClock(T0), log: () => {}, evidence: (input) => readShadowEvidence([db], input) });
  const derived = { rate: ["ok", "bad"] };
  const compare = (legacyData: unknown, members: Record<string, { legacy: string[]; view: string[] }>) =>
    shadow.compare({ view: "r", key: "", requests: 1, legacy: { data: legacyData, asOfMs: T0, members, derived }, body: { data: { ok: 1, bad: 1, rate: 0.5 }, asOf: null } }).diffs;
  const explained = compare({ ok: 1, bad: 2, rate: 2 / 3 }, { bad: { legacy: ["W1-T3#a", "W1-T3#a"], view: ["W1-T3#a"] } });
  assert.deepEqual(explained.map((d) => [d.path, d.classification]), [["bad", "dedupe"], ["rate", "dedupe"]]);
  const unexplained = compare({ ok: 2, bad: 2, rate: 0.5 + 1e-9 }, { ok: { legacy: ["W1-T3#o", "W1-T3#o"], view: ["W1-T3#o"] }, bad: { legacy: ["W1-T3#a", "W1-T9#b"], view: ["W1-T3#a"] } });
  assert.deepEqual(unexplained.map((d) => [d.path, d.classification]), [["bad", "real"], ["ok", "dedupe"], ["rate", "real"]], "one explained input does not explain the rate");
  const alone = compare({ ok: 1, bad: 1, rate: 0.4 }, {});
  assert.deepEqual(alone.map((d) => [d.path, d.classification]), [["rate", "real"]]);
});

test("a structural diff matches array items by id and ignores build stamps", () => {
  assert.deepEqual(diffViewData({ a: 1, generated_at: "x" }, { a: 1, generated_at: "y" }), []);
  assert.deepEqual(diffViewData([{ id: 1, v: 1 }, { id: 2, v: 2 }], [{ id: 2, v: 2 }, { id: 1, v: 3 }]).map((d) => d.path), ["[id=1].v"]);
  assert.deepEqual(diffViewData({ l: [{ id: 1 }] }, { l: [{ id: 1 }, { id: 2 }] }).map((d) => [d.path, d.legacy, d.ids]), [["l[id=2]", undefined, ["2"]]]);
  assert.deepEqual(diffViewData([[1], [2]], [[1], [3]]).map((d) => d.path), ["[1]"]);
  assert.deepEqual(diffViewData([{ v: 1 }, { v: 1 }], [{ v: 2 }]).map((d) => d.path), [""]);
  assert.deepEqual(diffViewData({ a: { b: 1 } }, { a: [1] }).map((d) => d.path), ["a"]);
});

test("readiness flips only on sustained zero real diffs over a day of measured traffic", () => {
  const clock = steppedClock();
  let real = false;
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => NONE });
  const sample = (requests: number): void => void shadow.compare({ view: "nav-badge", key: "", requests, legacy: { data: { n: real ? 1 : 2 }, asOfMs: T0 }, body: { data: { n: 2 }, asOf: null } });
  sample(10);
  assert.equal(shadow.readiness()[0]!.ready, false);
  assert.match(shadow.readiness()[0]!.reason, /zero real diffs, but for under a day/);
  for (let i = 0; i < 24; i++) {
    clock.advance(HOUR);
    sample(10);
  }
  let r = shadow.readiness()[0]!;
  assert.equal(r.requestsPerDay, 250, "250 requests over the first day");
  assert.equal(r.requiredSamples, 1440, "a day of samples at one a minute outweighs 3 x 250 requests a day");
  assert.equal(r.ready, false, "25 samples are not a day of sampling");
  assert.match(r.reason, /25 of 1440 samples since the last real diff \(a day at one per minute for 1 key\(s\)\)/);
  for (let i = 0; i < 1415; i++) {
    clock.advance(VIEW_SHADOW_SAMPLE_MS);
    sample(0);
  }
  r = shadow.readiness()[0]!;
  assert.equal(r.streakSamples, 1440);
  assert.equal(r.ready, true, r.reason);
  real = true;
  sample(1);
  real = false;
  r = shadow.readiness()[0]!;
  assert.equal(r.ready, false);
  assert.equal(r.diffs.real, 1);
  assert.match(r.reason, /a real diff within the last day/);
  let steps = 0;
  for (r = shadow.readiness()[0]!; !r.ready; r = shadow.readiness()[0]!) {
    clock.advance(VIEW_SHADOW_SAMPLE_MS);
    sample(0);
    steps++;
  }
  assert.ok(steps >= 1440, `the streak restarted from zero after the real diff (${steps} samples)`);
  const busy = shadowReadiness("busy", { ...r, streakSamples: 1_000_000, streakSinceMs: clock.now() - HOUR }, clock.now());
  assert.equal(busy.ready, false, "any number of samples inside one hour is not sustained");
  assert.match(busy.reason, /a real diff within the last day/);
  const loud = shadowReadiness("loud", { ...r, requests: 1_000, firstRequestMs: clock.now() - DAY, streakSamples: 2_999, streakSinceMs: clock.now() - DAY }, clock.now());
  assert.equal(loud.requiredSamples, 3_000, "measured traffic above the cadence raises the floor: the rule of three");
  assert.equal(loud.ready, false);
  const fresh = shadowReadiness("fresh", { ...r, lastRealMs: null, streakSinceMs: clock.now() - HOUR }, clock.now());
  assert.match(fresh.reason, /zero real diffs, but for under a day/);
});

test("synthetic samples with no request traffic make readiness a day of sampling every key", () => {
  // 2026-10-01T06:46Z: now had 55 synthetic samples over 3 keys and 0 requests, and readiness read
  // "traffic not yet observed over a full day" with requestsPerDay null, a floor no sample could move.
  const clock = steppedClock();
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => NONE });
  const keys = ["instance=console", "instance=core", "instance=site"];
  const minute = (): void => {
    for (const key of keys) shadow.compare({ view: "now", key, requests: 0, legacy: { data: { n: 1 }, asOfMs: T0 }, body: { data: { n: 1 }, asOf: null } });
    clock.advance(VIEW_SHADOW_SAMPLE_MS);
  };
  for (let i = 0; i < 1439; i++) minute();
  let r = shadow.readiness()[0]!;
  assert.equal(r.keys, 3);
  assert.equal(r.requiredSamples, 3 * 1440, "one sample per minute per key for a day");
  assert.equal(r.ready, false, `a day minus one minute: ${r.reason}`);
  minute();
  r = shadow.readiness()[0]!;
  assert.equal(r.ready, true, r.reason);
  assert.match(r.reason, /zero real diffs in 4320 samples over 1 day/);
  assert.equal(r.requestsPerDay, 0, "a day of synthetic samples measures zero requests, not unknown");
  const gappy = shadowReadiness("now", { ...r, streakSamples: 3 * 720, streakKeys: keys }, clock.now());
  assert.equal(gappy.ready, false, "a day with half its minutes unsampled is not continuous");
  const persisted = shadowReadiness("now", { ...r, streakKeys: undefined }, clock.now());
  assert.equal(persisted.keys, 1, "a state stored before keys were counted owes one key's day");
  assert.equal("streakKeys" in persisted, false, "the key list stays in the store");
});

test("current generation shadow qualification preserves old history and requires its own matched day", (t) => {
  const clock = steppedClock(), stateDir = scratch(t, "shadow-generation");
  const db = openProjectorReadModel(stateDir, "core", clock);
  closesFirst(t, "db closed", () => db.close());
  const lease = acquireLease(db, { clock });
  assert.ok(lease.ok);
  const path = viewShadowPath(stateDir), generation = "operator-agent-records-v1", qualifications = { agent: generation };
  const old: ViewShadowState = { requests: 7, firstRequestMs: T0 - 2 * DAY, samples: 3000, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 }, streakSamples: 3000, streakSinceMs: T0 - 2 * DAY, lastRealMs: null, streakKeys: ["oldShape"] };
  assert.equal(shadowReadiness("agent", old, T0).ready, true, "positive old-generation control is genuinely qualified");
  writeFileSync(path, JSON.stringify({ agent: old }));
  const make = () => createViewShadow({ clock, log: () => {}, evidence: () => NONE, qualifications, store: persistentStore(t, path, db, lease.lease) });
  let shadow = make();
  assert.deepEqual([shadow.readiness()[0]!.samples, shadow.readiness()[0]!.ready], [0, false], "boot cannot inherit old qualification");
  const data = { recordVersion: generation, records: [] }, body = { data, asOf: null };
  const sample = () => shadow.compare({ view: "agent", key: "newShape", requests: 0, legacy: { data, asOfMs: clock.now(), qualificationGeneration: generation }, body, qualificationGeneration: generation });
  assert.deepEqual(sample().diffs, [], "equal current engine answers are not a fabricated diff");
  let r = shadow.readiness()[0]!;
  assert.deepEqual([r.samples, r.streakSamples, r.keys, r.ready, r.requiredSamples], [1, 1, 1, false, 1440]);
  assert.equal(r.qualificationGeneration, generation);
  for (const [legacyGeneration, bodyGeneration] of [[undefined, generation], [generation, undefined], ["old", generation], [generation, "old"]]) {
    const refused = shadow.compare({ view: "agent", key: "newShape", requests: 0, legacy: { data, asOfMs: clock.now(), qualificationGeneration: legacyGeneration }, body, qualificationGeneration: bodyGeneration });
    assert.match(refused.skipped!, /requires both matched producers/);
  }
  assert.equal(shadow.readiness()[0]!.samples, 1, "unknown and mixed-generation pairs never accrue samples");
  assert.equal(shadow.readiness()[0]!.diffs.real, 0, "refusal does not simulate a real diff");
  assert.deepEqual(violations(shadow.readiness()[0], SPEC.components.schemas.ViewShadowReadiness!), [], "actual mismatch diagnostics fit the declared schema");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).agent, old, "old qualified history is immutable");
  shadow = make();
  assert.equal(shadow.readiness()[0]!.samples, 1, "same-generation restart resumes its own receipt");
  for (let i = 1; i < 1440; i++) { clock.advance(VIEW_SHADOW_SAMPLE_MS); sample(); }
  assert.equal(shadow.readiness()[0]!.ready, false, "1440 samples still need their full elapsed day");
  clock.advance(VIEW_SHADOW_SAMPLE_MS);
  assert.equal(make().readiness()[0]!.ready, true, "same-generation persisted samples qualify at the unchanged native floor");
  shadow = make();
  shadow.compare({ view: "agent", key: "newShape", requests: 0, legacy: { data, asOfMs: clock.now() }, body });
  assert.equal(shadow.readiness()[0]!.ready, false, "a mismatched producer refuses even an already-qualified generation");
  assert.equal(shadow.readiness()[0]!.streakSamples, 1440, "refusal does not reset or manufacture differences");
  sample();
  assert.equal(shadow.readiness()[0]!.ready, true, "matched producer resumes its same-generation evidence");
  const next = storedShadowReadiness(path, db, clock.now(), { agent: "next-contract" })[0]!;
  assert.deepEqual([next.samples, next.ready], [0, false], "another contract cannot inherit this receipt either");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).agent, old);
});

test("worker generation binding qualifies first status build and preserves captured and peer provenance", (t) => {
  const stateDir = scratch(t, "shadow-worker-generation"), clock = steppedClock();
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  switchViewsOn(stateDir, ["qualified"], "shadow");
  const old: ViewShadowState = { requests: 7, firstRequestMs: T0 - 2 * DAY, samples: 3000, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 }, streakSamples: 3000, streakSinceMs: T0 - 2 * DAY, lastRealMs: null, streakKeys: ["oldShape"] };
  const path = viewShadowPath(stateDir), generation = "record-contract-v1";
  writeFileSync(path, JSON.stringify({ qualified: old }));
  const messages: ReadModelWorkerMessage[] = [];
  const view: ReadModelView = { name: "qualified", version: 1, qualificationGeneration: generation, materialize: () => [{ key: "", data: { recordVersion: generation }, sources: [] }], legacy: (_key, now, data) => ({ data, asOfMs: now }) };
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir: stateDir }], clock, oracle: "off", views: [view, readModelStatusView], post: (msg) => void messages.push(msg) });
  closesFirst(t, "ticker released", () => ticker.release());
  const status = () => messages.flatMap((msg) => msg.type === "body" && msg.entry.view === "read-model" ? [(msg.entry.body.data as { shadow: Array<{ samples: number; ready: boolean; qualificationGeneration?: string }> }).shadow[0]!] : []).at(-1)!;
  ticker.tick();
  assert.deepEqual([status().samples, status().ready, status().qualificationGeneration], [0, false, generation], "first status build cannot publish the older ready receipt");
  const request = { view: "qualified", key: "", requests: 0 }, prepared = ticker.prepareShadow(request);
  assert.equal(prepared?.paired?.qualificationGeneration, generation);
  assert.equal(prepared?.paired?.legacy.qualificationGeneration, generation);
  assert.equal(ticker.shadow(prepared!), true);
  const current = () => storedShadowReadiness(path, {} as ReadModelDb, clock.now(), { qualified: generation })[0]!;
  assert.ok(current(), "the native comparator persists a receipt for the declared producer generation");
  assert.equal(current().samples, 1);
  const missing = { ...prepared!, paired: { ...prepared!.paired!, qualificationGeneration: undefined } };
  ticker.shadow(missing);
  assert.deepEqual([current().samples, current().skipped], [1, 1], "captured input cannot borrow the newer cached body's identity");
  const entry = messages.flatMap((msg) => msg.type === "body" && msg.entry.view === "qualified" ? [msg.entry] : []).at(-1)!;
  ticker.peer({ ...entry, qualificationGeneration: undefined });
  ticker.shadow(request);
  assert.deepEqual([current().samples, current().skipped], [1, 2], "an unqualified peer body cannot be relabeled by the current factory");
  ticker.peer(entry);
  ticker.shadow(request);
  assert.equal(current().samples, 2, "matched peer provenance restores genuine sampling");
  clock.advance(1_000);
  ticker.tick();
  assert.deepEqual([status().samples, status().ready, status().qualificationGeneration], [2, false, generation]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).qualified, old);
});

test("the sampler passes one request per minute per key and counts the rest", () => {
  const clock = steppedClock();
  const queue: Array<() => void> = [];
  const sent: Array<{ view: string; key: string; requests: number }> = [];
  const observe = createShadowSampler({ clock, defer: (run) => queue.push(run), send: ({ view, key, requests }) => sent.push({ view, key, requests }) });
  for (let i = 0; i < 5; i++) observe("v", "", new URLSearchParams());
  observe("v", "k=1", new URLSearchParams("k=1"));
  assert.equal(sent.length, 0, "nothing runs before the deferred turn");
  queue.splice(0).forEach((run) => run());
  clock.advance(60_000);
  observe("v", "", new URLSearchParams());
  queue.splice(0).forEach((run) => run());
  assert.deepEqual(sent, [{ view: "v", key: "", requests: 1 }, { view: "v", key: "k=1", requests: 1 }, { view: "v", key: "", requests: 5 }]);
});

function serve(t: TestCtx, handler: Parameters<typeof createServer>[1]): Promise<number> {
  const server: Server = createServer(handler);
  onReadModelClose(t, () => server.close());
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}

function fetchBody(port: number, path: string): Promise<{ res: IncomingMessage; body: string }> {
  return new Promise((resolve, reject) => {
    get({ host: "127.0.0.1", port, path }, (res) => {
      let body = "";
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ res, body }));
    }).on("error", reject);
  });
}

test("the shadow comparator adds no work to the request path", async (t) => {
  const events: string[] = [];
  const legacy: ViewDefinition = { name: "nav-badge", version: 1, compute: () => {
    events.push("legacy computed");
    return { data: { count: 1 }, sources: [{ name: "inbox", asOf: new Date(T0).toISOString(), state: "fresh" }] };
  } };
  const entry: ViewBodyEntry = { view: "nav-badge", key: "", version: 1, generation: 1, etag: 'W/"x"',
    body: { view: "nav-badge", version: 1, generatedAt: "", asOf: null, stale: false, sources: [], data: { count: 2 } } };
  const posted: ShadowRequest[] = [];
  const queue: Array<() => void> = [];
  const observe = legacyViewSampler({ legacy: [legacy], clock: fixedClock(T0), defer: (run) => queue.push(run), post: (request) => posted.push(request) });
  const [route] = buildReadModelViewRoutes({
    legacy: [legacy],
    readModel: { body: () => entry, judge: (sources) => [...sources], switches: () => ({ views: { "nav-badge": "shadow" } }) },
    shadow: (view, key, params) => {
      events.push("shadow noted");
      observe(view, key, params);
    },
  });
  const port = await serve(t, (req, res) => {
    res.once("finish", () => events.push("response finished"));
    route!.handler(req, res, {} as never);
    events.push("handler returned");
  });
  const { body } = await fetchBody(port, "/v1/views/nav-badge");
  assert.equal(JSON.parse(body).data.count, 1, "shadow is legacy primary: the request is answered by the legacy computation");
  assert.deepEqual(events, ["legacy computed", "handler returned", "response finished", "shadow noted"], "the comparison's legacy side is not computed on the request");
  queue.splice(0).forEach((run) => run());
  assert.deepEqual(events.at(-1), "legacy computed");
  assert.deepEqual(posted, [{ view: "nav-badge", key: "", requests: 1, legacy: { data: { count: 1 }, asOfMs: T0 } }]);
});

test("a view without a legacy body on serve's side is posted for the worker to compute", () => {
  const posted: ShadowRequest[] = [];
  const failing: ViewDefinition = { name: "bad", version: 1, compute: () => ({ error: "nope" }) };
  const stampless: ViewDefinition = { name: "stampless", version: 1, compute: () => ({ data: 1, sources: [] }) };
  const observe = legacyViewSampler({ legacy: [failing, stampless], clock: fixedClock(T0), defer: (run) => run(), post: (request) => posted.push(request) });
  observe("repositories", "", new URLSearchParams());
  observe("bad", "", new URLSearchParams());
  observe("stampless", "", new URLSearchParams());
  const expected: ShadowRequest[] = [{ view: "repositories", key: "", requests: 1 }, { view: "bad", key: "", requests: 1 }, { view: "stampless", key: "", requests: 1, legacy: { data: 1, asOfMs: T0 } }];
  assert.deepEqual(posted, expected);
  const opts = { legacy: [stampless] };
  assert.equal(withViewShadow(undefined, opts), opts);
  const attached = withViewShadow({ shadow: (request: ShadowRequest) => void posted.push(request) }, { ...opts, clock: fixedClock(T0) });
  assert.equal(typeof attached.shadow, "function");
});

test("counters persist in the state dir file across a restart", (t) => {
  const clock = fixedClock(T0);
  const stateDir = scratch(t, "shadow-store");
  const db = openProjectorReadModel(stateDir, "core", clock);
  closesFirst(t, "db closed", () => db.close());
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error("lease");
  const path = viewShadowPath(stateDir);
  const first = createViewShadow({ clock, log: () => {}, evidence: () => NONE, store: persistentStore(t, path, db, got.lease) });
  first.compare({ view: "v", key: "", requests: 4, legacy: { data: 1, asOfMs: T0 }, body: { data: 2, asOf: null } });
  const again = createViewShadow({ clock, log: () => {}, evidence: () => NONE, store: persistentStore(t, path, db, got.lease) });
  const [r] = again.readiness();
  assert.equal(r!.requests, 4);
  assert.equal(r!.diffs.real, 1);
});

test("counters an older build kept in the view_shadow table migrate to the state dir file", (t) => {
  const clock = fixedClock(T0);
  const stateDir = scratch(t, "shadow-migrate");
  const db = openProjectorReadModel(stateDir, "core", clock);
  closesFirst(t, "db closed", () => db.close());
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error("lease");
  const old = { requests: 7, firstRequestMs: T0 - 2 * DAY, samples: 5, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 }, streakSamples: 5, streakSinceMs: T0 - 2 * DAY, lastRealMs: null, streakKeys: [""] };
  db.exec("CREATE TABLE view_shadow(view TEXT PRIMARY KEY, state TEXT NOT NULL) WITHOUT ROWID");
  db.prepare("INSERT INTO view_shadow(view, state) VALUES(?, ?)").run("v", JSON.stringify(old));
  const path = viewShadowPath(stateDir);
  assert.equal(existsSync(path), false);
  assert.deepEqual(storedShadowReadiness(path, db, T0).map((s) => [s.view, s.samples, s.streakSamples]), [["v", 5, 5]], "readiness reads the table until the file exists");
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => NONE, store: persistentStore(t, path, db, got.lease) });
  shadow.compare({ view: "v", key: "", requests: 1, legacy: { data: 1, asOfMs: T0 }, body: { data: 1, asOf: null } });
  const saved = fileShadowStore(path, db, got.lease).load();
  assert.deepEqual([saved.v!.samples, saved.v!.streakSamples, saved.v!.requests], [6, 6, 8], "the migrated streak continued and was written to the file");
  db.exec("DELETE FROM view_shadow");
  assert.deepEqual(storedShadowReadiness(path, db, T0).map((s) => [s.view, s.samples]), [["v", 6]], "the file wins once it exists");
});

test("the legacy repositories side is each instance's summary route computed in the worker", (t) => {
  const stateDir = scratch(t, "shadow-repos");
  const path = repositoriesSourcesPath(stateDir);
  assert.equal(legacyRepositories(path, T0), undefined, "no published sources and no legacy side");
  mkdirSync(join(stateDir, "read-model"), { recursive: true });
  writeFileSync(path, JSON.stringify({ instances: [
    { instanceId: "core", options: { root: stateDir, instanceRepository: { owner: "o", repo: "r" } } },
    { instanceId: "broken", options: { root: stateDir, instanceRepository: { owner: "o", repo: "b" }, ledgerPath: stateDir } },
  ] }));
  const legacy = legacyRepositories(path, T0)!;
  const data = legacy.data as { instances: Array<{ instanceId: string; summary?: unknown; reason?: string }> };
  assert.equal(data.instances[0]!.instanceId, "core");
  assert.ok(data.instances[0]!.summary);
  assert.match(data.instances[1]!.reason!, /ledger read failed/);
  const grouped = legacy.data as { projects: Array<{ project: string; worst: { state: string } }>; projectsReason?: string };
  assert.deepEqual(grouped.projects.map((p) => [p.project, p.worst.state]), [["r", "unknown"], ["b", "unavailable"]], "legacy groups like the view, so grouping is not a diff");
  assert.equal(grouped.projectsReason, "no instance names a registry");
});

test("the worker compares a shadow sample off the main thread and the status view shows readiness", (t) => {
  const stateDir = scratch(t, "shadow-worker");
  const ledgerDir = scratch(t, "shadow-worker-rows");
  writeFileSync(join(ledgerDir, "ledger.ndjson"), `${row(T0 - 1_000, "run.start", { task_id: "W1-T1" })}\n`);
  const clock = steppedClock();
  const posted: ReadModelWorkerMessage[] = [];
  const badge: ReadModelView = { name: "nav-badge", version: 1, materialize: () => [{ key: "", data: { count: 2 }, sources: [] }] };
  const broken: ReadModelView = { name: "broken", version: 1, materialize: () => [{ key: "", data: 1, sources: [] }] };
  const status = (): Record<string, unknown> | undefined => posted.flatMap((m) => (m.type === "body" && m.entry.view === "read-model" ? [m.entry.body.data as Record<string, unknown>] : [])).at(-1);
  switchViewsOn(stateDir, ["nav-badge", "broken"], "shadow");
  const ticker = createReadModelTicker({ stateDir, instances: [{ name: "core", ledgerDir }], clock, post: (m) => posted.push(m), views: [badge, broken, readModelStatusView] });
  closesFirst(t, "ticker released", () => ticker.release());
  assert.equal(ticker.shadow({ view: "nav-badge", key: "", requests: 1, legacy: { data: { count: 1 }, asOfMs: T0 } }), false, "no body before the first tick");
  ticker.tick();
  assert.equal(ticker.shadow({ view: "nav-badge", key: "", requests: 3, legacy: { data: { count: 1 }, asOfMs: T0 } }), true);
  assert.equal(ticker.shadow({ view: "repositories", key: "", requests: 1 }), false, "no repositories body to compare");
  assert.equal(ticker.shadow({ view: "nav-badge", key: "", requests: 1 }), false, "no legacy side for nav-badge in the worker");
  const diffs = posted.filter((m) => m.type === "log" && m.step === VIEW_SHADOW_DIFF_STEP);
  assert.equal(diffs.length, 1);
  clock.advance(1_000);
  ticker.tick();
  const shown = status()!.shadow as Array<{ view: string; requests: number; ready: boolean }>;
  assert.deepEqual(shown.map((s) => [s.view, s.requests, s.ready]), [["nav-badge", 3, false]]);
  const failing = ticker.shadow({ view: "broken", key: "", requests: 1, legacy: { get data(): unknown { throw new Error("boom"); }, asOfMs: T0 } });
  assert.equal(failing, false);
  assert.ok(posted.some((m) => m.type === "log" && m.step === "view.shadow_failed"));
});

/**
 * BACKSTOP: 6,000 polls of 10 ms, at least 60 s. A real read-model thread's first view pass compiles
 * its modules under tsx; under coverage beside a parallel suite the status body took 8.4 s locally
 * (nav-badge alone 5.2 s on the views thread) and once 22.4 s, past the old 2,000-poll bound, on a
 * healthy worker. A thread that never answers still fails here, by name.
 */
const UNTIL_POLLS = 6_000;

async function until(done: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < UNTIL_POLLS && !done(); i++) await sleep(10);
  assert.ok(done(), what);
}

test("the worker branch hands a shadow message to its comparator", async (t) => {
  const stateDir = scratch(t, "shadow-branch");
  const ledgerDir = scratch(t, "shadow-branch-rows");
  writeFileSync(join(ledgerDir, "ledger.ndjson"), `${row(T0, "run.start", { task_id: "W1-T1" })}\n`);
  const posted: ReadModelWorkerMessage[] = [];
  let onMessage: ((msg: { type?: string }) => void) | undefined;
  const signal = new SharedArrayBuffer(8);
  const port = { on: (_event: "message", run: (msg: { type?: string }) => void) => void (onMessage = run), postMessage: (m: unknown) => void posted.push(m as ReadModelWorkerMessage), close: () => {} };
  runReadModelWorker(port, { kind: "remudero-read-model", stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 5, signal });
  closesFirst(t, "worker branch stopped", () => onMessage?.({ type: "stop" }));
  await until(() => posted.some((m) => m.type === "body" && m.entry.view === "read-model"), "the status view materialized");
  onMessage?.({ type: "shadow", view: "read-model", key: "", requests: 2, legacy: { data: { instances: [] }, asOfMs: T0 } } as { type: string });
  // The comparator lives on the view thread, so the diff row arrives a message later.
  await until(() => posted.some((m) => m.type === "log" && m.step === VIEW_SHADOW_DIFF_STEP && m.extra.view === "read-model"), "the view thread compared the sample");
});

test("serve posts a shadow sample to a real worker thread which writes the diff row", async (t) => {
  const stateDir = scratch(t, "shadow-thread");
  const ledgerDir = scratch(t, "shadow-thread-rows");
  writeFileSync(join(ledgerDir, "ledger.ndjson"), `${row(T0, "run.start", { task_id: "W1-T1" })}\n`);
  const logs: Array<[string, Record<string, unknown> | undefined]> = [];
  const handle = createReadModelWorker({ stateDir, instances: [{ name: "core", ledgerDir }], tickMs: 20, log: (step, extra) => void logs.push([step, extra]) });
  closesFirst(t, "worker handle stopped", () => handle.stop());
  handle.shadow({ view: "read-model", key: "", requests: 1 });
  handle.start();
  await until(() => handle.body("read-model") !== undefined, "the worker posted its status body");
  handle.shadow({ view: "read-model", key: "", requests: 1, legacy: { data: { instances: [] }, asOfMs: T0 } });
  await until(() => logs.some(([step]) => step === VIEW_SHADOW_DIFF_STEP), "the worker compared the sample");
  const [, extra] = logs.find(([step]) => step === VIEW_SHADOW_DIFF_STEP)!;
  assert.equal(extra?.view, "read-model");
  await until(() => Array.isArray((handle.body("read-model")?.body.data as { shadow?: unknown }).shadow), "the status view shows readiness");
});

/**
 * Captured on the host, 2026-10-01T06:33Z: `now?instance=console` `board.groups.queued` classified `real`
 * with the same 167 ids on both sides. UI-T36 and UI-T35 sort by a `sweep.disposed` row the live file's
 * compaction pruned (09-21T16:03, 09-20T21:13), newer than its oldest row (09-14T01:14), so legacy
 * dated them by their merge; UI-T37 swapped places with UI-T35 as a result.
 */
const CONSOLE_SAMPLE_MS = Date.parse("2026-10-01T06:33:28.040Z");
const CONSOLE_HORIZON_MS = Date.parse("2026-09-14T01:14:47.493Z");
const QUEUED_LEGACY = ["UI-T54", "API-T55", "UI-T53", "UI-T50", "UI-T51", "API-T53", "API-T54", "API-T51", "API-T52", "API-T39", "UI-T38", "UI-T47", "UI-T49", "UI-T45", "CONSOLE-T34", "UI-T44", "API-T48", "API-T50", "API-T47", "API-T49", "API-T45", "API-T41", "API-T46", "API-T42", "UI-T40", "API-T34", "API-T40", "UI-T37", "UI-T36", "UI-T35", "API-T37"];
const QUEUED_VIEW = ["UI-T54", "API-T55", "UI-T36", "UI-T53", "UI-T50", "UI-T51", "API-T53", "API-T54", "API-T51", "API-T52", "API-T39", "UI-T38", "UI-T47", "UI-T49", "UI-T45", "CONSOLE-T34", "UI-T44", "API-T48", "API-T50", "API-T47", "API-T49", "API-T45", "API-T41", "API-T46", "API-T42", "UI-T40", "API-T34", "API-T40", "UI-T35", "UI-T37", "API-T37"];

/** The console's live rows for the three tasks, and each one's sort-key row on each side. */
const CONSOLE_LIVE = legacyRowIndex([
  { ts: "2026-09-14T01:14:47.493Z", step: "dispatch.starvation.escalated", task_id: "daemon" },
  { ts: "2026-09-20T20:28:12.102Z", step: "verdict.merged", task_id: "UI-T35" },
  { ts: "2026-09-20T20:28:13.999Z", step: "verdict.merged", task_id: "UI-T36" },
  { ts: "2026-09-20T20:47:36.765Z", step: "verdict.merged", task_id: "UI-T37" },
]);

function queuedClass(sortKeys: Record<string, ShadowLatest>, rows?: ReturnType<typeof legacyRowIndex>): { classification: string; reason: string } {
  const diff = diffViewData({ queued: QUEUED_LEGACY }, { queued: QUEUED_VIEW })[0]!;
  assert.deepEqual(diff.ids, [], "the same ids on both sides: nothing to read rows for");
  const ev = readShadowEvidence([], { ids: diff.ids, legacyAsOfMs: CONSOLE_SAMPLE_MS, viewAsOfMs: CONSOLE_SAMPLE_MS, legacyHorizonMs: CONSOLE_HORIZON_MS, ...(rows ? { legacyRows: rows } : {}) });
  return classifyShadowDiff({ ...diff, sortKeys }, ev);
}

const keyed = (id: string, legacy: string, view: string): [string, ShadowLatest] => [id, { legacy: `${id}#${legacy}`, view: `${id}#${view}` }];

test("a group listing the same ids in another order is explained by rows the live file pruned", () => {
  const sortKeys = Object.fromEntries([
    keyed("UI-T36", "2026-09-20T20:28:13.999Z", "2026-09-21T16:03:10.652Z"),
    keyed("UI-T35", "2026-09-20T20:28:12.102Z", "2026-09-20T21:13:00.205Z"),
    keyed("UI-T37", "2026-09-20T20:47:36.765Z", "2026-09-20T20:47:36.765Z"),
  ]);
  const got = queuedClass(sortKeys, CONSOLE_LIVE);
  assert.equal(got.classification, "legacy_horizon", got.reason);
  assert.match(got.reason, /2 legacy_horizon/);
  assert.equal(queuedClass(sortKeys).classification, "real", "without legacy's own rows a pruned row newer than its oldest one is invisible");
  const held = { ...CONSOLE_LIVE, "UI-T36": [...CONSOLE_LIVE["UI-T36"]!, `${Date.parse("2026-09-21T16:03:10.652Z")}|sweep.disposed`] };
  assert.equal(queuedClass(sortKeys, held).classification, "real", "a sort-key row legacy held explains nothing: the view's row must be one it lacks");
});

test("an order diff whose moved id nothing explains is real", () => {
  const sortKeys = Object.fromEntries([
    keyed("UI-T36", "2026-09-20T20:28:13.999Z", "2026-09-21T16:03:10.652Z"),
    keyed("UI-T35", "2026-09-20T20:28:12.102Z", "2026-09-20T20:28:12.102Z"),
  ]);
  const got = queuedClass(sortKeys, CONSOLE_LIVE);
  assert.equal(got.classification, "real", got.reason);
  assert.match(got.reason, /no measured row explains UI-T3[57]/);
  assert.deepEqual(movedIds(["a", "b", "c", "d"], ["d", "a", "b", "c"]), ["d"]);
  const gap = classifyShadowDiff({ path: "q", legacy: ["a", "b"], view: ["b", "a"], ids: [], sortKeys: Object.fromEntries([keyed("b", "2026-10-01T06:00:00.000Z", "2026-10-01T06:30:00.000Z")]) },
    readShadowEvidence([], { ids: [], legacyAsOfMs: CONSOLE_SAMPLE_MS, viewAsOfMs: Date.parse("2026-10-01T06:20:00.000Z") }));
  assert.equal(gap.classification, "timing", "a sort-key row between the two ages");
});

test("a group member only one side lists is judged on its own rows and never by a neighbour", (t) => {
  const db = evidenceDb(t);
  const ev = (ids: string[]): ShadowEvidence => readShadowEvidence([db], { ids, legacyAsOfMs: T0, viewAsOfMs: T0, legacyHorizonMs: T0 - DAY });
  const one = diffViewData({ blocked: ["W1-T1"] }, { blocked: ["W1-T1", "W1-T3"] })[0]!;
  assert.equal(classifyShadowDiff(one, ev(one.ids)).classification, "legacy_horizon");
  const two = diffViewData({ blocked: [] }, { blocked: ["W1-T3", "W1-T2"] })[0]!;
  const got = classifyShadowDiff(two, ev(two.ids));
  assert.equal(got.classification, "real", "W1-T3's horizon row does not explain W1-T2");
  assert.match(got.reason, /no measured row explains W1-T2 \(1 legacy_horizon, 1 real\)/);
  const dup = diffViewData({ blocked: ["W1-T3", "W1-T3"] }, { blocked: ["W1-T3", "W1-T3"] });
  assert.deepEqual(dup, []);
  const viewDup = classifyShadowDiff({ path: "blocked", legacy: ["W1-T3"], view: ["W1-T3", "W1-T3"], ids: [] }, ev([]));
  assert.equal(viewDup.classification, "real", viewDup.reason);
  const typed = classifyShadowDiff({ path: "blocked", legacy: [1], view: ["1"], ids: [] }, ev([]));
  assert.equal(typed.classification, "real", typed.reason);
});

test("a member legacy read after the view's age is timing by legacy's own row before the projector ingests it", (t) => {
  // Captured 2026-10-01T05:47:09Z after serve recycled at 05:42:08: board.counts.running read real for W1-T4810,
  // whose dispatch.claim (05:46:25.298Z) legacy's live file held and the read model had not yet ingested.
  const db = evidenceDb(t);
  const claim = { ts: "2026-10-01T05:46:25.298Z", step: "dispatch.claim", task_id: "W1-T4810", run_id: "W1-T4810-1790831583056" };
  const input = { ids: ["W1-T4810"], legacyAsOfMs: Date.parse("2026-10-01T05:47:09.082Z"), viewAsOfMs: Date.parse("2026-10-01T05:42:08.142Z"), legacyHorizonMs: T0 - DAY };
  const members = { legacy: ["W1-T4810"], view: [] };
  const diff = { path: "board.counts.running", legacy: 1, view: 0, ids: [], members };
  const seen = classifyShadowDiff(diff, readShadowEvidence([db], { ...input, legacyRows: legacyRowIndex([claim]) }));
  assert.equal(seen.classification, "timing", seen.reason);
  assert.equal(classifyShadowDiff(diff, readShadowEvidence([db], input)).classification, "real", "the read model alone holds no row for it yet");
  const pr = readShadowEvidence([db], { ...input, ids: ["8280"], legacyRows: legacyRowIndex([{ ts: "2026-10-01T05:46:30.000Z", step: "sweep.disposed", pr_number: 8280 }]) });
  assert.ok(pr.namedInGap.has("8280"), "a pull request's row names its number");
});

test("a member named only by a row compaction pruned after legacy's horizon is legacy_horizon", (t) => {
  // Measured on core 2026-10-01T07:2xZ: W1-T3741 has 39 fact rows since the live file's oldest row (09-25T16:50:54Z),
  // and the live file holds 10 of them; its 09-28 run.start is gone from it, so legacy and the view disagree on it.
  const dir = scratch(t, "shadow-pruned");
  const kept = [
    { ts: "2026-09-25T16:50:54.561Z", step: "daemon.boot", task_id: "daemon" },
    { ts: "2026-09-28T07:51:51.578Z", step: "verdict", task_id: "W1-T3741", verdict: "failed" },
  ];
  const pruned = { ts: "2026-09-28T07:47:25.515Z", step: "run.start", task_id: "W1-T3741" };
  writeFileSync(join(dir, "ledger.ndjson"), [...kept, pruned].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const clock = fixedClock(Date.parse("2026-10-01T06:36:51.199Z"));
  const db = openProjectorReadModel(scratch(t, "shadow-pruned-state"), "core", clock);
  closesFirst(t, "db closed", () => db.close());
  const got = acquireLease(db, { clock });
  if (!got.ok) throw new Error("lease");
  createLedgerProjector({ ledgerDir: dir, db, lease: got.lease, clock }).tick();
  const input = { ids: ["W1-T3741"], legacyAsOfMs: clock.now(), viewAsOfMs: clock.now(), legacyHorizonMs: Date.parse("2026-09-25T16:50:54.561Z") };
  const diff = { path: "board.counts.blocked", legacy: 0, view: 1, ids: [], members: { legacy: [], view: ["W1-T3741"] } };
  const seen = classifyShadowDiff(diff, readShadowEvidence([db], { ...input, legacyRows: legacyRowIndex(kept) }));
  assert.equal(seen.classification, "legacy_horizon", seen.reason);
  assert.equal(classifyShadowDiff(diff, readShadowEvidence([db], input)).classification, "real", "every row of it is newer than legacy's oldest one");
  const whole = classifyShadowDiff(diff, readShadowEvidence([db], { ...input, legacyRows: legacyRowIndex([...kept, pruned]) }));
  assert.equal(whole.classification, "real", "a live file holding every row explains nothing");
});

test("a sample is skipped and never compared while either side says it is not ready", () => {
  // 2026-10-01 17:38:02-17:40:48Z: serve restarted onto 23a76fb9 and re-read the ledger. Bodies built mid-rebuild
  // said so in their sources (ledger:core catching_up, then "not projected yet"), yet every diff they made was real.
  const clock = steppedClock();
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => NONE });
  const sample = (legacy: Record<string, unknown>, sources: Array<Record<string, unknown>>): ReturnType<typeof shadow.compare> =>
    shadow.compare({ view: "repositories", key: "", requests: 1, legacy: { data: { condition: "healthy" }, asOfMs: T0, ...legacy }, body: { data: { condition: "down" }, asOf: null, sources: sources as never } });
  const catchingUp = sample({}, [{ name: "ledger:core", asOf: null, state: "stale", phase: "catching_up" }, { name: "repositories:core", asOf: null, state: "fresh" }]);
  assert.deepEqual(catchingUp, { view: "repositories", key: "", diffs: [], skipped: "view ledger:core catching_up" });
  assert.equal(sample({}, [{ name: "repositories:core", asOf: null, state: "unavailable", phase: "warming" }]).skipped, "view repositories:core warming");
  assert.equal(sample({ unready: "analytics:core warming" }, []).skipped, "legacy analytics:core warming");
  let r = shadow.readiness()[0]!;
  assert.deepEqual([r.samples, r.diffs.real, r.skipped, r.lastSkipReason, r.lastSkippedMs], [0, 0, 3, "legacy analytics:core warming", T0]);
  assert.match(r.reason, /; 3 sample\(s\) skipped while a side was not ready \(last: legacy analytics:core warming\)/);
  // The negative controls: a body whose sources claim it is ready, or are merely behind or structurally
  // unavailable (an instance with no plan), and that differs is a real diff.
  const ready = sample({}, [{ name: "ledger:core", asOf: null, state: "stale", phase: "behind" }, { name: "plan:core", asOf: null, state: "unavailable" }]);
  assert.equal(ready.skipped, undefined);
  assert.deepEqual(ready.diffs.map((d) => d.classification), ["real"]);
  r = shadow.readiness()[0]!;
  assert.deepEqual([r.samples, r.diffs.real, r.skipped], [1, 1, 3]);
});

test("legacy's own unready sources ride on the sampled request", () => {
  const posted: ShadowRequest[] = [];
  const warming: ViewDefinition = { name: "nav-badge", version: 1, compute: () => ({ data: { count: 0 }, sources: [{ name: "analytics:core", asOf: null, state: "unavailable", phase: "warming" }] }) };
  legacyViewSampler({ legacy: [warming], clock: fixedClock(T0), defer: (run) => run(), post: (request) => posted.push(request) })("nav-badge", "", new URLSearchParams());
  assert.equal(posted[0]?.legacy?.unready, "analytics:core warming");
});

/** W1-T18498: a view compared once an hour, over a store, as a sleeping lane's is. */
function hourly(keys = [""], saved: Record<string, ViewShadowState> = {}) {
  const clock = steppedClock();
  const states = saved;
  const store = { load: () => structuredClone(states), save: (view: string, state: ViewShadowState) => void (states[view] = JSON.parse(JSON.stringify(state)) as ViewShadowState) };
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => NONE, store });
  const sample = (real = false, requests = 0): void => {
    for (const key of keys) shadow.compare({ view: "workstreams", key, requests, legacy: { data: { n: real ? 1 : 2 }, asOfMs: T0 }, body: { data: { n: 2 }, asOf: null } });
  };
  return { clock, states, sample, read: () => shadow.readiness()[0]!, stored: () => shadowReadiness("workstreams", states.workstreams!, clock.now()),
    hours: (n: number, requests = 0) => { for (let i = 0; i < n; i++) { clock.advance(HOUR); sample(false, requests); } } };
}

test("W1-T18498 criterion 3: a view compared once an hour is ready after 72 different hours, not after 72 samples", () => {
  const h = hourly();
  h.sample();
  h.hours(70);
  assert.equal(h.read().ready, false);
  assert.match(h.read().reason, /71 of 1440 samples .*; matching samples in 71 of 72 different hours/);
  h.sample();
  h.sample();
  assert.equal(h.read().ready, false, "two more samples in the same hour are no new hour");
  h.hours(1);
  assert.equal(h.read().ready, true, h.read().reason);
  assert.equal(h.read().reason, "zero real diffs in 74 samples in 72 different hours");
  assert.equal(h.stored().ready, true, "the persisted counters say the same");
  assert.equal("hourly" in h.read(), false, "the count stays in the store; the reason shows it");
});

test("W1-T18498 criterion 3: more keys and more traffic ask for more samples, as the daily rule does", () => {
  const two = hourly(["instance=core", "instance=site"]);
  two.sample();
  two.hours(71);
  assert.equal(two.read().ready, true, two.read().reason);
  assert.equal(shadowReadiness("workstreams", two.states.workstreams!, two.clock.now(), 3).ready, false, "144 samples are not an hourly one for each of three keys");
  const busy = hourly();
  busy.sample();
  busy.hours(71, 2);
  assert.equal(busy.read().ready, false, `about 48 requests a day ask for about 144 samples: ${busy.read().reason}`);
});

test("W1-T18498 criterion 4: a real difference or a gap of more than six hours starts an unfinished count of hours again", () => {
  const h = hourly();
  h.sample();
  h.hours(70);
  h.clock.advance(6 * HOUR);
  h.sample();
  assert.equal(h.read().ready, true, "control: a gap of six hours keeps the count");

  const gap = hourly();
  gap.sample();
  gap.hours(70);
  gap.clock.advance(6 * HOUR + 1);
  gap.sample();
  assert.match(gap.read().reason, /matching samples in 1 of 72 different hours/);

  const real = hourly();
  real.sample();
  real.hours(71);
  assert.equal(real.read().ready, true, "control");
  real.clock.advance(HOUR);
  real.sample(true);
  assert.deepEqual([real.read().ready, real.states.workstreams!.hourly], [false, undefined], "a real difference ends a full count too");
  real.hours(71);
  assert.equal(real.read().ready, false, real.read().reason);
  real.hours(1);
  assert.equal(real.read().ready, true, real.read().reason);
});

test("W1-T18498 criterion 4: a gap does not take back a full count, whose view is no longer woken", () => {
  const h = hourly();
  h.sample();
  h.hours(71);
  h.clock.advance(30 * HOUR);
  assert.equal(h.read().ready, true);
  h.sample();
  assert.equal(h.read().ready, true, h.read().reason);
});

test("W1-T18498 criterion 4: a record from before the count starts at zero hours, whatever its streak", () => {
  // OBSERVED 2026-12-23: workstreams still held 331 matching samples from 2026-11-10.
  const old = { requests: 0, firstRequestMs: T0 - 43 * DAY, samples: 331, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 }, streakSamples: 331, streakSinceMs: T0 - 43 * DAY, lastRealMs: null, streakKeys: [""] };
  const h = hourly([""], { workstreams: old });
  assert.equal(h.read().ready, false);
  h.sample();
  assert.match(h.read().reason, /332 of 1440 samples .*; matching samples in 1 of 72 different hours/);
});

test("W1-T18498 criterion 5: a view ready by a full day of samples stays ready with no count of hours", () => {
  const state: ViewShadowState = { requests: 0, firstRequestMs: T0 - 2 * DAY, samples: 1440, diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 }, streakSamples: 1440, streakSinceMs: T0 - 2 * DAY, lastRealMs: null, streakKeys: [""] };
  const ready = shadowReadiness("agent", state, T0);
  assert.deepEqual([ready.ready, ready.reason], [true, "zero real diffs in 1440 samples over 2 day(s)"]);
  assert.equal(shadowReadiness("agent", { ...state, streakSamples: 1439 }, T0).ready, false, "control: the day itself is still asked for");
});

/** A view read once a minute beside its route, both over one value the test moves; `rebuild` false leaves the last body. */
function sampledMinutes() {
  let at = T0;
  let value = "paused";
  const clock: Clock = { now: () => at, date: () => new Date(at), iso: () => new Date(at).toISOString() };
  let body = { data: { control: value }, asOf: "", sources: [{ name: "probe:core", asOf: "", state: "fresh" as const }] };
  const route: ViewDefinition = { name: "flags", version: 1, shadowPrevious: "probe:core", compute: () => ({ data: { control: value }, sources: [] }) };
  const posted: ShadowRequest[] = [];
  const sample = legacyViewSampler({ legacy: [route], clock, defer: (run) => run(), post: (request) => posted.push(request) });
  const shadow = createViewShadow({ clock, log: () => {}, evidence: () => ({ namedInGap: new Set(), namedBeforeHorizon: new Set() }) as unknown as ShadowEvidence });
  const minute = (rebuild: boolean, next = value): { classes: string[]; skipped: string | undefined } => {
    if (rebuild) body = { data: { control: value }, asOf: clock.iso(), sources: [{ name: "probe:core", asOf: clock.iso(), state: "fresh" }] };
    at += 20_000;
    value = next;
    sample("flags", "", new URLSearchParams());
    const compared = shadow.compare({ view: "flags", key: "", requests: 0, legacy: posted.at(-1)!.legacy!, body });
    at += 40_000;
    return { classes: compared.diffs.map((d) => d.classification), skipped: compared.skipped };
  };
  return { minute, state: () => shadow.readiness().find((state) => state.view === "flags")! };
}

test("W1-T18763 criterion 1: a sample whose body missed one rebuild is skipped, counted and named, and keeps the matches", () => {
  const { minute, state } = sampledMinutes();
  assert.deepEqual([minute(true), minute(true)], [{ classes: [], skipped: undefined }, { classes: [], skipped: undefined }], "control: both sides agree");
  assert.deepEqual(minute(true, "running").classes, ["timing"], "control: the route read the view's value the time before");
  const missed = minute(false);
  assert.deepEqual(missed, { classes: [], skipped: "view probe:core missed a rebuild: read at 2026-09-30T12:02:00.000Z, before legacy's previous read" });
  assert.deepEqual([state().streakSamples, state().skipped, state().lastSkipReason], [3, 1, missed.skipped], "the matches stay, and the skip is on record");
  assert.deepEqual([minute(true), state().streakSamples], [{ classes: [], skipped: undefined }, 4], "the rebuilt body is compared again");
});

test("W1-T18763 criterion 2: a body that misses a second rebuild is compared, and its old value is a real difference", () => {
  const { minute, state } = sampledMinutes();
  minute(true);
  minute(true, "running");
  minute(false);
  assert.deepEqual([minute(false), state().streakSamples], [{ classes: ["real"], skipped: undefined }, 0]);
});

function projectTicker(t: TestCtx) {
  const stateDir = scratch(t, "shadow-projects"), clock = steppedClock();
  writeFileSync(join(stateDir, "ledger.ndjson"), "");
  switchViewsOn(stateDir, ["projects"], "auto");
  const view: ReadModelView = {
    name: "projects", version: 1, perInstance: true,
    materialize: ({ instances }) => instances.map(({ state }) => ({ key: viewKey(new URLSearchParams({ instance: state.instance })), data: 2, sources: [] })),
  };
  let status: ShadowReadiness[] = [];
  const start = (names: string[]) => {
    const ticker = createReadModelTicker({
      stateDir, clock, oracle: "off", views: [view, readModelStatusView],
      instances: names.map(name => ({ name, ledgerDir: stateDir })),
      post: msg => {
        if (msg.type === "body" && msg.entry.view === "read-model") status = (msg.entry.body.data as { shadow?: ShadowReadiness[] }).shadow ?? [];
      },
    });
    ticker.tick();
    return ticker;
  };
  let ticker = start(["core", "site"]);
  closesFirst(t, "project ticker released", () => ticker.release());
  return {
    clock,
    sample(instance: string, data = 2) {
      assert.equal(ticker.shadow({ view: "projects", key: `instance=${instance}`, requests: 0, legacy: { data, asOfMs: clock.now() } }), true);
    },
    readiness() {
      clock.advance(1_000);
      ticker.tick();
      return status.find(row => row.view === "projects")!;
    },
    warmReadiness(names = ["core", "site"]) {
      const worker = createReadModelWorker({ stateDir, clock, instances: names.map(name => ({ name, ledgerDir: stateDir })) });
      const data = worker.body("read-model")!.body.data as { shadow: ShadowReadiness[] };
      return data.shadow.find(row => row.view === "projects")!;
    },
    restart(names: string[]) {
      ticker.release();
      status = [];
      ticker = start(names);
    },
  };
}

test("W1-T19902 criterion 1: surplus matching hours and samples cannot qualify another project", (t) => {
  const f = projectTicker(t);
  f.sample("site");
  for (let hour = 0; hour < 72; hour++) {
    f.sample("core");
    f.clock.advance(VIEW_SHADOW_SAMPLE_MS);
    f.sample("core");
    f.clock.advance(HOUR - VIEW_SHADOW_SAMPLE_MS);
  }
  const short = f.readiness();
  assert.equal(short.ready, false);
  assert.match(short.reason, /project site/);
  for (let hour = 0; hour < 72; hour++) {
    f.sample("site");
    f.clock.advance(HOUR);
  }
  assert.equal(f.readiness().ready, true);
  f.sample("site", 1);
  assert.equal(f.readiness().ready, false);
  assert.match(f.readiness().reason, /project core/);
});

test("W1-T19902 criterion 2: the worker still requires a committed project page after its sample ages out", (t) => {
  const f = projectTicker(t);
  f.sample("site");
  for (let hour = 0; hour < 72; hour++) {
    f.sample("core");
    f.clock.advance(HOUR);
  }
  const status = f.readiness();
  assert.equal(status.keys, 2);
  assert.equal(status.requiredSamples, 2 * 1440);
  assert.equal(status.ready, false);
  assert.match(status.reason, /project site/);
  assert.deepEqual(status.projectPages, ["instance=core", "instance=site"]);
  const warm = f.warmReadiness();
  assert.equal(warm.reason, status.reason);
  assert.equal(Object.hasOwn(warm, "projectPages"), false, "serve publishes the verdict, not the worker's page list");

  f.restart(["core"]);
  const remaining = f.readiness();
  assert.equal(remaining.keys, 1);
  assert.equal(remaining.ready, true, remaining.reason);
  const kept = f.warmReadiness(["core"]);
  assert.equal(kept.ready, true, "a warm boot over the same projects keeps the verdict");
  assert.equal(Object.hasOwn(kept, "projectPages"), false);
  const widened = f.warmReadiness();
  assert.equal(widened.ready, false, "a warm boot that needs a page the verdict does not cover refuses it");
  assert.match(widened.reason, /committed project pages need current per-project shadow counts/);
  f.restart(["core", "new-project"]);
  const joined = f.readiness();
  assert.equal(joined.keys, 2);
  assert.equal(joined.ready, false);
  assert.match(joined.reason, /project new-project/);
});

test("W1-T19902 criterion 3: the per-project rule leaves shared and paged view readiness as before", () => {
  const snapshotKey = "a".repeat(64), scope = { instance: "core", repository: "owner/repo" };
  const old: ViewShadowState = {
    requests: 0, firstRequestMs: T0 - 3 * DAY, samples: 1440,
    diffs: { legacy_horizon: 0, timing: 0, dedupe: 0, real: 0 },
    streakSamples: 1440, streakSinceMs: T0 - DAY, lastRealMs: null,
    hourly: { samples: 1440, hours: 72, newestHour: Math.floor(T0 / HOUR), newestMs: T0 },
  };
  let unreadable = false;
  const shadow = createViewShadow({
    clock: fixedClock(T0), log: () => {}, evidence: () => NONE, qualifications: { inbox: "policy" },
    projectPages: { projects: () => {
      if (unreadable) throw new Error("view_body unavailable");
      return new Map([["instance=core", "core"]]);
    } },
    populations: () => ({
      inbox: { policy: "policy", generation: "current", snapshotKey, scope, pages: [{ key: "", logicalKey: "page", incarnation: "life", section: "all", index: 0 }] },
    }),
    populationViews: ["inbox"],
    store: { load: () => ({
      projects: old,
      shared: { ...old, streakSamples: 72 },
      ['\u0000qualification:["inbox","policy"]']: {
        ...old, view: "inbox", qualificationGeneration: "policy",
        population: { generation: "current", scope, pages: [{ logicalKey: "page", incarnation: "life", samples: 1439, sinceMs: T0 - DAY, lastSampleMs: T0 }] },
      },
    }), save: () => {} },
  });
  const result = Object.fromEntries(shadow.readiness().map(row => [row.view, row]));
  assert.equal(result.shared!.ready, true);
  assert.match(result.shared!.reason, /72 different hours/);
  assert.equal(result.inbox!.ready, false);
  assert.match(result.inbox!.reason, /current page page still needs its own full day/);
  assert.equal(result.projects!.ready, false);
  assert.match(result.projects!.reason, /project core/);

  unreadable = true;
  const failed = shadow.readiness().find(row => row.view === "projects")!;
  assert.equal(failed.ready, false);
  assert.match(failed.reason, /cannot read committed project pages: view_body unavailable/);
});
