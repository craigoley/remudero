/**
 * W1-T13159 — A TASK HELD FOR AN OPERATOR BUILD SAYS SO. The fleet cannot push a workflow file (W1-T5351), so dispatch
 * leaves such a task for a person. Nothing told that person: not the filing lint, not the daemon's ledger, not the board.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runDaemon, type DaemonDeps } from "#src/lib/daemon.js";
import * as drain from "#src/lib/drain.js";
import { operatorReleasePin } from "#src/lib/operator-release.js";
import { parseTasksFromYaml, RELEASE_LEDGER_STEP, type Plan, type Task } from "#src/lib/plan.js";
import type { BoardCatalogContext } from "#src/lib/serve-plan-reload.js";
import { buildStatusBoard, renderStatusBoardText, type StatusBoardDeps } from "#src/lib/status-board.js";
import type { GitHub } from "#src/lib/status.js";
import { lintTask, promoteIntroducedPlanOnlyDiagnostics, type LintOpts } from "#src/lib/task-linter.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { fakeGitHub } from "#test/helpers/fake-github.js";

const CI = ".github/workflows/ci.yml";
const NOW = Date.parse("2026-12-01T12:00:00.000Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function record(id: string, over: Record<string, unknown> = {}): Task {
  const fields: Record<string, unknown> = {
    title: `Task ${id}`, repo: "remudero", type: "implement", verify: "auto", risk: "high", band_meaning: "span", depends_on: [], status: "queued",
    files: [CI, `src/${id}.ts`], origin: "architect", acceptance: [{ claim: "c", proof: `unit test: test/${id}.test.ts` }], ...over,
  };
  const lines = Object.entries(fields).map(([key, value]) => `  ${key}: ${JSON.stringify(value)}`);
  return parseTasksFromYaml([`- id: ${id}`, ...lines].join("\n"), `plan/tasks.d/${id}-t.yaml`)[0]!;
}

const planOf = (...tasks: Task[]): Plan => ({ tasks, byId: new Map(tasks.map((t) => [t.id, t])) });

// ── 1. THE FILING LINT ────────────────────────────────────────────────────────────────────────────

/** The options `lint-plan --base` sets for a task its diff adds or changes; a whole-plan pass and dispatch set none. */
const CHANGED: LintOpts = { blockedDisposition: { baseTask: undefined } };
const findings = (task: Task, opts: LintOpts = CHANGED) => lintTask(task, opts).violations.filter((v) => v.check === "operator-build");

test("W1-T13159 criterion 1: a new or changed record with a workflow path gets one warning that names the path and the wait", () => {
  const [finding, ...rest] = findings(record("W1-T1"));
  assert.deepEqual(rest, []);
  assert.equal(finding?.severity, "warn");
  assert.ok(finding.message.startsWith(`${CI} is a workflow file: the fleet cannot push it (W1-T5351), so this task waits for an operator build.`), finding.message);
  assert.match(finding.message, /declare `operator_build: true`/);
  assert.ok(!finding.message.includes("src/W1-T1.ts"), "only the workflow path is named");

  const two = findings(record("W1-T2", { files: ["./.github/workflows/release.yml", CI] }));
  assert.equal(two.length, 1, "one finding for the record, whatever the number of paths");
  assert.ok(two[0]!.message.startsWith(`./.github/workflows/release.yml, ${CI} are workflow files: the fleet cannot push them`));
});

test("W1-T13159 criterion 1: a record that declares operator_build: true has acknowledged the wait and gets no finding", () => {
  assert.deepEqual(findings(record("W1-T1", { operator_build: true })), [], "the plan loader keeps the field");
  for (const value of [false, "true"]) {
    assert.equal(findings(record("W1-T1", { operator_build: value })).length, 1, `${JSON.stringify(value)} is not an acknowledgement`);
  }
  assert.ok(!("operator_build" in record("W1-T1")), "a record that declares none carries no new key, so its pins stay as they were");
});

test("W1-T13159 criterion 1: the finding never refuses a filing, and it stays silent where nothing is being filed", () => {
  const task = record("W1-T1");
  const [finding] = findings(task);
  assert.equal(promoteIntroducedPlanOnlyDiagnostics([finding!], undefined, true)[0]!.severity, "warn", "a plan-only filing does not promote it");
  assert.equal(lintTask(task, CHANGED).ok, true, "the record passes with the finding on it");

  assert.deepEqual(findings(task, {}), [], "a whole-plan pass or a dispatch lint has no diff, so the standing plan is not reported");
  assert.deepEqual(findings(record("W1-T1", { files: ["src/a.ts", ".github/CODEOWNERS"] })), [], "no workflow path");
  assert.deepEqual(findings(record("W1-T1", { files: undefined })), [], "no files at all");
  assert.deepEqual(findings(record("W1-T1", { status: "blocked", retirement: "withdrawn" })), [], "a closed record waits for no build");
});

// ── 2. THE DAEMON'S ROW ───────────────────────────────────────────────────────────────────────────

/** The real daemon loop over `ticks` polls: what it started, each operator-build row it wrote, and its selection passes. */
async function drive(plan: Plan, ticks: number, deps: Partial<DaemonDeps> = {}) {
  const started: string[] = [];
  const rows: Record<string, unknown>[] = [];
  let polls = 0;
  let passes = 0;
  await runDaemon(plan, {
    ...hostIndependentDaemonDeps(),
    refreshMerged: () => (id: string) => started.includes(id),
    beginSelectionPass: () => { passes += 1; },
    runOne: async (id: string) => {
      started.push(id);
      return { taskId: id, runId: `${id}-run`, merged: true, costUsd: 0, verdict: "merged" };
    },
    sleep: async () => {},
    checkStop: () => (++polls > ticks ? "test stop" : undefined),
    log: (step: string, extra: Record<string, unknown> = {}) => { if (step === "dispatch.operator_build_routed") rows.push(extra); },
    ...deps,
  } as DaemonDeps, { headroomEnabled: false });
  return { started, rows, passes };
}

test("W1-T13159 criterion 2: the daemon writes one operator_build_routed row per held task, not one per tick", async () => {
  const held = record("W1-T1", { files: [CI, "src/a.ts", ".github/workflows/release.yml"] });
  const { started, rows, passes } = await drive(planOf(held, record("W1-T2", { files: ["src/b.ts"] })), 5);
  assert.ok(passes > 2, `control: the selector ran ${passes} times`);
  assert.deepEqual(rows.map(({ contract_revision: revision, ...row }) => ({ ...row, revision: typeof revision })),
    [{ task: "W1-T1", paths: [CI, ".github/workflows/release.yml"], revision: "string" }]);
  assert.deepEqual(started, ["W1-T2"], "the held task is never started; the one beside it is");
});

test("W1-T13159 criterion 2: a changed contract is written again, once, and an unchanged reload is not", async () => {
  const before = record("W1-T1");
  const after = record("W1-T1", { files: [CI, ".github/workflows/release.yml"] });
  let reloads = 0;
  // Every read builds a new Task object, as a real reload does, so the key must be the contract and not the object.
  const { rows } = await drive(planOf(before), 8, { reloadPlan: () => planOf(structuredClone(++reloads < 4 ? before : after)) });
  assert.ok(reloads > 4, "control: the daemon reloaded past the change");
  assert.deepEqual(rows.map((row) => row.paths), [[CI], [CI, ".github/workflows/release.yml"]]);
  assert.notEqual(rows[0]!.contract_revision, rows[1]!.contract_revision, "each row carries the revision it was written for");
});

test("W1-T13159 criterion 2: a record that is not queued is waiting for no build, so the daemon names none", async () => {
  const { started, rows } = await drive(planOf(record("W1-T1", { status: "blocked", retirement: "withdrawn" }), record("W1-T2", { status: "done" })), 3);
  assert.deepEqual({ started, rows }, { started: [], rows: [] });
});

test("W1-T13159 criterion 2: the drain's own logger still writes one row per task id, in its own shape", () => {
  const rows: unknown[] = [];
  const log = (step: string, detail: Record<string, unknown>) => rows.push({ step, ...detail });
  const once = drain.operatorBuildRoutedLogger(new Set(), log);
  once(record("W1-T1"));
  once(record("W1-T1", { priority: 2 }));
  assert.deepEqual(rows, [{ step: "dispatch.operator_build_routed", task: "W1-T1", paths: [CI] }]);
});

// ── 3. THE BOARD'S SECTION ────────────────────────────────────────────────────────────────────────

const merged = (...ids: string[]): GitHub => fakeGitHub({
  findMergedByTrailer: (id) => ids.includes(id)
    ? { number: 9, url: `https://github.com/o/r/pull/${id}`, state: "MERGED", mergedAt: "2026-11-30T10:00:00.000Z" } : null,
  headRefName: (url) => `run-${url.split("/").pop()}-1`, prBody: (url) => `Remudero-Task: ${url.split("/").pop()}`,
});

function board(t: TestContext, plan: Plan | undefined, over: Partial<StatusBoardDeps> = {}, ledger: Array<Record<string, unknown>> = []) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t13159-board-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const model = buildStatusBoard(root, join(root, "state", "ledger.ndjson"), {
    queryService: () => ({ running: false, pid: null }), repoDir: join(root, "no-checkout"), now: () => NOW, readLedger: () => ledger,
    resolveOriginMainSha: () => undefined, isPidAlive: () => true, github: merged(), readPushedRunBranches: () => "",
    readSharedPauseState: () => "absent", readDispatchClaims: () => ({ status: "clear" }), grepAnchorTrue: () => true,
    readProposalRegistry: () => [], readDraftCache: () => ({}), ...(plan ? { plan } : {}), ...over,
  } as StatusBoardDeps);
  const text = renderStatusBoardText(model, { colourEnabled: false });
  const from = text.split("\n").findIndex((line) => line.includes("OPERATOR BUILDS"));
  assert.notEqual(from, -1, "the board has an OPERATOR BUILDS section");
  const section = text.split("\n").slice(from + 1);
  return { model, section: section.slice(0, section.indexOf("")) };
}

const reserved = (at: number) => `reservation hand-off: run-unfiled-${at} -> run-unfiled-${at}`;

test("W1-T13159 criterion 3: every held task is listed by priority and then filing age, with its paths", (t) => {
  const { model, section } = board(t, planOf(
    record("W1-T1", { note: "no filing time on this record" }),
    record("W1-T2", { priority: 2, note: reserved(NOW - 2 * DAY) }),
    record("W1-T3", { priority: 2, note: reserved(NOW - 9 * DAY - HOUR), files: [CI, "src/a.ts", ".github/workflows/release.yml"] }),
    record("W1-T4", { priority: 2 }),
    record("W1-T10", { priority: 2 }),
    record("W1-T5", { priority: 0.3, origin: "operator-session#a-finding-2026-11-24" }),
    record("W1-T6", { priority: 0.1, files: ["src/not-held.ts"] }),
    record("W1-T7", { priority: 0.1 }),
    record("W1-T8", { priority: 0.1, status: "blocked", retirement: "withdrawn" }),
    record("W1-T9", { priority: 0.1, dispatch_hold: true }),
  ), { github: merged("W1-T7") });
  assert.deepEqual(section, [
    "W1-T5 — priority 0.3, filed about 7d12h ago: .github/workflows/ci.yml",
    "W1-T3 — priority 2, filed 9d1h ago: .github/workflows/ci.yml, .github/workflows/release.yml",
    "W1-T2 — priority 2, filed 2d0h ago: .github/workflows/ci.yml",
    "W1-T4 — priority 2, filing age unknown: .github/workflows/ci.yml",
    "W1-T10 — priority 2, filing age unknown: .github/workflows/ci.yml",
    "W1-T1 — priority unset, filing age unknown: .github/workflows/ci.yml",
    "next action: build W1-T5 by hand, or move its workflow edit to its own task so the fleet can build the rest",
  ]);
  assert.deepEqual(model.operatorBuilds?.rows[1], { taskId: "W1-T3", priority: 2, workflowPaths: [CI, ".github/workflows/release.yml"],
    filedAt: new Date(NOW - 9 * DAY - HOUR).toISOString(), ageMs: 9 * DAY + HOUR, ageSource: "reservation" });
});

test("W1-T13159 criterion 3: the list is in full, past the count at which the idle tally stops naming ids", (t) => {
  const ids = Array.from({ length: drain.IDLE_REASON_ID_CAP * 3 }, (_, i) => `W1-T${i + 1}`);
  const { section } = board(t, planOf(...ids.map((id) => record(id, { priority: 1 }))));
  assert.deepEqual(section.slice(0, -1).map((line) => line.split(" ")[0]), ids);
});

test("W1-T13159 criterion 3: a filing time after now, or one that is no date, reads as unknown", (t) => {
  const { section } = board(t, planOf(
    record("W1-T1", { priority: 1, note: reserved(NOW + DAY) }), record("W1-T2", { priority: 2, origin: "operator-session#a-finding-2026-13-45" }),
  ));
  assert.deepEqual(section.slice(0, 2).map((line) => /filing age unknown/.test(line)), [true, true], section.join("\n"));
});

test("W1-T13159 criterion 3: a verify: human task is listed once a person released it, because the release does not lift the hold", (t) => {
  const task = record("W1-T1", { verify: "human" });
  const release = { run_id: "APPROVE-W1-T1", task_id: "W1-T1", step: RELEASE_LEDGER_STEP, released: "verify-human", release_pin: operatorReleasePin(task),
    ts: "2026-11-30T10:00:00.000Z" };
  assert.deepEqual(board(t, planOf(task)).model.operatorBuilds?.rows, [], "unreleased, it waits for that ruling first");
  assert.deepEqual(board(t, planOf(task), {}, [release]).model.operatorBuilds?.rows.map((r) => r.taskId), ["W1-T1"]);
});

test("W1-T13159 criterion 3: an empty list, an unread merge state and an unreadable plan each say which they are", (t) => {
  assert.deepEqual(board(t, planOf(record("W1-T1", { files: ["src/a.ts"] }))).section, ["no task is held for an operator build"]);
  assert.deepEqual(board(t, undefined).section, ["unknown — plan/tasks.yaml is unreadable — dispatch eligibility cannot be resolved"]);
  assert.match(board(t, planOf(record("W1-T1")), { github: undefined }).section[0]!, /^unknown — no GitHub gateway/);

  const unread = board(t, planOf(record("W1-T1")), { github: fakeGitHub({ readTruncated: () => true }) });
  assert.deepEqual(unread.section, ["not judged, because the merge credit could not be read: W1-T1"]);
});

/** A board catalog that holds `publicTasks` and `ops`, as serve's reload composes one. */
const catalogOf = (publicTasks: Task[], ops: Task[]) =>
  Object.assign({ outcome: "ok" as const, observedAt: new Date(NOW).toISOString(), taskCount: ops.length },
    { plan: planOf(...publicTasks, ...ops), publicPlan: planOf(...publicTasks), opsIds: new Set(ops.map((task) => task.id)) }) as BoardCatalogContext;

test("W1-T13159 criterion 3: every held ops-catalog task is listed by id and title, in full, and no other field of it is shown", (t) => {
  const publicTask = record("W1-T1", { priority: 1 });
  const count = drain.IDLE_REASON_ID_CAP * 3;
  // The newest id has the best priority, so an order that followed the private priority would come out reversed.
  const held = Array.from({ length: count }, (_, i) => record(`W1-T${i + 2}`, {
    title: `Ops task ${i + 2}`, priority: (count - i) / 7, files: [".github/workflows/private-marker.yml"], note: "private-marker", origin: "private-marker",
  }));
  const { model, section } = board(t, planOf(publicTask), { opsBoardCatalog: catalogOf([publicTask], [...held, record("W1-T900", { files: ["src/x.ts"] })].reverse()) });
  assert.deepEqual(model.operatorBuilds?.rows.map((r) => r.taskId), ["W1-T1"]);
  assert.deepEqual(model.operatorBuilds?.opsRows, held.map((task) => ({ taskId: task.id, title: task.title })), "the id and the title, and no other key");
  assert.match(section[1]!, new RegExp(`^ops catalog: ${count} held, oldest id first\\. Their paths and priority are private \\(W1-T12211\\)`));
  assert.deepEqual(section.slice(2, 2 + count), held.map((task) => `${task.id} — ${task.title}`));
  assert.ok(!JSON.stringify(model.operatorBuilds).includes("private-marker") && !section.join("\n").includes("private-marker"));
});

test("W1-T13159 criterion 3: an ops task that a person released, or whose merge credit is unread, is not left off the list", (t) => {
  const task = record("W1-T8", { verify: "human" });
  const release = { run_id: "APPROVE-W1-T8", task_id: "W1-T8", step: RELEASE_LEDGER_STEP, released: "verify-human", release_pin: operatorReleasePin(task),
    ts: "2026-11-30T10:00:00.000Z" };
  const over = { opsBoardCatalog: catalogOf([], [task]) };
  assert.deepEqual(board(t, planOf(), over).model.operatorBuilds?.opsRows, [], "unreleased, it waits for that ruling first");
  assert.deepEqual(board(t, planOf(), over, [release]).model.operatorBuilds?.opsRows?.map((r) => r.taskId), ["W1-T8"]);

  const unread = board(t, planOf(), { opsBoardCatalog: catalogOf([], [record("W1-T9")]), github: fakeGitHub({ readTruncated: () => true }) });
  assert.deepEqual(unread.section, ["not judged, because the merge credit could not be read: W1-T9"]);
});

test("W1-T13159 criterion 3: an unreadable ops catalog says so, never that no task is held", (t) => {
  const unreadable = Object.assign({ outcome: "unreadable" as const, observedAt: new Date(NOW).toISOString(), reason: "fixture" },
    { publicPlan: planOf(), opsIds: new Set<string>() }) as BoardCatalogContext;
  assert.deepEqual(board(t, planOf(), { opsBoardCatalog: unreadable }).section, ["ops catalog: unreadable (fixture), so its held tasks are not listed"]);
});

// ── 4. THE HOLD ITSELF ────────────────────────────────────────────────────────────────────────────

test("W1-T13159 criterion 4: a task with a workflow path is never dispatched, whatever else its record says", async () => {
  const plain = record("W1-T9", { files: ["src/x.ts", "docs/.github/workflows/not-one.md"] });
  const over: Record<string, unknown>[] = [{}, { priority: 0 }, { verify: "human" }, { expedite: "now" }, { files: ["./.github/workflows/a.yml"] }];
  const held = over.map((fields, i) => record(`W1-T${i + 1}`, { ...fields, operator_build: true }));
  const plan = planOf(...held, plain);
  const opts: drain.NextRunnableOpts = { releasedIds: new Set(held.map((task) => task.id)) };
  assert.deepEqual(drain.runnableCandidates(plan, () => false, 9, opts).map((task) => task.id), ["W1-T9"]);
  assert.equal(drain.nextRunnable(planOf(...held), () => false, opts), undefined);
  assert.deepEqual((await drive(plan, 4)).started, ["W1-T9"], "operator_build: true is an acknowledgement, never a way past the hold");
});
