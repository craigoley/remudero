// W1-T19327: before a planned handoff serve prepared the next version's slot by compiling it beside the generation that
// still served, and the container that replaced serve compiled the same version again. The compiler holds more than 1 GiB.
// The instance's store often has that build already, so a slot copies it and compiles only when the store has none; what it
// compiled it leaves there. These tests run the real build script, store and child processes on tiny trees.
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { storeTreeBuild } from "#src/lib/child-entry-store.js";
import { systemClock } from "#src/lib/clock.js";
import { buildSlotChildEntries, CHILD_ENTRY_BUILD_SCRIPT, runCommand, type RunCommand, type SlotChildEntries } from "#src/lib/serve-slots.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const build = createRequire(import.meta.url)(join(REPO_ROOT, CHILD_ENTRY_BUILD_SCRIPT)) as {
  CHILD_ENTRIES: readonly { source: string }[]; WORKER_ENTRIES: readonly string[]; OUT_DIR: string; MAIN_OFF_NAME: string;
};
const STORE_MODULE = "src/lib/child-entry-store.ts";
const out = (dir: string, name = ""): string => join(dir, build.OUT_DIR, name);

function folder(t: TestContext, kind: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${kind}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A tiny checkout: the real build script and store module, and a one-line source for every program and worker. */
function tree(t: TestContext, text = "one"): string {
  const dir = folder(t, "slot-store");
  for (const source of [...build.CHILD_ENTRIES.map((entry) => entry.source), ...build.WORKER_ENTRIES]) {
    mkdirSync(dirname(join(dir, source)), { recursive: true });
    writeFileSync(join(dir, source), `export const at: string = ${JSON.stringify(`${text} ${source}`)};\n`);
  }
  writeFileSync(join(dir, STORE_MODULE), `export * from ${JSON.stringify(join(REPO_ROOT, STORE_MODULE))};\n`);
  mkdirSync(join(dir, "scripts"));
  copyFileSync(join(REPO_ROOT, CHILD_ENTRY_BUILD_SCRIPT), join(dir, CHILD_ENTRY_BUILD_SCRIPT));
  writeFileSync(join(dir, "package.json"), '{ "name": "slot", "type": "module" }\n');
  mkdirSync(join(dir, "node_modules"));
  for (const name of ["esbuild", "tsx"]) symlinkSync(join(REPO_ROOT, "node_modules", name), join(dir, "node_modules", name));
  return dir;
}

/** Prepares `dir` against `store`, counting the compiles it starts. */
async function prepare(dir: string, store: string, run: RunCommand = runCommand): Promise<SlotChildEntries & { compiles: number }> {
  let compiles = 0;
  const counted: RunCommand = (command, args, cwd) => {
    if (args[0] === CHILD_ENTRY_BUILD_SCRIPT) compiles++;
    return run(command, args, cwd);
  };
  return { ...await buildSlotChildEntries(dir, counted, systemClock, store), compiles };
}

const files = (dir: string): string[] => readdirSync(dir).sort();
const storedIn = (store: string): string => join(store, files(store)[0]!);

test("W1-T19327: a slot copies the finished build of its source from the store and compiles nothing", async (t) => {
  const store = folder(t, "store");
  const first = await prepare(tree(t), store);
  assert.deepEqual([first.outcome, first.reused, first.store, first.stored, first.compiles], ["built", false, "store-empty", "built", 1],
    "with no stored build a slot compiles, and leaves its build in the store");

  const slot = tree(t);
  const copied = await prepare(slot, store);
  assert.deepEqual([copied.outcome, copied.reused, copied.store, copied.stored, copied.compiles], ["built", true, "hit", undefined, 0]);
  const names = files(out(slot));
  assert.equal(names.filter((name) => name.endsWith(".mjs")).length, build.CHILD_ENTRIES.length + build.WORKER_ENTRIES.length, "every program and worker");
  assert.equal(names.filter((name) => name.endsWith(".mjs.map")).length, build.CHILD_ENTRIES.length + build.WORKER_ENTRIES.length, "and its source map");
  for (const name of names) assert.deepEqual(readFileSync(out(slot, name)), readFileSync(join(storedIn(store), name)), name);

  writeFileSync(out(slot, "run-task.mjs"), "changed in the slot");
  assert.notEqual(readFileSync(join(storedIn(store), "run-task.mjs"), "utf8"), "changed in the slot", "a copy, never a link into the store");

  const other = await prepare(tree(t, "two"), store);
  assert.deepEqual([other.store, other.stored, other.compiles], ["no-stored-build", "built", 1], "another source never takes this build");
  assert.equal(files(store).length, 2, "and no unfinished folder stays in the store");
});

test("W1-T19327: a damaged stored build is never copied into a slot", async (t) => {
  const store = folder(t, "store");
  await prepare(tree(t), store);
  const worker = join(storedIn(store), files(storedIn(store)).find((name) => /^worker-.*\.mjs$/.test(name))!);
  const good = readFileSync(worker);
  const bad = Buffer.from(good);
  bad[bad.length - 2] = bad[bad.length - 2] === 0x20 ? 0x21 : 0x20;
  writeFileSync(worker, bad);

  const slot = tree(t);
  const verdict = await prepare(slot, store);
  assert.match(String(verdict.store), /^stored-worker .*bundle-digest-mismatch/);
  assert.deepEqual([verdict.outcome, verdict.reused, verdict.compiles], ["built", false, 1]);
  assert.deepEqual(readFileSync(out(slot, worker.split("/").at(-1))), good);
  assert.equal(verdict.stored, "built");
  assert.deepEqual(readFileSync(worker), good, "the slot's own good build takes the damaged one's place");
});

test("W1-T19327: any doubt about the store leaves the slot to compile for itself", async (t) => {
  const store = folder(t, "store");
  await prepare(tree(t), store);
  const isStore = (args: readonly string[], verb: string): boolean => args.includes("--import") && args.includes(verb);

  const failing = await prepare(tree(t), store, async (command, args, cwd) => {
    if (args.includes("--import")) throw new Error("no memory\nfor a child");
    return runCommand(command, args, cwd);
  });
  assert.deepEqual([failing.outcome, failing.compiles, failing.store, failing.stored], ["built", 1, "store-child-failed: no memory", "store-child-failed: no memory"]);

  const lying = await prepare(tree(t), store, async (command, args, cwd) => (isStore(args, "take") ? '{"outcome":"hit"}\n' : runCommand(command, args, cwd)));
  assert.deepEqual([lying.compiles, lying.store, lying.stored], [1, "copy-not-current: child run-task: no-manifest", "present"], "the slot's own check decides");

  const silent = await prepare(tree(t), store, async (command, args, cwd) => (isStore(args, "take") ? "{}" : runCommand(command, args, cwd)));
  assert.deepEqual([silent.compiles, silent.store], [1, "store-answer-malformed"]);

  const off = tree(t);
  mkdirSync(out(off), { recursive: true });
  writeFileSync(out(off, build.MAIN_OFF_NAME), "");
  const switchedOff = await prepare(off, store);
  assert.deepEqual([switchedOff.compiles, switchedOff.store], [1, "switched-off"]);
  assert.ok(existsSync(out(off, build.MAIN_OFF_NAME)), "a copy never removes the operator's switch");

  const older = tree(t);
  rmSync(join(older, STORE_MODULE));
  const absent = await prepare(older, store);
  assert.deepEqual([absent.compiles, absent.store, absent.stored], [1, undefined, undefined]);
});

test("W1-T19327: only a whole current build is left in the store", async (t) => {
  const store = join(folder(t, "store"), "child-entries");
  const dir = tree(t);
  const none = storeTreeBuild(dir, store);
  assert.equal(none.kind, "failed");
  await runCommand(process.execPath, [CHILD_ENTRY_BUILD_SCRIPT], dir);
  writeFileSync(out(dir, "run-child.mjs"), "cut short");
  const cut = storeTreeBuild(dir, store);
  assert.match(cut.kind === "failed" ? cut.reason : cut.kind, /^own-bundle-/);
  assert.deepEqual(existsSync(store) ? files(store) : [], []);
});
