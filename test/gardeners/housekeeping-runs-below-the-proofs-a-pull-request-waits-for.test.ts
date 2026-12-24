/**
 * W1-T18457 — HOUSEKEEPING RUNS BELOW THE PROOFS A PULL REQUEST WAITS FOR. MEASURED 2026-12-23, 17:50Z, on a full host: all
 * low-priority work got 1.1 of 8 cores. Garden passes and review proofs had the same niceness there, and the gardens took
 * more than half of it while four to seven proofs stood in line.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { childGardenPassSpawn, GARDEN_CHILD_NICENESS } from "#src/lib/garden-registry.js";
import { childMeasurementCadenceSpawn } from "#src/lib/measurement-cadence.js";
import { RUN_CHILD_NICENESS } from "#src/lib/run-child.js";
import { lowPriorityCommand } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** The kernel's own bound: no process can have a lower priority. */
const LOWEST = 19;
/** A child that writes its niceness once the parent had time to lower it. */
const REPORT = `import { getPriority } from "node:os"; import { writeFileSync } from "node:fs";
for (let i = 0; i < 100 && getPriority() < ${LOWEST}; i++) await new Promise((r) => setTimeout(r, 20));
writeFileSync(process.env.NICE_REPORT, String(getPriority()));\n`;

test("W1-T18457 criterion 1: a garden pass and a measurement child run at the lowest cpu priority", async (t) => {
  const { dir } = ownedFixtureDir(t, "housekeeping-priority");
  const entry = join(dir, "pass.mjs");
  writeFileSync(entry, REPORT);
  const garden = join(dir, "garden"), cadence = join(dir, "cadence");
  const pass = childGardenPassSpawn({ entry, execArgv: [], root: dir, reserve: () => undefined, ionice: "/nonexistent-ionice", log: () => {},
    env: { ...process.env, NICE_REPORT: garden } });
  assert.equal(await pass("plan", [], { stopped: false }), 0);
  assert.equal(readFileSync(garden, "utf8"), String(LOWEST));

  let child: ChildProcess | undefined;
  const spawnChild = ((...args: Parameters<typeof spawn>) => (child = spawn(...args))) as typeof spawn;
  childMeasurementCadenceSpawn({ entry, execArgv: [], env: { ...process.env, NICE_REPORT: cadence }, spawnChild })("RUN-1", join(dir, "state.json"));
  await once(child!, "exit");
  assert.equal(readFileSync(cadence, "utf8"), String(LOWEST));
});

test("W1-T18457 criterion 2: invariant:proofs-stay-above-housekeeping — a review proof and a run child keep their priority", async (t) => {
  const own = getPriority();
  if (own > 0) return t.skip(`this test process already runs at niceness ${own}`);
  const proof = lowPriorityCommand(process.execPath, ["-e", "process.stdout.write(String(os.getPriority()))"]);
  const child = spawn(proof.file, proof.args, { stdio: ["ignore", "pipe", "inherit"] });
  let seen = "";
  child.stdout.on("data", (chunk) => { seen += String(chunk); });
  await once(child, "close");
  assert.ok(Number(seen) < GARDEN_CHILD_NICENESS, `a proof runs at ${seen}`);
  assert.ok(RUN_CHILD_NICENESS < GARDEN_CHILD_NICENESS, "a build, a fix and a review run at their own, higher priority");
});
