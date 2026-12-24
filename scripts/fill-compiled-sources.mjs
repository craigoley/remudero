#!/usr/bin/env node
// W1-T18484: the one writer of the compiled-source store that scripts/compiled-source-preload.cjs reads.
//
//   node scripts/fill-compiled-sources.mjs --out <store>
//
// It compiles the tree THIS FILE sits in, never a tree named by an argument: the daemon runs it from an engine tree, a
// clean checkout of main under the state folder, so no pull request's code decides what an entry holds. A test file is
// left out: a proof runs one of them, and all 6,600 would outweigh everything the proofs share.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PRELOAD = join(ROOT, "scripts", "compiled-source-preload.cjs");
const FOLDERS = ["src", "scripts", "test", "packages"];
const ENTRY = /^[0-9a-f]{64}$/;
/** An entry main no longer has stays this long, for the open pull requests whose base still has that file. */
const KEEP_MS = 7 * 24 * 60 * 60 * 1000;

function sources(dir, found = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sources(path, found);
    else if (entry.isFile() && /\.[cm]?ts$/.test(entry.name) && !/\.(?:test|d)\.[cm]?ts$/.test(entry.name)) found.push(path);
  }
  return found;
}

function writeWhole(path, text) {
  const part = `${path}.part-${process.pid}`;
  writeFileSync(part, text, { mode: 0o644 });
  renameSync(part, path);
}

/** The options tsx passes for this tree, asked of tsx itself by loading one small module of the tree through it. */
async function compilerOptions(store) {
  process.env.TSX_DISABLE_CACHE = "1"; // tsx answering from its own cache would call no compiler and show no options
  const { tsImport } = await import("tsx/esm/api");
  await tsImport(pathToFileURL(join(ROOT, "src", "lib", "clock.ts")).href, import.meta.url);
  const options = store.lastOptions();
  if (options?.tsconfigRaw === undefined) throw new Error("tsx compiled no module of this tree through the preload");
  const { sourcefile: _own, ...rest } = options;
  if (process.env.NODE_V8_COVERAGE) rest.sourcesContent = false; // the one setting tsx changes for a coverage run; no proof is one
  return rest;
}

async function fill(out) {
  const { store } = createRequire(import.meta.url)(PRELOAD);
  if (store.compiler === undefined) throw new Error("tsx's compiler is not installed in this tree");
  mkdirSync(out, { recursive: true, mode: 0o755 });
  const options = await compilerOptions(store);
  const count = { compiled: 0, kept: 0, unshared: 0, dropped: 0 };
  const now = new Date();
  for (const path of FOLDERS.map((folder) => join(ROOT, folder)).filter((folder) => existsSync(folder)).flatMap((folder) => sources(folder))) {
    const code = readFileSync(path, "utf8");
    const key = store.entryKey(store.compiler.version, code, { ...options, sourcefile: path });
    const entry = join(out, key);
    if (store.readEntry(out, key, path) !== undefined) {
      utimesSync(entry, now, now);
      count.kept += 1;
      continue;
    }
    const text = store.encodeEntry(await store.compiler.transform(code, { ...options, sourcefile: path }), path);
    if (text === undefined) count.unshared += 1;
    else {
      writeWhole(entry, text);
      count.compiled += 1;
    }
  }
  for (const name of readdirSync(out)) {
    if (!ENTRY.test(name) && !name.includes(".part-")) continue;
    const path = join(out, name);
    if (now.getTime() - statSync(path).mtimeMs <= KEEP_MS) continue;
    rmSync(path, { force: true });
    count.dropped += 1;
  }
  // Last, so a store is used only once a whole pass has filled it.
  writeWhole(join(out, "preload.cjs"), readFileSync(PRELOAD, "utf8"));
  return count;
}

const [flag, out, ...extra] = process.argv.slice(2);
if (flag !== "--out" || !out || extra.length > 0) {
  console.error("usage: node scripts/fill-compiled-sources.mjs --out <store>");
  process.exitCode = 2;
} else {
  process.chdir(ROOT);
  console.log(JSON.stringify(await fill(resolve(out))));
}
