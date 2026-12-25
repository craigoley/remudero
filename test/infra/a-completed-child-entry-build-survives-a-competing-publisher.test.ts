// W1-T18054: two daemons (or two engines) filling one child-entry store for one source hash each build into their own
// `.build-` directory and then publish it. Whoever publishes second finds a completed, VALID build under the hash. It
// must keep that build: moving it aside and putting its own copy in its place changes the directory (and every file)
// a tree may be copying from at that moment. These tests run the real buildIntoStore in two separate processes, hold
// each one still just before its publication step, and let every filesystem call run for real.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { buildIntoStore } from "#src/lib/child-entry-store.js";

const NAME = "check-proof-main";
const STORE_MODULE = pathToFileURL(join(REPO_ROOT, "src", "lib", "child-entry-store.ts")).href;

/** A tree holding the declared entries and the tree's own copy of the build script (esbuild is the repo's, linked in). */
function makeTree(): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-publisher-tree-"));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "scripts"), { recursive: true });
  mkdirSync(join(root, "node_modules"), { recursive: true });
  symlinkSync(join(REPO_ROOT, "node_modules", "esbuild"), join(root, "node_modules", "esbuild"));
  cpSync(join(REPO_ROOT, "scripts", "build-child-entries.mjs"), join(root, "scripts", "build-child-entries.mjs"));
  writeFileSync(join(root, "package.json"), '{ "name": "fixture", "type": "module" }\n');
  writeFileSync(join(root, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  writeFileSync(join(root, "src", "check-proof-main.ts"), 'console.log("PUBLISHER-FIXTURE");\n');
  writeFileSync(join(root, "src", "run-task.ts"), 'export const runTask: string = "run-task";\n');
  writeFileSync(join(root, "src", "run-child-main.ts"), 'export const runChild: string = "run-child";\n');
  return root;
}

/**
 * The child process: the real buildIntoStore, its build step answered by copying a payload the parent built once, and
 * every renameSync passed straight through except that the first one at each named point waits for the parent's file.
 */
const CHILD = `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const [storeRoot, tree, hash, payload, gates, gateDir, role, storeModule] = process.argv.slice(2);
const stored = join(storeRoot, hash);
const pending = new Set(gates.split(",").filter(Boolean));
const rename = fs.renameSync;
const hold = (point) => {
  if (!pending.delete(point)) return;
  writeFileSync(join(gateDir, role + "." + point + ".waiting"), "");
  const nap = new Int32Array(new SharedArrayBuffer(4));
  while (!existsSync(join(gateDir, role + "." + point + ".go"))) Atomics.wait(nap, 0, 0, 20);
};
fs.renameSync = (from, to, ...rest) => {
  if (to === stored && from.includes("/.build-")) hold("publish");
  else if (from === stored) hold("aside");
  return rename(from, to, ...rest);
};
syncBuiltinESMExports();
const { buildIntoStore } = await import(storeModule);
const runScript = async (_script, args) => {
  if (args.includes("--out")) cpSync(payload, args[args.indexOf("--out") + 1], { recursive: true });
  return "source hash " + hash + "\\n";
};
const result = await buildIntoStore(tree, { storeRoot, runScript });
process.stdout.write(JSON.stringify(result));
`;

interface Publisher { done: Promise<{ code: number | null; result?: { kind: string; reason?: string } }> }

interface Fixture {
  tree: string; store: string; gateDir: string; hash: string; payload: string; childFile: string; stored: string;
}

async function fixture(t: { after: (fn: () => void) => void }): Promise<Fixture> {
  const tree = makeTree();
  const root = mkdtempSync(join(tmpdir(), "rmd-publisher-root-"));
  t.after(() => rmSync(tree, { recursive: true, force: true }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const seed = join(root, "seed");
  const built = await buildIntoStore(tree, { storeRoot: seed });
  assert.equal(built.kind, "built", `positive control: the fixture tree builds (${JSON.stringify(built)})`);
  const hash = (built as { hash: string }).hash;
  const store = join(root, "store");
  mkdirSync(store);
  const gateDir = join(root, "gates");
  mkdirSync(gateDir);
  const childFile = join(root, "publisher.mjs");
  writeFileSync(childFile, CHILD);
  return { tree, store, gateDir, hash, payload: join(seed, hash), childFile, stored: join(store, hash) };
}

function publisher(fx: Fixture, role: string, gates: string[]): Publisher {
  const child = spawn(process.execPath, [
    "--import", "tsx", fx.childFile, fx.store, fx.tree, fx.hash, fx.payload, gates.join(","), fx.gateDir, role, STORE_MODULE,
  ], { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  let err = "";
  child.stdout.on("data", (d: Buffer) => { out += d; });
  child.stderr.on("data", (d: Buffer) => { err += d; });
  const done = new Promise<{ code: number | null; result?: { kind: string; reason?: string } }>((resolve) => {
    child.on("close", (code) => {
      assert.equal(code, 0, `publisher ${role} exited ${code}: ${err.slice(-600)}`);
      resolve({ code, result: JSON.parse(out) as { kind: string; reason?: string } });
    });
  });
  return { done };
}

async function until(path: string): Promise<void> {
  for (let i = 0; i < 2400 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(existsSync(path), `${path} appeared`);
}
const waiting = (fx: Fixture, role: string, point: string): Promise<void> => until(join(fx.gateDir, `${role}.${point}.waiting`));
const release = (fx: Fixture, role: string, point: string): void => writeFileSync(join(fx.gateDir, `${role}.${point}.go`), "");

const script = (): { childEntryIsCurrent(root: string, name: string, o: { outDir: string; treeHash: string }): { current: boolean; reason: string } } =>
  createRequire(import.meta.url)(join(REPO_ROOT, "scripts", "build-child-entries.mjs"));
const isValid = (fx: Fixture): { current: boolean; reason: string } => script().childEntryIsCurrent(fx.tree, NAME, { outDir: fx.stored, treeHash: fx.hash });
const digest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The validated winner: the directory identity and payload digest a competing publisher must leave alone. */
function witness(fx: Fixture): { ino: number; dev: number; bundle: string } {
  const verdict = isValid(fx);
  assert.equal(verdict.current, true, `the completed winner validates (${verdict.reason})`);
  const st = statSync(fx.stored);
  return { ino: st.ino, dev: st.dev, bundle: digest(join(fx.stored, `${NAME}.mjs`)) };
}

function assertUnchanged(fx: Fixture, before: ReturnType<typeof witness>): void {
  const st = statSync(fx.stored);
  assert.equal(st.ino, before.ino, "the validated winner is the same directory (inode)");
  assert.equal(st.dev, before.dev);
  assert.equal(isValid(fx).current, true, "the winner still validates");
  assert.equal(digest(join(fx.stored, `${NAME}.mjs`)), before.bundle, "the winner's payload is current");
  assert.equal(before.bundle, digest(join(fx.payload, `${NAME}.mjs`)), "the payload is the build both publishers made");
  assert.deepEqual(readdirSync(fx.store), [fx.hash], "no temporary or displaced directory is left in the store");
}

/** Spoils the stored bundle by one byte, so its size is right and its digest is not. */
function spoilStored(fx: Fixture): void {
  cpSync(fx.payload, fx.stored, { recursive: true });
  const bundle = join(fx.stored, `${NAME}.mjs`);
  const bytes = readFileSync(bundle);
  bytes[0] = bytes[0] === 0x2f ? 0x2e : 0x2f;
  writeFileSync(bundle, bytes);
  assert.equal(isValid(fx).current, false, "positive control: the spoiled hash is invalid");
}

test("W1-T18054 criterion 1: a publisher that finds a completed winner at an absent hash leaves it in place", async (t) => {
  const fx = await fixture(t);
  assert.equal(existsSync(fx.stored), false, "the hash starts absent");
  const a = publisher(fx, "a", ["publish"]);
  const b = publisher(fx, "b", ["publish"]);
  await Promise.all([waiting(fx, "a", "publish"), waiting(fx, "b", "publish")]);
  release(fx, "a", "publish");
  assert.equal((await a.done).result?.kind, "built");
  const winner = witness(fx);
  release(fx, "b", "publish");
  const second = (await b.done).result;
  assert.notEqual(second?.kind, "failed", `the second publisher did not fail (${JSON.stringify(second)})`);
  assertUnchanged(fx, winner);
});

test("W1-T18054 criterion 1: two publishers racing to recover an invalid hash leave the first valid recovery in place", async (t) => {
  const fx = await fixture(t);
  spoilStored(fx);
  const a = publisher(fx, "a", ["publish"]);
  const b = publisher(fx, "b", ["publish"]);
  await Promise.all([waiting(fx, "a", "publish"), waiting(fx, "b", "publish")]);
  release(fx, "a", "publish");
  assert.equal((await a.done).result?.kind, "built");
  const winner = witness(fx);
  release(fx, "b", "publish");
  assert.notEqual((await b.done).result?.kind, "failed");
  assertUnchanged(fx, winner);
});

test("W1-T18054 criterion 1: a hash recovered by a peer between a publisher judging it invalid and moving it is put back", async (t) => {
  const fx = await fixture(t);
  spoilStored(fx);
  const slow = publisher(fx, "b", ["aside"]);
  await waiting(fx, "b", "aside");
  assert.equal(isValid(fx).current, false, "the slow publisher judged the hash invalid and is about to displace it");
  assert.equal((await publisher(fx, "a", []).done).result?.kind, "built");
  const winner = witness(fx);
  release(fx, "b", "aside");
  assert.notEqual((await slow.done).result?.kind, "failed");
  assertUnchanged(fx, winner);
});
