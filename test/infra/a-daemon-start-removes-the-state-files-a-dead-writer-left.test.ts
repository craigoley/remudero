import assert from "node:assert/strict";
import fs from "node:fs";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import * as tmp from "#src/lib/tmp.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { setProcessEnv } from "#test/helpers/process-env.js";
import { daemonCommand } from "#test/helpers/run-task-daemon.js";

const DAY = 24 * 60 * 60 * 1000;
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const stages = [
  `slice.json.${ID}.tmp`,
  `.analytics-console-v1.progress.json.tmp-${process.pid}`,
  `snapshot.json.tmp-${process.pid}-${ID}`,
].flatMap((name) => [name, `${name}.discarded`]);

function world(t: TestContext) {
  const { dir: home } = ownedFixtureDir(t, "state-temp-sweep");
  const root = join(home, "Remudero"), state = join(root, "state");
  const slices = join(state, "cache", "rotation-slices");
  fs.mkdirSync(slices, { recursive: true });
  const now = Date.now();
  const leave = (folder: string, name: string, age = DAY * 2): string => {
    const path = join(folder, name);
    fs.writeFileSync(path, "unpublished stage");
    fs.utimesSync(path, (now - age) / 1000, (now - age) / 1000);
    return path;
  };
  return { home, root, state, slices, now, leave };
}

test("W1-T20711 criterion 1: day-old temporary files leave the state folder and the slice cache", (t) => {
  const { state, slices, now, leave } = world(t);
  t.mock.method(systemClock, "now", () => now);
  const stale = [state, slices].flatMap((folder) => stages.map((name) => leave(folder, name, DAY)));
  const swept = tmp.sweepStaleStateTempFiles(state);
  assert.deepEqual(swept.removed.sort(), stale.map((path) => relative(state, path)).sort());
  assert.deepEqual(swept.kept, []);
  for (const path of stale) assert.equal(fs.existsSync(path), false, path);
});

test("W1-T20711 criterion 2: a daemon start counts the removed state files in its tmp sweep row", async (t) => {
  const { home, root, state, slices, leave } = world(t);
  const stale = [leave(state, stages[1]!), leave(slices, stages[0]!)];
  const young = leave(state, `young.json.tmp-7-${ID}`, 0);
  const plan = join(home, "tasks.yaml");
  fs.writeFileSync(plan, "[]\n");
  fs.mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  fs.writeFileSync(join(home, ".config", "remudero", "config.json"), JSON.stringify({ root, claudeBin: process.execPath }));
  setProcessEnv(t, { HOME: home, CLAUDE_CODE_TMPDIR: join(home, "scratch") });
  const code = await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
    runDaemon: async () => ({ attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 }),
  });
  assert.equal(code, 0);
  const rows = fs.readFileSync(join(state, "ledger.ndjson"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>).filter((row) => row.step === "daemon.tmp_sweep");
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.removed, stale.length);
  assert.equal(rows[0]!.kept, 1);
  for (const path of stale) assert.equal(fs.existsSync(path), false, path);
  assert.equal(fs.existsSync(young), true);
});

test("W1-T20711 criterion 3: published files, folders, links and young temporary files stay", (t) => {
  const { state, slices, now, leave } = world(t);
  t.mock.method(systemClock, "now", () => now);
  const kept: string[] = [];
  for (const folder of [state, slices]) {
    for (const name of ["published.json", "has-tmp-in-name.json", "notes.json.tmp-no-pid", "notes.json.tmp-7-not-a-uuid",
      `notes.json.${ID}.tmp.bak`, "notes.txt.tmp-7", `notes.json.${ID}x.tmp`, "notes.json.tmp-7.discarded.bak", "notes.json.tmp-7\n"]) {
      kept.push(leave(folder, name));
    }
    for (const name of stages) kept.push(leave(folder, `young-${name}`, DAY - 1000));
    kept.push(leave(folder, "future.json.tmp-7", -DAY));
    const directory = join(folder, `folder.json.tmp-7-${ID}`);
    fs.mkdirSync(directory);
    kept.push(leave(directory, stages[0]!));
    fs.utimesSync(directory, 1, 1);
    kept.push(directory);
    const target = leave(folder, "link-target.json");
    const link = join(folder, `link.json.${ID}.tmp`);
    fs.symlinkSync(target, link);
    kept.push(link);
    const dangling = join(folder, "dangling.json.tmp-7.discarded");
    fs.symlinkSync(join(folder, "missing"), dangling);
    kept.push(dangling);
  }
  const control = leave(state, "stale.json.tmp-7");
  const swept = tmp.sweepStaleStateTempFiles(state);
  assert.deepEqual(swept.removed, [relative(state, control)]);
  for (const path of kept) assert.ok(fs.lstatSync(path), path);
  assert.equal(fs.readFileSync(join(state, "published.json"), "utf8"), "unpublished stage");
  assert.ok(swept.kept.includes(`folder.json.tmp-7-${ID}`));
  assert.ok(swept.kept.includes(`link.json.${ID}.tmp`));
});

test("W1-T20711 criterion 4: a temporary file in another state folder stays", (t) => {
  const { state, slices, leave } = world(t);
  const others = [join(state, "read-model", "transactions"), join(state, "cache", "other"), join(slices, "nested")];
  const kept = others.map((folder) => {
    fs.mkdirSync(folder, { recursive: true });
    return leave(folder, stages[0]!);
  });
  const read = fs.readdirSync;
  const visited: string[] = [];
  t.mock.method(fs, "readdirSync", ((...args: Parameters<typeof read>) => {
    visited.push(String(args[0]));
    return read(...args);
  }) as typeof read);
  const control = leave(slices, stages[0]!);
  const swept = tmp.sweepStaleStateTempFiles(state);
  assert.deepEqual(visited.sort(), [state, slices].sort());
  assert.deepEqual(swept.removed, [relative(state, control)]);
  for (const path of kept) assert.equal(fs.readFileSync(path, "utf8"), "unpublished stage");
});

for (const operation of ["lstatSync", "unlinkSync"] as const) {
  test(`state temp sweep keeps a file when ${operation} fails and continues`, (t) => {
    const { state, slices, leave } = world(t);
    const blocked = leave(state, "blocked.json.tmp-7");
    const control = leave(slices, stages[0]!);
    const real = fs[operation];
    t.mock.method(fs, operation, ((path: fs.PathLike) => {
      if (String(path) === blocked) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      return real(path);
    }) as typeof real);
    const swept = tmp.sweepStaleStateTempFiles(state);
    assert.deepEqual(swept.removed, [relative(state, control)]);
    assert.deepEqual(swept.kept, [relative(state, blocked)]);
    assert.equal(fs.existsSync(blocked), true);
    assert.equal(fs.existsSync(control), false);
  });
}

test("state temp sweep continues when a folder cannot be listed", (t) => {
  const { state, slices, leave } = world(t);
  const stale = leave(slices, stages[0]!);
  const real = fs.readdirSync;
  t.mock.method(fs, "readdirSync", ((...args: Parameters<typeof real>) => {
    if (String(args[0]) === state) throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    return real(...args);
  }) as typeof real);
  assert.deepEqual(tmp.sweepStaleStateTempFiles(state).removed, [relative(state, stale)]);
  assert.equal(fs.existsSync(stale), false);
});

for (const folder of ["", "cache", join("cache", "rotation-slices")]) {
  test(`state temp sweep does not follow a linked ${folder || "state"} folder`, (t) => {
    const { home, state, slices, leave } = world(t);
    leave(slices, stages[0]!);
    const linked = join(state, folder), outside = join(home, "outside");
    fs.renameSync(linked, outside);
    fs.symlinkSync(outside, linked);
    const stage = join(outside, relative(linked, slices), stages[0]!);
    assert.deepEqual(tmp.sweepStaleStateTempFiles(state).removed, []);
    assert.equal(fs.readFileSync(stage, "utf8"), "unpublished stage");
  });
}
