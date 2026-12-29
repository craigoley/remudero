import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gzipSync } from "node:zlib";
import { clusterRefusalReasons, measureHoldAges, refusalClusterPorts, type RefusalCluster, type RefusalClusterPorts,
  type RefusalShard } from "#src/lib/refusal-clusters.js";
import { buildMeasurementCadenceRow, runMeasurementCadenceReportAsync } from "#src/lib/measurement-cadence.js";
import type { Escalation, OpenIssue } from "#src/lib/escalate.js";

type Row = Record<string, unknown>;
const now = new Date("2026-12-20T12:00:00Z");
const iso = (offset: number) => new Date(now.getTime() + offset).toISOString();
const windowMs = 60_000;
const group = (ids = ["W1-T1", "W1-T2", "W1-T3"], label: "harness" | "task" = "harness", key = "missing-worker-tool"): RefusalCluster =>
  ({ key, label, cause: "the worker tool is unavailable", taskIds: ids });
const refusals = (ids = group().taskIds): Row[] => ids.map((task_id, i) => ({
  step: "verdict", task_id, verdict: "no_pr", report_excerpt: `${task_id} could not start the required worker tool`, ts: iso(-1000 + i),
}));
function fixture(rows = refusals(), groups = [group()], shards: RefusalShard[] = []) {
  const opened: Escalation[] = [];
  const issues: OpenIssue[] = [];
  const prompts: string[] = [];
  const ports: RefusalClusterPorts = {
    rows: async () => rows, shards: async () => shards,
    judge: async prompt => { prompts.push(prompt); return JSON.stringify(groups); },
    openIssues: async () => issues,
    escalate: async e => { opened.push(e); return `https://example.test/issues/${opened.length}`; },
  };
  const run = () => clusterRefusalReasons({ cwd: "/unused", stateDir: "/unused", now, windowMs, ports });
  return { ports, run, rows, shards, opened, issues, prompts };
}
function scratch(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-refusal-clusters-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("W1-T14813 criterion 1: cadence judges the latest reports of distinct tasks and opens one quoted harness gap", async t => {
  const f = fixture();
  f.rows.push({ ...f.rows[0], ts: iso(-5000), report_excerpt: "obsolete report" });
  f.rows[2] = { ...f.rows[2], verdict: "failed", stage: "pr_open.refused", report_excerpt: undefined,
    reason: "PR open refused because the worker tool is unavailable" };
  f.rows.push({ ...f.rows[0], task_id: "old", ts: iso(-86_400_001) });
  f.rows.push({ ...f.rows[0], task_id: "future", ts: iso(1) });
  const before = structuredClone(f.rows);
  const root = scratch(t);
  mkdirSync(join(root, "state"));
  const report = await runMeasurementCadenceReportAsync({ cwd: root, stateDir: join(root, "state"),
    now, escalate: true, gitLog: () => ({ dump: "", ref: "fixture" }), refusalClusters: f.ports });
  assert.equal(f.prompts.length, 1);
  assert.match(f.prompts[0]!, /PR open refused because/);
  assert.doesNotMatch(f.prompts[0]!, /obsolete report|"taskId":"old"|"taskId":"future"/);
  assert.equal(f.opened.length, 1);
  assert.match(f.opened[0]!.detail, /W1-T1.*\n>.*could not start/s);
  assert.match(f.opened[0]!.detail, /PR open refused because/);
  assert.equal(report.refusalClusters!.taskCount, 3);
  assert.deepEqual(report.refusalClusters!.clusters, [group()]);
  const row = buildMeasurementCadenceRow(report);
  assert.deepEqual(row.refusal_clusters, report.refusalClusters);
  assert.equal(report.refusalClusters!.clusterCount, 1);
  assert.equal(report.refusalClusters!.escalatedKeys.length, 1);
  assert.deepEqual(f.rows, before);
});

test("W1-T14813 criterion 2: task causes, under-bound groups, one-task repeats and an open cause stay quiet", async () => {
  for (const f of [fixture(refusals(), [group(undefined, "task")]),
    fixture(refusals(["a", "b"]), [group(["a", "b"])]),
    fixture(Array.from({ length: 10 }, () => refusals(["a"])[0]!), [group(["a"])])]) {
    const result = await f.run();
    assert.equal(result.status, "measured");
    assert.equal(result.escalatedKeys.length, 0);
    assert.equal(f.opened.length, 0);
  }
  const original = fixture();
  await original.run();
  assert.equal(original.opened.length, 1);
  const again = fixture(refusals(["new-a", "new-b", "new-c"]), [group(["new-a", "new-b", "new-c"])]);
  again.issues.push({ number: 1, url: "https://example.test/1", body: original.opened[0]!.detail });
  assert.equal((await again.run()).escalatedKeys.length, 0);
  assert.equal(again.opened.length, 0);
  assert.match(again.prompts[0]!, /missing-worker-tool/);
  const sizes = [3, 7, 7];
  const groups = sizes.map((n, i) => group(Array.from({ length: n }, (_, j) => `${i}-${j}`), "harness", `cause-${i}`));
  const noisy = fixture(refusals(groups.flatMap(g => g.taskIds)), groups);
  assert.equal((await noisy.run()).bound, 11);
  assert.equal(noisy.opened.length, 0);
});

test("W1-T14813 criterion 3: an unavailable judge records its reason and changes no hold, record or verdict", async t => {
  const held = holdHistory();
  const f = fixture([...refusals(), ...held.rows], [group()], held.shards);
  const before = structuredClone(f.rows);
  f.ports.judge = async () => { throw new Error("judge mount unavailable"); };
  const root = scratch(t);
  mkdirSync(join(root, "state"));
  const report = await runMeasurementCadenceReportAsync({ cwd: root, stateDir: join(root, "state"),
    now, escalate: true, gitLog: () => ({ dump: "", ref: "fixture" }), refusalClusters: f.ports });
  assert.equal(report.refusalClusters!.status, "refused");
  assert.match(report.refusalClusters!.reason!, /judge mount unavailable/);
  assert.equal((buildMeasurementCadenceRow(report).refusal_clusters as { status: string }).status, "refused");
  assert.deepEqual(f.rows, before);
  assert.equal(f.opened.length, 0);
  let called = 0;
  await runMeasurementCadenceReportAsync({ cwd: root, stateDir: join(root, "state"), now, escalate: false,
    gitLog: () => ({ dump: "", ref: "fixture" }), refusalClusters: { rows: async () => { called++; return []; } } });
  assert.equal(called, 0);
});

function pointer(taskId: string, start: number, end?: number, repository = "public"): RefusalShard {
  return { repository, taskId, text: `- id: ${taskId}\n  # refusal-amendment (${taskId}, run run-${taskId}, ${iso(start)})\n` +
    (end === undefined ? "  #   this task is held from dispatch until its record changes; an Architect must make the change above\n"
      : `  #   this task's record changed on ${iso(end)} under redesign signature 0123456789abcdef; the refusal above no longer holds it\n`) +
    "  status: queued\n" };
}
function holdHistory() {
  const rows: Row[] = [];
  for (const [i, duration] of [10, 20, 30].entries()) {
    rows.push({ step: "dispatch.circuit_broken", task: `breaker-${i}`, ts: iso(-1000), run_id: `trip-${i}` },
      { step: i === 2 ? "dispatch.breaker_judged" : "dispatch.breaker_released", task_id: `breaker-${i}`,
        decision: "continue", repo: "remudero", ts: iso(-1000 + duration) });
  }
  rows.push({ step: "dispatch.blocked_independent", task_id: "block-resolved", run_id: "old-run", ts: iso(-1000) },
    { step: "dispatch.independent_block_released", task_id: "block-resolved", blocking_run_id: "old-run", ts: iso(-950) },
    { step: "dispatch.blocked_independent", task_id: "block-open", run_id: "open-run", ts: iso(-1000) },
    { step: "dispatch.independent_block_released", task_id: "block-open", blocking_run_id: "unrelated-run", ts: iso(-900) },
    { step: "dispatch.circuit_broken", task: "breaker-open", run_id: "open-trip", ts: iso(-1000) },
    { step: "dispatch.circuit_broken", task: "breaker-open", run_id: "another-poll", ts: iso(-100) });
  const shards = [pointer("pointer-resolved", -1000, -960), pointer("pointer-public", -1000),
    pointer("pointer-ops", -900, undefined, "private-ops")];
  return { rows, shards };
}

test("W1-T14813 criterion 5: hold ages use each kind's measured p95 plus IQR and sparse kinds pool all resolutions", async () => {
  const { rows, shards } = holdHistory();
  const f = fixture(rows, [], shards);
  const result = await f.run();
  assert.equal(result.status, "measured");
  assert.equal(f.opened.length, 3);
  assert.deepEqual(result.holdAges.map(h => [h.kind, h.boundMs, h.basis, h.resolvedCount]), [
    ["refusal-amendment", 70, "pooled", 1], ["independent-block", 70, "pooled", 1], ["circuit-breaker", 50, "kind", 3],
  ]);
  assert.deepEqual(result.holdAges[0]!.overdue.map(h => [h.taskId, h.ageMs]), [["pointer-public", 1000], ["pointer-ops", 900]]);
  assert.deepEqual(result.holdAges[2]!.overdue.map(h => [h.taskId, h.ageMs]), [["breaker-open", 1000]]);
  for (const e of f.opened) assert.match(e.detail, /age \d+ms, started/);
  const extra = [...shards, pointer("pointer-resolved-2", -1000, -920), pointer("pointer-resolved-3", -1000, -880)];
  assert.equal(measureHoldAges(rows, extra, now.getTime())[0]!.boundMs, 200);
  const scoped = measureHoldAges([...rows,
    { step: "dispatch.circuit_broken", task: "scoped-task", repo: "one", ts: iso(-1000) },
    { step: "dispatch.breaker_released", task_id: "scoped-task", repo: "two", ts: iso(-900) }], shards, now.getTime());
  assert.ok(scoped[2]!.overdue.some(h => h.taskId === "scoped-task"));
});

test("W1-T14813 criterion 6: hold analysis preserves inputs and does not ask again for the same hold ids", async () => {
  const { rows, shards } = holdHistory();
  const before = structuredClone({ rows, shards });
  const f = fixture(rows, [], shards);
  const first = await f.run();
  assert.equal(first.holdEscalatedIds.length, 4);
  assert.deepEqual({ rows, shards }, before);
  f.issues.push(...f.opened.map((e, i) => ({ number: i, url: `https://example.test/${i}`, body: e.detail })));
  f.opened.length = 0;
  await f.run();
  assert.equal(f.opened.length, 0);
  f.issues.length = 0;
  f.rows.push({ step: "measurement_cadence.ran", ts: iso(-1), refusal_clusters: first });
  const repeated = await f.run();
  assert.equal(f.opened.length, 0);
  assert.deepEqual(repeated.holdEscalatedIds, first.holdEscalatedIds);
  const scaled = measureHoldAges(rows.map(r => ({ ...r, ts: new Date(now.getTime() + 10 * (Date.parse(String(r.ts)) - now.getTime())).toISOString() })), [], now.getTime());
  assert.equal(scaled.find(h => h.kind === "circuit-breaker")!.boundMs, 500);
  const cold = fixture([{ step: "dispatch.circuit_broken", task: "cold", ts: iso(-99999999) }], []);
  const unlearned = await cold.run();
  assert.equal(unlearned.holdAges[2]!.boundMs, null);
  assert.equal(cold.opened.length, 0);
});

test("the shipped ledger and shard readers supply verdict reports and original pointer stamps", async t => {
  const root = scratch(t), stateDir = join(root, "state");
  mkdirSync(stateDir);
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "plan", "tasks.yaml"), "[]\n");
  const shard = pointer("W1-T1", -1000);
  const path = join(root, "plan", "tasks.d", "one.yaml");
  writeFileSync(path, shard.text);
  const ledger = join(stateDir, "ledger.ndjson");
  const history = [...refusals(),
    { step: "measurement_cadence.ran", ts: iso(-200), refusal_clusters: { holdEscalatedIds: ["held-before"] }, unrelated: "large-report" },
    { step: "measurement_cadence.ran", ts: iso(-100), refusal_clusters: { holdEscalatedIds: ["held-now"] }, unrelated: "large-report" }];
  const text = history.map(r => JSON.stringify(r)).join("\n") + "\n";
  writeFileSync(ledger, text);
  const ports = refusalClusterPorts(root, stateDir, now.getTime() - windowMs);
  const read = await ports.rows();
  assert.deepEqual(read.filter(r => r.step === "verdict").map(r => r.report_excerpt), refusals().map(r => r.report_excerpt));
  assert.deepEqual(read.filter(r => r.step === "measurement_cadence.ran"), [{ step: "measurement_cadence.ran", ts: iso(-100),
    refusal_clusters: { holdEscalatedIds: ["held-before", "held-now"] } }]);
  assert.deepEqual(await ports.shards(), [shard]);
  assert.equal(readFileSync(path, "utf8"), shard.text);
  assert.equal(readFileSync(ledger, "utf8"), text);
});

test("invalid judge answers and failed issue reads carry a refusal reason without publishing", async () => {
  for (const answer of ["not json", "{}", JSON.stringify([group(["W1-T1", "W1-T1"])]), JSON.stringify([group(["invented"])]),
    JSON.stringify([group(["W1-T1"])]), JSON.stringify([{ ...group(), label: "unknown" }])]) {
    const f = fixture();
    f.ports.judge = async () => answer;
    const result = await f.run();
    assert.equal(result.status, "refused");
    assert.ok(result.reason);
    assert.equal(f.opened.length, 0);
  }
  const f = fixture();
  f.ports.openIssues = async () => { throw new Error("issue read unavailable"); };
  assert.match((await f.run()).reason!, /issue read unavailable/);
  assert.equal(f.opened.length, 0);
});


test("pointer samples count holds rather than criterion comments and remain scoped to their own task", () => {
  const completed = pointer("resolved", -1000, -950);
  const header = completed.text.split("\n")[1]!;
  completed.text = completed.text.replace(header, `${header}\n${header}\n${header}`);
  const publicHold = pointer("public-held", -1000);
  const otherHold = pointer("another-held", -900);
  const sharedText = publicHold.text + otherHold.text;
  const measured = measureHoldAges([], [completed, { ...publicHold, text: sharedText },
    { ...otherHold, text: sharedText }], now.getTime())[0]!;
  assert.equal(measured.resolvedCount, 1);
  assert.equal(measured.basis, "pooled");
  assert.equal(measured.boundMs, 50);
  assert.deepEqual(measured.overdue.map(h => [h.taskId, h.ageMs]), [["public-held", 1000], ["another-held", 900]]);
  const completedTask = { ...publicHold, text: publicHold.text.replace("status: queued", "status: done") };
  assert.deepEqual(measureHoldAges([], [completed, completedTask], now.getTime())[0]!.overdue, []);
  const resumed = measureHoldAges([{ step: "run.start", task_id: "public-held", ts: iso(-950) }],
    [completed, completedTask], now.getTime())[0]!;
  assert.equal(resumed.resolvedCount, 2);
  assert.equal(resumed.boundMs, 50);
  assert.deepEqual(resumed.overdue, []);
});

test("the pass watermark excludes already measured reports while retaining new refusals", async () => {
  const f = fixture();
  const first = await f.run();
  assert.equal(first.taskCount, 3);
  f.rows.push({ step: "measurement_cadence.ran", ts: iso(-100), refusal_clusters: first });
  f.opened.length = 0;
  f.prompts.length = 0;
  const empty = await f.run();
  assert.equal(empty.status, "measured");
  assert.equal(empty.taskCount, 0);
  assert.equal(f.prompts.length, 0);
  f.rows.push(...refusals().map(r => ({ ...r, ts: iso(-50) })));
  const next = await f.run();
  assert.equal(next.taskCount, 3);
  assert.equal(f.prompts.length, 1);
});

test("a pass whose judge failed leaves its reports for the next pass", async t => {
  const f = fixture();
  const answer = f.ports.judge;
  f.ports.judge = async () => { throw new Error("judge mount unavailable"); };
  const failed = await f.run();
  assert.equal(failed.status, "refused");
  f.rows.push({ step: "measurement_cadence.ran", ts: iso(-100), refusal_clusters: failed });
  f.ports.judge = answer;
  const next = await f.run();
  assert.equal(next.taskCount, 3, "the reports the failed pass never grouped are judged");
  assert.deepEqual(f.opened.map(e => e.summary), ["shared refusal harness gap: the worker tool is unavailable"]);
  // Once a pass has judged them, a later failure does not bring them back.
  f.rows.push({ step: "measurement_cadence.ran", ts: iso(-90), refusal_clusters: next },
    { step: "measurement_cadence.ran", ts: iso(-80), refusal_clusters: failed });
  assert.equal((await f.run()).taskCount, 0);

  // The shipped reader folds every pass into one row: stamped with the newest measured pass, holding every pass's hold ids.
  const stateDir = join(scratch(t), "state");
  mkdirSync(stateDir);
  const passes = async (...rows: Row[]) => {
    writeFileSync(join(stateDir, "ledger.ndjson"), rows.map(r => JSON.stringify(r)).join("\n") + "\n");
    return (await refusalClusterPorts(stateDir, stateDir, now.getTime() - windowMs).rows()).filter(r => r.step === "measurement_cadence.ran");
  };
  const pass = (offset: number, status: string, id: string): Row =>
    ({ step: "measurement_cadence.ran", ts: iso(offset), refusal_clusters: { status, holdEscalatedIds: [id] } });
  assert.deepEqual(await passes(pass(-200, "measured", "held-before"), pass(-100, "refused", "held-now")),
    [{ step: "measurement_cadence.ran", ts: iso(-200), refusal_clusters: { holdEscalatedIds: ["held-before", "held-now"] } }]);
  assert.deepEqual(await passes(pass(-200, "refused", "held-before"), pass(-100, "refused", "held-now")),
    [{ step: "measurement_cadence.ran", ts: iso(-100), refusal_clusters: { status: "refused", holdEscalatedIds: ["held-before", "held-now"] } }]);
});

test("hold ids a failed pass escalated are not asked for again", async () => {
  const held = holdHistory();
  const f = fixture(held.rows, [], held.shards);
  const escalate = f.ports.escalate;
  let asked = 0;
  f.ports.escalate = async e => { if (++asked === 2) throw new Error("issue write failed"); return escalate(e); };
  const failed = await f.run();
  assert.equal(failed.status, "refused");
  assert.ok(failed.holdEscalatedIds.length > 0, "the first escalation was filed before the pass failed");
  f.rows.push({ step: "measurement_cadence.ran", ts: iso(-100), refusal_clusters: failed });
  f.ports.escalate = escalate;
  f.opened.length = 0;
  await f.run();
  assert.ok(f.opened.length > 0, "the holds the failed pass did not reach are asked for");
  for (const id of failed.holdEscalatedIds) assert.equal(f.opened.some(e => e.detail.includes(`<!-- hold-age:${id} -->`)), false);
});

const holdRows: Row[] = [
  { step: "dispatch.circuit_broken", task_id: "W1-T7", run_id: "r-1", ts: iso(-9000) },
  { step: "run.start", task_id: "W1-T7", run_id: "r-2", ts: iso(-8000) },
  { step: "verdict", task_id: "W1-T7", verdict: "no_pr", ts: iso(-86_400_001) },
  { step: "daemon.tick", task_id: "DAEMON", ts: iso(-7000) },
];
/** One gzip archive and a live file, in the shape the rotator leaves them. */
function archived(stateDir: string): string {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, "ledger.2026-12-20T11-59-55-000Z.ndjson.gz");
  writeFileSync(path, gzipSync(`${holdRows.map((row) => JSON.stringify(row)).join("\n")}\n`));
  writeFileSync(join(stateDir, "ledger.ndjson"), `${refusals().map((row) => JSON.stringify(row)).join("\n")}\n`);
  return path;
}

test("W1-T19267: a second refusal pass takes an unchanged archive's rows from the kept lines, with the same rows", async t => {
  const root = scratch(t);
  const path = archived(join(root, "state"));
  utimesSync(path, now, now);
  const read = () => refusalClusterPorts(root, join(root, "state"), now.getTime() - windowMs).rows();
  const first = await read();
  assert.deepEqual(first, [holdRows[0], holdRows[1], ...refusals()], "the rows the pass acts on, and no other");
  // Same size and time, no longer readable as an archive: only the kept lines can answer for it now.
  writeFileSync(path, Buffer.alloc(statSync(path).size));
  utimesSync(path, now, now);
  assert.deepEqual(await read(), first);
});

test("W1-T19267: an archive that changed and cannot be read still refuses the pass", async t => {
  const root = scratch(t);
  const path = archived(join(root, "state"));
  const ports = refusalClusterPorts(root, join(root, "state"), now.getTime() - windowMs);
  await ports.rows();
  writeFileSync(path, "not an archive");
  await assert.rejects(ports.rows(), /unreadable hold history/);
});

test("W1-T19267: a refusal pass names each input as it starts to wait for it", async () => {
  const parts: string[] = [];
  const f = fixture();
  await clusterRefusalReasons({ cwd: "/unused", stateDir: "/unused", now, windowMs, ports: f.ports, onPart: (part) => void parts.push(part) });
  assert.deepEqual(parts, ["rows", "plan_records", "open_issues", "judge", "escalations"]);

  const quiet: string[] = [];
  await clusterRefusalReasons({ cwd: "/unused", stateDir: "/unused", now, windowMs, ports: fixture([]).ports, onPart: (part) => void quiet.push(part) });
  assert.deepEqual(quiet, ["rows", "plan_records"], "with nothing to group, no issue is read and no model asked");
});
