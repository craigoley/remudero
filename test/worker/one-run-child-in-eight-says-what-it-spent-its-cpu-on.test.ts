/**
 * One run child in eight profiles its main thread from start to end and writes a row, which a log request ranks.
 *
 * OBSERVED 2026-12-26 on core: run children and the programs they started used 1.1 of the container's 5.0 cores, more than
 * the daemon's own process, and no row said on what. The first tests drive the real entry and the real profiler.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { logRequestGuide, parseLogRequest } from "#src/lib/log-request.js";
import type { CpuProfile } from "#src/lib/loop-stall-profiler.js";
import { RUN_CHILD_SCHEMA, runDir, writeSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { profilesRunChild, RUN_CHILD_CPU_FRAMES, RUN_CHILD_CPU_ONE_IN, RUN_CHILD_CPU_STEP, withRunChildCpu, type RunChildCpuPorts } from "#src/lib/run-child-cpu.js";
import type { DetachedWorkSpec } from "#src/lib/run-child.js";
import { readLedgerLines } from "#src/lib/status.js";
import { answerLogRequests } from "#src/log-request-child.js";
import { runChildMain } from "#src/run-child-main.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = Record<string, unknown>;
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }) };
const runIds = Array.from({ length: 4_000 }, (_, i) => `W1-T${i}-1798300000000`);
const profiled = runIds.find(profilesRunChild)!;
const unprofiled = runIds.find((id) => !profilesRunChild(id))!;

/** Keeps the thread busy under a name of its own. */
function burnCpu(ms: number): void {
  for (const end = performance.now() + ms; performance.now() < end;) Math.sqrt(end);
}

/** Runs the real child entry over one piece of detached work and returns its exit code and the CPU rows it wrote. */
async function runChild(t: TestContext, runId: string, work: () => Promise<void>, kind: DetachedWorkSpec["kind"] = "review", brokenLedger = false) {
  const root = ownedFixtureDir(t, "run-child-cpu").dir;
  const state = join(root, "state");
  mkdirSync(state, { recursive: true });
  mkdirSync(join(root, ".config", "remudero"), { recursive: true });
  writeFileSync(join(root, ".config", "remudero", "config.json"), JSON.stringify({ claudeBin: "/bin/true", root }), { mode: 0o600 });
  const home = process.env.HOME;
  process.env.HOME = root;
  t.after(() => { if (home === undefined) delete process.env.HOME; else process.env.HOME = home; });
  const dir = runDir(state, runId);
  mkdirSync(dir, { recursive: true });
  writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "W1-T7", runId, instance: "i", engine: { sourceHash: "a".repeat(64), sha: "b".repeat(40) },
    planSnapshotPath: join(root, "none.json"), reservationId: "reservation-1", options: {}, work: { kind, prNumber: 7 } } as Parameters<typeof writeSpec>[1]);
  const ledger = join(state, "ledger.ndjson");
  if (brokenLedger) mkdirSync(ledger);
  const code = await withLiveWritesAllowed(() => runChildMain(["--run-dir", dir], {
    signals: { on() {}, off() {} }, probe, env: {}, stderr: () => {}, loadRunPath: async () => ({}),
    runDetachedWork: async () => { await work(); return { taskId: "W1-T7", runId, merged: false, verdict: "no_pr", costUsd: 0 }; },
  }));
  return { code, rows: (brokenLedger ? [] : readLedgerLines(ledger) as Row[]).filter((row) => row.step === RUN_CHILD_CPU_STEP) };
}

const names = (row: Row, list: string): string[] => (row[list] as { function: string }[]).map((frame) => frame.function);

test("a profiled run child names the functions that used its CPU, its kind and its times", { timeout: 60_000 }, async (t) => {
  const { code, rows } = await runChild(t, profiled, async () => burnCpu(600));
  assert.equal(code, 0);
  assert.equal(rows.length, 1);
  const row = rows[0]!;
  assert.deepEqual([row.run_id, row.task_id, row.kind, row.profile_failed], [profiled, "W1-T7", "review", undefined]);
  assert.ok(names(row, "top_inclusive").includes("burnCpu"), JSON.stringify(row.top_inclusive));
  assert.ok((row.busy_ms as number) >= 400, `busy ${String(row.busy_ms)} ms`);
  assert.ok((row.cpu_ms as number) >= 400 && (row.wall_ms as number) >= 600);
  assert.equal(typeof row.children_cpu_ms, "number");
  assert.ok((row.top_callers as unknown[]).length <= RUN_CHILD_CPU_FRAMES);
});

test("a run child that is not picked writes no CPU row, and about one in eight is picked", { timeout: 60_000 }, async (t) => {
  const { code, rows } = await runChild(t, unprofiled, async () => {});
  assert.equal(code, 0);
  assert.deepEqual(rows, []);
  const share = runIds.filter(profilesRunChild).length / runIds.length;
  assert.ok(Math.abs(share - 1 / RUN_CHILD_CPU_ONE_IN) < 0.03, `picked ${share}`);
});

test("a ledger that refuses the CPU row leaves the run's own result alone", { timeout: 60_000 }, async (t) => {
  assert.equal((await runChild(t, profiled, async () => {}, "fix-dispatch", true)).code, 0);
});

/** An inspector session that hands out `profiles` in order, or fails at `failAt`. */
function fakeSession(profiles: CpuProfile[], failAt?: string) {
  const sent: string[] = [];
  const session = { connect: () => {}, disconnect: () => {}, post: async (method: string) => {
    sent.push(method);
    if (method === failAt) throw new Error(`${method} refused`);
    return method === "Profiler.stop" ? { profile: profiles.shift() } : {};
  } };
  return { sent, session: (() => session) as unknown as NonNullable<RunChildCpuPorts["session"]> };
}
/** `ms` of one bundled function. */
const profileOf = (ms: number): CpuProfile => ({ startTime: 0, endTime: ms * 1_000, samples: [2, 2], timeDeltas: [0, ms * 1_000],
  nodes: [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2] },
    { id: 2, callFrame: { functionName: "loadPlan", url: "file:///srv/rmd/dist/child-entries/run-child.mjs", lineNumber: 2 } }] });

test("a long run child adds its profiles up and names the module a bundled function came from", async () => {
  const { sent, session } = fakeSession([profileOf(40), profileOf(60)]);
  let row: Row = {};
  const readText = (path: string | URL): string => String(path).endsWith("run-child.mjs") ? "// src/lib/plan.ts\n\nfunction loadPlan() {}\n" : "";
  // The first closed profile is the one rotation; the end of the work closes the second.
  const answer = await withRunChildCpu(async () => { while (sent.filter((m) => m === "Profiler.stop").length < 1) await sleep(5); return "done"; },
    (fields) => { row = fields; }, { session, readText, profileMs: 1_000 });
  assert.equal(answer, "done");
  assert.deepEqual(sent.slice(-3), ["Profiler.stop", "Profiler.start", "Profiler.stop"]);
  assert.deepEqual([row.profiled_ms, row.busy_ms, row.children_cpu_ms, row.profile_failed], [100, 100, undefined, undefined]);
  assert.deepEqual((row.top_callers as Row[]).map((f) => [f.function, f.module, f.self_ms]), [["loadPlan", "src/lib/plan.ts", 100]]);
});

test("a profiler that fails costs only the rankings, and the work's own error is the one thrown", async () => {
  for (const failAt of ["Profiler.start", "Profiler.stop"]) {
    let row: Row = {};
    await assert.rejects(withRunChildCpu(async () => { throw new Error("the run failed"); }, (fields) => { row = fields; },
      { session: fakeSession([], failAt).session }), /^Error: the run failed$/);
    assert.equal(row.profile_failed, `${failAt} refused`);
    assert.equal(row.top_callers, undefined);
    assert.equal(typeof row.cpu_ms, "number");
  }
  let row: Row = {};
  await withRunChildCpu(async () => {}, (fields) => { row = fields; }, { session: fakeSession([profileOf(10)]).session,
    readText: (path) => { if (String(path).includes("dist")) throw new Error("no bundle"); return ""; } });
  assert.equal(row.profile_failed, "no bundle");
  assert.equal((row.top_callers as Row[])[0]!.function, "loadPlan");
});

test("a log request ranks what run children spent their CPU on, by kind and by function", async (t) => {
  const at = "2026-12-20T03:00:00.000Z";
  const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "run_child_cpu", since: "2026-12-20T00:00:00.000Z" }));
  assert.ok(parsed.ok, parsed.ok ? "" : parsed.why);
  const row = (kind: string, cpu: number, children: number) => ({ step: RUN_CHILD_CPU_STEP, ts: at, kind, wall_ms: 60_000, cpu_ms: cpu, children_cpu_ms: children,
    profiled_ms: cpu, busy_ms: cpu, gc_ms: 0, native_ms: 0, unread_ms: 0, top_callers: [{ function: "loadPlan", module: "src/lib/plan.ts", self_ms: cpu }], top_inclusive: [], gc_callers: [] });
  const [answer] = await answerLogRequests(writeLedger([row("review", 10_000, 1_000), row("build", 20_000, 9_000), { ...row("build", 5_000, 0), kind: undefined }], { scope: t }).dir, [parsed.request]);
  assert.deepEqual(answer!.tables[0]!.rows, [["build", "1", "60.0", "20.0", "9.0"], ["review", "1", "60.0", "10.0", "1.0"], ["(none)", "1", "60.0", "5.0", "0.0"]]);
  assert.deepEqual(answer!.tables.find((table) => table.title.startsWith("Functions by CPU"))!.rows[0]!.slice(1, 5), ["loadPlan", "src/lib/plan.ts", "3", "35.0"]);
  assert.match(logRequestGuide(), /^\| run_child_cpu \|/m);
  const [none] = await answerLogRequests(writeLedger([{ step: "run_child.spawned", ts: at }], { scope: t }).dir, [parsed.request]);
  assert.match(none!.facts[0]!, /No run child has written a CPU row/);
  assert.deepEqual(none!.tables, []);
});

test("W1-T19321: a function that ran from source is named by its file in this repository, whatever folder the child started from", async (t) => {
  const own = (place: string): CpuProfile => ({ ...profileOf(40), nodes: [{ id: 1, callFrame: { functionName: "(root)", url: "", lineNumber: -1 }, children: [2] },
    { id: 2, callFrame: { functionName: "loadPlan", url: `${pathToFileURL(REPO_ROOT).href}/${place}`, lineNumber: 2 } }] });
  const modules: unknown[] = [];
  for (const place of ["src/lib/plan.ts?tsx=1", "node_modules/yaml/dist/index.js"]) {
    let row: Row = {};
    await withRunChildCpu(async () => {}, (fields) => { row = fields; }, { session: fakeSession([own(place)]).session, readText: () => "" });
    modules.push((row.top_callers as Row[])[0]!.module);
    // Core reads the row after an update, from another folder: only the place inside the repository can still be known.
    const moved = JSON.parse(JSON.stringify(row).replaceAll(pathToFileURL(REPO_ROOT).href, "file:///engines/older")) as Row;
    const parsed = parseLogRequest(JSON.stringify({ instance: "core", form: "run_child_cpu", since: "2026-12-20T00:00:00.000Z" }));
    assert.ok(parsed.ok);
    const [answer] = await answerLogRequests(writeLedger([{ ...moved, step: RUN_CHILD_CPU_STEP, ts: "2026-12-20T03:00:00.000Z", kind: "measurement" }], { scope: t }).dir, [parsed.request]);
    modules.push(answer!.tables.find((table) => table.title.startsWith("Functions by CPU"))!.rows[0]![2]);
  }
  assert.deepEqual(modules.filter((_, i) => i % 2 === 1), ["src/lib/plan.ts", "node_modules/yaml"]);
  assert.equal(modules[0], "src/lib/plan.ts");
});
