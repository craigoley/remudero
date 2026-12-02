import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GARDEN_PRIORITY_DEGRADED_STEP, type GardenPassSpawn } from "#src/lib/garden-registry.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as runTask from "#src/run-task.js";

// W1-T5475: the daemon built its garden spawn with `childGardenPassSpawn()` and no options, so a refused
// `nice` (W1-T5365's garden.priority_degraded note) went to daemon stderr, where no ledger query sees it.

type Builder = (
  log: (step: string, extra?: Record<string, unknown>) => void,
  injected?: GardenPassSpawn,
  childOpts?: Record<string, unknown>,
) => GardenPassSpawn;
const build = (runTask as unknown as { daemonGardenPassSpawn?: Builder }).daemonGardenPassSpawn;

function scratch(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}garden-priority-ledger-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the daemon's garden spawn writes a refused nice through the ledger log, not to stderr", async (t) => {
  assert.equal(typeof build, "function", "run-task exports daemonGardenPassSpawn");
  const dir = scratch(t);
  const entry = join(dir, "pass.mjs");
  writeFileSync(entry, "process.exit(0);\n");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const stderr: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array) => (stderr.push(String(chunk)), true)) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = write;
  });
  const spawnPass = build!((step, extra) => void rows.push({ step, extra }), undefined, {
    execPath: process.execPath,
    execArgv: [],
    entry,
    setPriority: () => {
      throw new Error("EPERM: operation not permitted");
    },
    ionice: "true",
  });
  assert.equal(await spawnPass("backlog", [], { stopped: false }), 0);
  process.stderr.write = write;
  const notes = rows.filter((r) => r.step === GARDEN_PRIORITY_DEGRADED_STEP);
  assert.equal(notes.length, 1, `one note reaches the ledger log (rows: ${JSON.stringify(rows)})`);
  assert.equal(notes[0]!.extra?.how, "nice");
  assert.match(String(notes[0]!.extra?.error), /EPERM/);
  assert.ok(!stderr.join("").includes(GARDEN_PRIORITY_DEGRADED_STEP), "the note is not written to stderr");
});

test("an injected pass spawn is used as-is, bounded, and never reaches the child spawn", async () => {
  assert.equal(typeof build, "function", "run-task exports daemonGardenPassSpawn");
  const calls: string[] = [];
  const injected: GardenPassSpawn = async (name) => (calls.push(name), 7);
  const spawnPass = build!(() => {}, injected, { entry: join(tmpdir(), "never-spawned.mjs") });
  assert.equal(await spawnPass("plan", [], { stopped: false }), 7);
  assert.deepEqual(calls, ["plan"]);
});

test("W1-T15725 criterion 1: the daemon's garden lane starts a third pass beside two running passes that use little CPU", async (t) => {
  assert.equal(typeof build, "function", "run-task exports daemonGardenPassSpawn");
  type Hold = { release: () => void };
  const holds = new Map<string, Hold>();
  const started: string[] = [];
  // Each pass starts its process, reports 1 ms of CPU, and holds until released: about a thousandth of a core.
  const injected: GardenPassSpawn = async (name, _args, signal) => {
    signal.admitted?.();
    started.push(name);
    await new Promise<void>((release) => holds.set(name, { release }));
    await new Promise((settle) => setTimeout(settle, 25));
    signal.onCpu?.({ cpuMs: 1, descendantCpuMs: 0 });
    return 0;
  };
  const spawnPass = build!(() => {}, injected);
  t.after(() => { for (const hold of holds.values()) hold.release(); });
  const settled = (name: string) => new Promise<void>((done, fail) => {
    const deadline = Date.now() + 2_000;
    const wait = () => (holds.has(name) ? done() : Date.now() > deadline
      ? fail(new Error(`${name} never started; started: ${started.join(", ")}`)) : setTimeout(wait, 1));
    wait();
  });
  // One measured pass each, run one at a time, so export and gate both carry a measured share.
  for (const name of ["export", "gate"] as const) {
    const pass = spawnPass(name, [], { stopped: false });
    await settled(name);
    holds.get(name)!.release();
    assert.equal(await pass, 0);
    holds.delete(name);
  }
  const exportPass = spawnPass("export", [], { stopped: false });
  const gatePass = spawnPass("gate", [], { stopped: false });
  await Promise.all([settled("export"), settled("gate")]);
  const inboxPass = spawnPass("inbox", [], { stopped: false });
  await settled("inbox");
  assert.deepEqual(started.slice(-3), ["export", "gate", "inbox"], "inbox starts while export and gate still run");
  for (const hold of holds.values()) hold.release();
  assert.deepEqual(await Promise.all([exportPass, gatePass, inboxPass]), [0, 0, 0]);
});
