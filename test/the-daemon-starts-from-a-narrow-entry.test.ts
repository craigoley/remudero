import assert from "node:assert/strict";
import childProcess, { type SpawnOptions } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, relative } from "node:path";
import { test } from "node:test";
import { buildAffectedSuitesGraph } from "#src/lib/affected-suites.js";
import { childGardenPassSpawn, GARDEN_CHILD_HEAP_LIMIT_MB } from "#src/lib/garden-registry.js";
import { childMeasurementCadenceSpawn, MEASUREMENT_CADENCE_CHILD_FLAG } from "#src/lib/measurement-cadence.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: the assertion is about the transitive static import graph.
// @census-closure: src/daemon-main.ts
// @census-reads: src/ scripts/ package.json — the source graph and its package import aliases.
test("W1-T9091: the daemon entry never imports the run-task module", () => {
  const entry = "src/daemon-main.ts";
  const files = new Map<string, string>();
  for (const dir of ["src", "scripts"]) {
    for (const path of readdirSync(join(REPO_ROOT, dir), { recursive: true, withFileTypes: true })) {
      if (!path.isFile() || !/\.(?:ts|mts|mjs|js|cjs)$/.test(path.name)) continue;
      const absolute = join(path.parentPath, path.name);
      files.set(relative(REPO_ROOT, absolute), readFileSync(absolute, "utf8"));
    }
  }
  assert.ok(files.has(entry), "the source tree contains the daemon entry");
  const { directImports } = buildAffectedSuitesGraph(files);
  const reached = new Set([entry]);
  for (const file of reached) {
    assert.notEqual(file, "src/run-task.ts", "the daemon graph reaches the broad CLI");
    for (const dependency of directImports.get(file) ?? []) reached.add(dependency);
  }
  assert.ok(reached.has("src/cli/commands/daemon.ts"), "the walk reaches the real daemon handler");
  assert.ok(reached.has("src/lib/daemon.ts"), "the walk reaches the daemon loop");
});

test("W1-T9091: garden and cadence children start their own entries", async (t) => {
  const fixture = ownedFixtureDir(t, "t9091-child-entries");
  const launches: string[][] = [];
  const spawn = childProcess.spawn;
  const spy = t.mock.method(childProcess, "spawn", (file: string, args: string[], options: SpawnOptions) => {
    if (file !== process.execPath) return spawn(file, args, options);
    launches.push(args);
    const child = spawn(file, ["-e", ""], options);
    child.once("spawn", () => child.ref());
    fixture.until(new Promise<void>((done) => child.once("close", () => done())));
    return child;
  });
  const preload = "/daemon-only-preload.mjs";
  const daemonEntry = "/daemon-main.ts";
  const parentFlags = [...process.execArgv];
  const parentEntry = process.argv[1];
  process.execArgv.push("--import", preload);
  process.argv[1] = daemonEntry;
  syncBuiltinESMExports();
  try {
    const garden = childGardenPassSpawn({
      root: fixture.dir, reserve: () => undefined, setPriority: () => {}, log: () => {},
    });
    assert.equal(await garden("plan", ["--hourly"], { stopped: false }), 0);

    const statePath = join(fixture.dir, "cadence.json");
    const cadenceEntry = join(REPO_ROOT, "src", "measurement-cadence-child.ts");
    const cadence = childMeasurementCadenceSpawn({
      entry: relative(fixture.dir, cadenceEntry), cwd: fixture.dir, heapLimitMb: 512, setPriority: () => {},
    });
    assert.ok(cadence("CADENCE-RUN", statePath) > 0);

    assert.equal(launches.length, 2);
    assert.deepEqual(launches.map((args) => args.filter((arg) => arg === preload || arg === daemonEntry)), [[], []]);
    const [gardenArgs, cadenceArgs] = launches as [string[], string[]];
    const gardenEntry = gardenArgs.at(-5);
    assert.ok(gardenEntry === join(REPO_ROOT, "src", "run-task.ts") || gardenEntry?.endsWith("/run-task.mjs"), gardenEntry);
    assert.equal(gardenArgs[0], `--max-old-space-size=${GARDEN_CHILD_HEAP_LIMIT_MB}`);
    assert.deepEqual(gardenArgs.slice(-4), ["garden", "run", "plan", "--hourly"]);
    assert.deepEqual(cadenceArgs.slice(0, 2), ["--max-old-space-size=512", "--import"]);
    assert.deepEqual(cadenceArgs.slice(-4), [cadenceEntry, MEASUREMENT_CADENCE_CHILD_FLAG, statePath, "CADENCE-RUN"]);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
    process.execArgv.splice(0, process.execArgv.length, ...parentFlags);
    if (parentEntry === undefined) delete process.argv[1];
    else process.argv[1] = parentEntry;
  }
});
