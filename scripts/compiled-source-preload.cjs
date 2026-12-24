"use strict";
// W1-T18484: lets tsx take a source file's compiled form from the folder this file sits in, instead of compiling it.
//
// tsx caches by absolute path in a private temporary folder, so every new checkout and every sandboxed proof compiled
// some 900 unchanged files again. An entry here is keyed by the source's content, the compiler's version and every
// option tsx passes, never by a path, so an unchanged file in any checkout finds the entry main's own file made.
//
// THIS FILE ONLY READS. scripts/fill-compiled-sources.mjs, run by the daemon from its own engine tree, is the one
// writer, and a proof sees the folder through a read-only bind. Any doubt (no tsx, no entry, an unreadable entry, a
// format other than ESM) compiles as tsx does today.
//
//   node --import <store>/preload.cjs --import tsx <file>
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { createRequire, registerHooks } = require("node:module");
const { extname, join } = require("node:path");
const { pathToFileURL } = require("node:url");

/** Stands for the source's own path inside a stored source map, which a reader replaces with the path it asked about. */
const PATH_MARK = "@@rmd-source@@";

function loadCompiler() {
  try {
    const fromCheckout = createRequire(join(process.cwd(), "package.json"));
    return fromCheckout(fromCheckout.resolve("esbuild", { paths: [fromCheckout.resolve("tsx")] }));
  } catch {
    return undefined; // Reason: a checkout without tsx has nothing to speed up; its own command says what is missing.
  }
}

/** The entry name for one transform, or undefined when it is not one this store holds. */
function entryKey(version, code, options) {
  if (options?.format !== "esm" || typeof options.sourcefile !== "string" || typeof code !== "string") return undefined;
  const { sourcefile, ...rest } = options;
  return createHash("sha256").update(JSON.stringify([version, rest, extname(sourcefile), code])).digest("hex");
}

const digest = (code, map) => createHash("sha256").update(JSON.stringify([code, map])).digest("hex");

/** An entry's text, or undefined when the result can't be shared: it warns, or it carries its own path outside the map. */
function encodeEntry(result, sourcefile) {
  const own = JSON.stringify(sourcefile);
  // A file of types only compiles to nothing, and its map names no source at all.
  if (result.warnings.length > 0 || result.code.includes(sourcefile) || result.map.split(own).length > 2) return undefined;
  const map = result.map.replace(own, () => JSON.stringify(PATH_MARK));
  return JSON.stringify({ code: result.code, map, sha256: digest(result.code, map) });
}

/** The stored transform with the reader's own path in its map, or undefined when the entry is absent or damaged. */
function readEntry(dir, key, sourcefile) {
  try {
    const { code, map, sha256 } = JSON.parse(readFileSync(join(dir, key), "utf8"));
    if (sha256 !== digest(code, map)) return undefined;
    return { code, map: map.replace(JSON.stringify(PATH_MARK), () => JSON.stringify(sourcefile)), warnings: [] };
  } catch {
    return undefined; // Reason: no entry and a damaged entry have one answer, the compile tsx does without this store.
  }
}

const compiler = loadCompiler();
/** The newest options tsx passed. The filler reads them, so it can never compile with settings tsx does not use. */
let lastOptions;

function stored(code, options) {
  lastOptions = options;
  const key = entryKey(compiler.version, code, options);
  return key === undefined ? undefined : readEntry(__dirname, key, options.sourcefile);
}

// tsx reaches the compiler through both `import` and `require`; these three names are all it uses.
exports.version = compiler?.version;
exports.transform = async (code, options) => stored(code, options) ?? compiler.transform(code, options);
exports.transformSync = (code, options) => stored(code, options) ?? compiler.transformSync(code, options);
exports.store = { compiler, encodeEntry, entryKey, lastOptions: () => lastOptions, readEntry };

if (compiler !== undefined) {
  const own = pathToFileURL(__filename).href;
  registerHooks({
    resolve: (specifier, context, next) => specifier === "esbuild" && /\/node_modules\/tsx\/dist\//.test(context.parentURL ?? "")
      ? { url: own, shortCircuit: true } : next(specifier, context),
  });
}
