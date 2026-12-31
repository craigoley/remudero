// A run child parsed the whole plan again although the child before it had parsed the same bytes: the parses are now kept
// on disk, by content hash and engine. Each test makes a new cache for each "process", as a new process has.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { configPath } from "#src/lib/config.js";
import { createPlanParseStore, keepPlanParses } from "#src/lib/kept-plan-parses.js";
import { createPlanRevisionStore } from "#src/lib/plan-revision-store.js";
import { loadPlanAtRefAsync, mergePlanBlobs, PlanBlobCache, usePlanParseStore, type KeptPlanParse, type PlanParseStore } from "#src/lib/plan.js";
import { RUN_CHILD_SCHEMA, runDir, writeSpec, type RunChildProbe } from "#src/lib/run-child-contract.js";
import { writePlanSnapshot } from "#src/lib/run-child.js";
import type { RunResult } from "#src/lib/run-result.js";
import { runChildMain } from "#src/run-child-main.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const record = (id: string, more = ""): string => [
  `- id: ${id}`, `  title: "${id} does its work"`, "  repo: remudero", "  depends_on: []", "  type: implement", "  risk: low",
  "  verify: auto", "  status: queued", "  acceptance:", `    - claim: "${id} works"`, `      proof: "unit test: ${id} works"`, more, "",
].filter((line, at, all) => line !== "" || at === all.length - 1).join("\n");
const blob = (id: string, more?: string, ref = "one"): { label: string; text: string } => ({ label: `${ref}:plan/tasks.d/${id}.yaml`, text: record(id, more) });
const PLAN = [{ label: "one:plan/tasks.yaml", text: record("W1-T1") }, blob("W1-T2", "  expedite: 7"), blob("W1-T3")];

function storeDir(t: TestContext): string {
  return join(ownedFixtureDir(t, "kept-plan-parses").dir, "plan-parses");
}

/** One process's read of `blobs`, with the store it opens at its start. */
function readIn(store: PlanParseStore, blobs = PLAN): { plan: ReturnType<typeof mergePlanBlobs>; parsed: number; reused: number } {
  const stop = usePlanParseStore(store);
  try {
    const cache = new PlanBlobCache("house");
    const plan = mergePlanBlobs(blobs, {}, { cache });
    return { plan, parsed: cache.parsedBlobs, reused: cache.reusedBlobs };
  } finally { stop(); }
}

const parse = (hash: string, parseMs: number): KeptPlanParse => ({ hash, label: hash, tasks: [], duplicates: [], parseMs });
/** One load that asks for each parse and settles with them all; the hashes the store answered. */
function load(store: PlanParseStore, parses: KeptPlanParse[]): string[] {
  const found = parses.flatMap(({ hash }) => { const kept = store.take("house", hash); return kept ? [kept] : []; });
  store.settle("house", () => parses);
  return found.map(({ hash }) => hash);
}
const onlyFile = (dir: string): string => join(dir, readdirSync(dir).find((name) => name.endsWith(".v8"))!);

test("a new process reads the plan from the parses an earlier process kept", (t) => {
  const dir = storeDir(t);
  const first = readIn(createPlanParseStore(dir, "engine"));
  assert.deepEqual([first.parsed, first.reused], [3, 0], "the first process parsed every file");
  const second = readIn(createPlanParseStore(dir, "engine"));
  assert.deepEqual([second.parsed, second.reused], [0, 3], "the second one parsed none");
  assert.deepEqual(second.plan, first.plan);
  assert.equal(second.plan.byId.get("W1-T2")?.expedite_invalid, first.plan.byId.get("W1-T2")?.expedite_invalid);
  assert.ok(first.plan.byId.get("W1-T2")?.expedite_invalid, "the mark a clone drops was there to lose");
});

test("a changed plan file is parsed again, and a file under another commit or path is not", (t) => {
  const dir = storeDir(t);
  readIn(createPlanParseStore(dir, "engine"));
  const changed = [{ label: "two:plan/tasks.yaml", text: PLAN[0]!.text }, blob("W1-T2", "  expedite: 7", "two"), blob("W1-T3", "  priority: 1", "two")];
  const { parsed, reused, plan } = readIn(createPlanParseStore(dir, "engine"), changed);
  assert.deepEqual([parsed, reused], [1, 2]);
  assert.equal(plan.byId.get("W1-T3")?.priority, 1);
  assert.equal(plan.byId.get("W1-T1")?.sourcePath, "two:plan/tasks.yaml", "a reused record names the file this read took it from");
});

test("a kept parse whose bytes changed on disk is never used", (t) => {
  const dir = storeDir(t);
  const first = readIn(createPlanParseStore(dir, "engine"));
  const path = onlyFile(dir);
  const bytes = readFileSync(path);
  const at = bytes.lastIndexOf("W1-T3 works");
  bytes.write("X", at, "latin1");
  writeFileSync(path, bytes);
  const damaged = readIn(createPlanParseStore(dir, "engine"));
  assert.deepEqual([damaged.parsed, damaged.reused], [1, 2]);
  assert.deepEqual(damaged.plan, first.plan);
  writeFileSync(path, bytes.subarray(0, at));
  assert.deepEqual(readIn(createPlanParseStore(dir, "engine")).plan, first.plan, "a store cut short");
  writeFileSync(path, "not a store");
  assert.equal(readIn(createPlanParseStore(dir, "engine")).parsed, 3, "a file that is no store");
  assert.equal(readIn(createPlanParseStore(dir, "engine")).parsed, 0, "and the load that found it wrote a good one");
});

test("another engine's parses are not used, and only an older process's file is replaced", (t) => {
  const dir = storeDir(t);
  load(createPlanParseStore(dir, "old engine"), [parse("a", 5)]);
  const oldProcess = createPlanParseStore(dir, "older engine", 0);
  assert.deepEqual(load(oldProcess, [parse("a", 5)]), []);
  assert.deepEqual(load(createPlanParseStore(dir, "old engine"), [parse("a", 5)]), ["a"], "a process that started before the file was written left it alone");
  utimesSync(onlyFile(dir), 1, 1);
  assert.deepEqual(load(createPlanParseStore(dir, "new engine"), [parse("a", 5)]), []);
  assert.deepEqual(load(createPlanParseStore(dir, "new engine"), [parse("a", 5)]), ["a"]);
});

test("the store is written again only when that saves more than it costs and loses", (t) => {
  const dir = storeDir(t);
  const reopened = (parses: KeptPlanParse[]): string[] => load(createPlanParseStore(dir, "engine"), parses);
  const costly = [parse("a", 60_000), parse("b", 60_000)];
  reopened(costly);
  reopened([...costly, parse("cheap", 0)]);
  assert.deepEqual(reopened([parse("cheap", 0)]), [], "one cheap file is parsed again instead");
  reopened([parse("small plan", 50_000)]);
  assert.deepEqual(reopened(costly), ["a", "b"], "a small plan under the same name does not push a large one out");
  reopened([...costly, parse("dear", 60_000)]);
  assert.deepEqual(reopened([...costly, parse("dear", 60_000)]), ["a", "b", "dear"]);
});

test("a refused plan file is not kept, and the others beside it are", (t) => {
  const dir = storeDir(t);
  const bad = { label: "one:plan/tasks.d/W1-T4.yaml", text: "- id: [" };
  const stop = usePlanParseStore(createPlanParseStore(dir, "engine"));
  try { assert.throws(() => mergePlanBlobs([...PLAN, bad], {}, { cache: new PlanBlobCache("house") }), /not valid YAML/); }
  finally { stop(); }
  assert.equal(readIn(createPlanParseStore(dir, "engine")).parsed, 0);
});

test("a store that cannot be written changes nothing for the load, and a dead writer's file is removed", (t) => {
  const dir = storeDir(t);
  writeFileSync(dir, "a file where the directory belongs");
  assert.equal(readIn(createPlanParseStore(dir, "engine")).plan.tasks.length, 3);
  const other = `${dir}-2`;
  mkdirSync(other);
  writeFileSync(join(other, "dead.tmp"), "");
  utimesSync(join(other, "dead.tmp"), 1, 1);
  writeFileSync(join(other, "live.tmp"), "");
  readIn(createPlanParseStore(other, "engine", 5_000));
  assert.deepEqual(readdirSync(other).sort(), ["house.v8", "live.tmp"]);
});

test("a revision store with a name keeps its parses, and one without a name keeps none", (t) => {
  const dir = storeDir(t);
  const store = createPlanParseStore(dir, "engine");
  const stop = usePlanParseStore(store);
  try {
    const revision = { key: "k", commit: "one", repoDir: "", relPath: "" };
    createPlanRevisionStore({ strict: true }).adopt(revision, PLAN);
    assert.equal(existsSync(dir), false);
    createPlanRevisionStore({ strict: true, keptAs: "ops catalog" }).adopt(revision, PLAN);
    assert.deepEqual(readdirSync(dir), ["ops%20catalog.v8"]);
  } finally { stop(); }
});

const readConfig = (): string | undefined => existsSync(configPath()) ? readFileSync(configPath(), "utf8") : undefined;
/** The fast tests share one process, so a config left behind here would be read by the test files after this one. */
function configWriter(t: TestContext): (text: string) => void {
  const before = readConfig();
  t.after(() => { if (before === undefined) rmSync(configPath(), { force: true }); else writeFileSync(configPath(), before); });
  mkdirSync(dirname(configPath()), { recursive: true });
  return (text) => writeFileSync(configPath(), text);
}
const noSignals = { on() {}, off() {} };
const probe: RunChildProbe = { process: () => ({ state: "alive", start: "proc:1" }), generation: () => ({ containerId: "c", initStart: "i" }) };
const RESULT: RunResult = { taskId: "W1-T1", runId: "r1", merged: false, costUsd: 0, verdict: "no_pr" };

test("a run child fills the store under its instance's state and stops using it when it ends", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "kept-plan-parses-child");
  const repo = gitRepo({ scope: t, seedCommit: false });
  mkdirSync(join(repo.dir, "plan"), { recursive: true });
  writeFileSync(join(repo.dir, "plan", "tasks.yaml"), record("W1-T1"));
  repo.git("add", ".");
  repo.git("commit", "-q", "-m", "plan");
  const state = join(root, "state");
  const kept = join(state, "cache", "plan-parses");
  const child = async (runId: string, during: () => Promise<unknown>): Promise<string> => {
    const dir = runDir(state, runId);
    mkdirSync(dir, { recursive: true });
    const snapshot = writePlanSnapshot(state, [{ id: "W1-T1" }]);
    writeSpec(dir, { schema: RUN_CHILD_SCHEMA, taskId: "W1-T1", runId, instance: "core", engine: { sourceHash: "d".repeat(64), sha: "c".repeat(40) },
      planSnapshotPath: snapshot.path, reservationId: "reservation-1", options: { skipGitSync: true } });
    const errors: string[] = [];
    const code = await runChildMain(["--run-dir", dir], { signals: noSignals, probe, env: {}, stderr: (text) => { errors.push(text); },
      loadRunPath: async () => ({}), runTask: async () => { await during(); return RESULT; } });
    assert.equal(code, 0, errors.join(""));
    return errors.join("");
  };
  const writeConfig = configWriter(t);
  writeConfig(JSON.stringify({ claudeBin: "/bin/true", root }));
  await child("run-kept", () => loadPlanAtRefAsync(repo.dir, "plan/tasks.yaml"));
  assert.deepEqual(readdirSync(kept), ["house%20plan%2Ftasks.yaml.v8"]);
  await loadPlanAtRefAsync(repo.dir, "plan/tasks.yaml", "HEAD", undefined, undefined, new PlanBlobCache("after the run"));
  assert.equal(readdirSync(kept).length, 1, "a load after the run keeps nothing");
  keepPlanParses(state, "engine")();
  // A child that cannot tell where its instance keeps state still runs, and says so.
  writeConfig("{");
  const said = await child("run-unkept", () => loadPlanAtRefAsync(repo.dir, "plan/tasks.yaml"));
  assert.match(said, /the kept plan parses are not used: SyntaxError/);
});

test("W1-T19779: the config a run child test wrote is gone before the next test file reads it", async (t) => {
  const found = readConfig();
  await t.test("a test that writes two configs", (sub) => {
    const writeConfig = configWriter(sub);
    writeConfig("one");
    writeConfig("{");
    assert.equal(readConfig(), "{");
  });
  assert.equal(readConfig(), found, "no config where there was none");
  configWriter(t)("a config from before");
  await t.test("a test that finds a config there", (sub) => { configWriter(sub)("{"); });
  assert.equal(readConfig(), "a config from before");
});
