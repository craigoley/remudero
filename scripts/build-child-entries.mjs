#!/usr/bin/env node
// scripts/build-child-entries.mjs — W1-T7729. Decision record: docs/adr/0006-precompiled-daemon-child-entries.md.
//
// Bundles the declared daemon child entries with the esbuild that tsx already installs, so a child
// can run under plain `node` with no tsx loader and no path-keyed transform cache. Each bundle is
// written beside a manifest naming the SOURCE HASH it was built from. A consumer must compare that
// hash with the tree it is about to run in and fall back to tsx on any mismatch.
//
//   node scripts/build-child-entries.mjs [--root <dir>]          build; exit 1 loudly on any failure
//   node scripts/build-child-entries.mjs [--root <dir>] --check  exit 0 iff every bundle is current
//   node scripts/build-child-entries.mjs [--root <dir>] --hash   print the tree's source hash; build nothing
//   node scripts/build-child-entries.mjs [--root <dir>] --host-entries [--shared <dir>]  build the host watchdog's own copy
//     unless one is current, or take the copy another checkout with the same source left in the shared folder
//   node scripts/build-child-entries.mjs [--root <dir>] --out <d>  build into <d>, laid out as dist/child-entries
//
// W1-T8775: the check-proof spawn site in src/lib/plan-pr-emitter.ts runs a bundle through
// src/lib/child-entry-argv.ts when childEntryIsCurrent holds, and tsx otherwise.
// W1-T8776: src/lib/child-entry-store.ts runs `--hash` and `--out` in a child process to fill the shared
// store, and validates a stored build with this same childEntryIsCurrent (`outDir` = the stored directory).
import { createHash } from "node:crypto";
import {
  closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync,
  rmSync, statSync, writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

/** The child entries this build emits. `check-proof-main` is W1-T7728's narrow entry; W1-T8775 switches its spawn site. `run-child` is W1-T9082's (ADR 0007). */
export const CHILD_ENTRIES = Object.freeze([
  { name: "run-task", source: "src/run-task.ts" },
  { name: "check-proof-main", source: "src/check-proof-main.ts" },
  { name: "run-child", source: "src/run-child-main.ts" },
  // W1-T9117 (ADR 0008, "Serve"): the serve supervisor's own main, which deploy/serve-container.sh starts from this bundle
  // when it is current. Like a worker module, it is built where its source exists: a fixture tree holding only the
  // other entries builds them, and `--check` judges it only there.
  { name: "serve-supervisor-main", source: "src/lib/serve-supervisor-main.ts", whereSourceExists: true },
]);
/** The declared child entries a tree builds and checks: every one, less a `whereSourceExists` entry whose source it lacks. */
export const childEntriesOf = (root) => CHILD_ENTRIES.filter((entry) => !entry.whereSourceExists || existsSync(resolve(root, entry.source)));
/**
 * W1-T8777: the modules that start a worker thread from their own URL, each built as its own bundle so a bundled
 * parent can start it with no tsx loader. ADR 0006 decision 4 names the first four; `grep -rln "new Worker(" src`
 * is the live inventory of the rest. W1-T9722: the daemon's read-plane worker entry (src/lib/tick-read-worker.ts).
 */
export const WORKER_ENTRIES = Object.freeze([
  "src/lib/read-model-worker.ts", "src/lib/read-model-slow-lane.ts", "src/lib/status.ts", "src/lib/board-worker.ts",
  "src/lib/tick-read-worker.ts",
  // bundlemain: every other module that starts a worker from its own URL. A bundled main has no tsx loader, so each
  // needs its own bundle: the benchmark cohort cadence, the git credential socket threads, the config measurement, and
  // the console projection, repository telemetry and plan reload workers that serve-side views start.
  // test/worker/the-daemon-main-starts-from-its-bundle.test.ts keeps this list complete.
  "src/lib/benchmark-cohort.ts", "src/lib/secret-boundary.ts", "src/lib/config-gardener.ts", "src/lib/console-projection-worker.ts",
  "src/lib/repo-dashboard-route.ts", "src/lib/serve-plan-reload.ts",
  // W1-T13685: serve's analytics fold and checkpoint writer.
  "src/lib/analytics-route.ts",
  // W1-T13326: the merge-time ratchet judge's count, which the daemon's sweep and arm start per judgement.
  "src/lib/merged-ratchet-worker.ts",
  // W1-T13333: the daemon's ledger compaction pass.
  "src/lib/ledger-compact-worker.ts",
  // W1-T13692: serve's inbox build, which panel-graph.ts starts by inbox-view.ts's URL.
  "src/lib/inbox-view.ts",
]);
/** A worker module's bundle file name: `src/lib/board-worker.ts` → `worker-lib-board-worker.mjs`. */
export const workerBundleName = (module) => `worker-${module.replace(/^src\//, "").replace(/\.[cm]?[jt]sx?$/, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.mjs`;
/** Output directory, relative to the tree root. It lies under the gitignored `dist/`. */
export const OUT_DIR = "dist/child-entries";
/** W1-T17861: the host watchdog's own build, beside the daemon's, so a host build never touches a bundle a live daemon uses. */
export const HOST_OUT_DIR = "dist/host-entries";
/** What a host build in progress, or one that was killed, is named beside {@link HOST_OUT_DIR}. */
const HOST_STAGE_PREFIX = "host-entries-stage-";
export const MANIFEST_NAME = "manifest.json";
/**
 * Bump this when the bundling recipe changes: a bundle from an older recipe must stop matching. 3: the bundled flag and
 * worker bundles. 4: keepNames, so a bundled function's stack frame carries its source name, not esbuild's renaming.
 * 6: {@link STACK_MAP} runs first in every bundle.
 */
export const RECIPE_VERSION = 8;
/**
 * The packages a bundle loads from node_modules, because they start native code or find files beside themselves. OBSERVED
 * 2026-12-30: tsx was packed in, and esbuild through it, so every gate gardener pass ended with "__filename is not defined".
 */
export const INSTALLED_PACKAGES = Object.freeze(["@anthropic-ai/claude-agent-sdk", "@swc/core", "playwright", "tsx"]);
/** The manifest layout this file writes and the only one {@link childEntryIsCurrent} accepts (2: per-entry `sha256`). W1-T8777's
 *  `workers` list is additive: a manifest without one holds no worker bundle, and recipe 3 already retires older builds. */
export const MANIFEST_SCHEMA = 2;
/**
 * Inputs besides `src/` that change what a bundle contains. A missing file hashes as absent. This script is one:
 * src/lib/child-entry-argv.ts imports it, so a bundle carries its own copy of this validation.
 */
export const HASHED_ROOT_FILES = Object.freeze(["package-lock.json", "package.json", "scripts/build-child-entries.mjs", "tsconfig.json"]);

const SELF_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function loadEsbuild(root) {
  root = resolve(root);
  // Resolve esbuild from the tree being built, then from this script's own tree. tsx depends on
  // esbuild, so `npm ci` (dependencies only) always installs it.
  for (const base of [root, SELF_ROOT]) {
    try {
      return createRequire(join(base, "package.json"))("esbuild");
    } catch (err) {
      if (err?.code !== "MODULE_NOT_FOUND") throw err;
    }
  }
  throw new Error(`esbuild is not installed under ${root} or ${SELF_ROOT}; run npm ci first (tsx depends on it)`);
}

/** Every file under `dir`, sorted, each with whether it is a symlink (from readdir, so no lstat-then-read window). */
function listFiles(dir, out = []) {
  for (const ent of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const p = join(dir, ent.name);
    if (ent.isDirectory()) listFiles(p, out);
    else out.push({ path: p, symlink: ent.isSymbolicLink() });
  }
  return out;
}

/** A file's bytes, or null when it does not exist: one read, not an exists-then-read pair (js/file-system-race). */
function readIfPresent(path) {
  try {
    return readFileSync(path);
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
}

/** Read-only, never through a final symlink (ELOOP), and a FIFO's open returns at once instead of blocking. */
const READ_REGULAR_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Open `path` once and hand `use` the descriptor and its fstat, so the type check, the size and the bytes all
 * describe one open file and nothing re-resolves the path between check and read (js/file-system-race).
 * Throws `ELOOP` for a symlink and `ENOTREG` for anything that is not a regular file.
 */
function withRegularFile(path, use) {
  const fd = openSync(path, READ_REGULAR_FLAGS);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw Object.assign(new Error("not a regular file"), { code: "ENOTREG" });
    return use(fd, st);
  } finally {
    closeSync(fd);
  }
}

/**
 * The recipe `root`'s own copy of this script builds with. A daemon that started before a recipe bump also judges trees at
 * newer commits, whose build only their own script makes: on 2026-12-28 it refused each of those for the older number it had
 * loaded, so every review compiled all of src/ itself. The number is read as text and nothing of the tree is run. A tree
 * without the script, or without a readable number, has this file's own recipe.
 */
function recipeOf(root) {
  const text = readIfPresent(join(root, "scripts", "build-child-entries.mjs"))?.toString("utf8");
  const named = text === undefined ? null : /^export const RECIPE_VERSION = (\d{1,9});$/m.exec(text);
  return named ? Number(named[1]) : RECIPE_VERSION;
}

/**
 * The content hash a bundle is keyed to: every file under `<root>/src` (relative path and bytes),
 * the HASHED_ROOT_FILES, the recipe version and the esbuild version. Any edit, add, delete or
 * rename under src/ changes it. The absolute path of the tree does NOT enter it, so two worktrees
 * holding the same source share one hash. That absolute-path key is exactly what makes tsx's cache
 * miss in every fresh worktree.
 */
export function sourceHash(root, esbuildVersion = loadEsbuild(root).version, stats) {
  root = resolve(root);
  const h = createHash("sha256");
  const measured = (bytes) => {
    if (stats) stats.bytes_read += bytes === null ? 0 : Buffer.byteLength(bytes);
    return bytes;
  };
  h.update(`recipe:${recipeOf(root)}\0esbuild:${esbuildVersion}\0`);
  const srcDir = join(root, "src");
  if (!existsSync(srcDir)) throw new Error(`no src/ directory under ${root}`);
  for (const file of listFiles(srcDir)) {
    const rel = relative(root, file.path).split(sep).join("/");
    h.update(`file:${rel}\0`);
    const bytes = measured(file.symlink ? readlinkSync(file.path) : readFileSync(file.path));
    h.update(file.symlink ? `symlink:${bytes}` : bytes);
    h.update("\0");
  }
  for (const name of HASHED_ROOT_FILES) {
    h.update(`root:${name}\0`);
    h.update(measured(readIfPresent(join(root, name))) ?? "<absent>");
    h.update("\0");
  }
  return h.digest("hex");
}

const sourceHashes = new Map();

/** All content-hash inputs, by stat only. Root symlinks include their targets because sourceHash reads through them. */
function sourceSignature(root, version) {
  const describe = (path, follow) => {
    const st = (follow ? statSync : lstatSync)(path, { bigint: true });
    return [st.size, st.mtimeNs, st.ctimeNs, st.ino, st.dev, st.mode].map(String);
  };
  const files = listFiles(join(root, "src")).map((file) => [relative(root, file.path), describe(file.path, false)]);
  for (const name of HASHED_ROOT_FILES) {
    const path = join(root, name);
    try {
      files.push([name, describe(path, false), describe(path, true)]);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
      files.push([name, "<absent>"]);
    }
  }
  return JSON.stringify([recipeOf(root), version, files]);
}

/** One memo entry per root; a concurrent edit refuses the launch rather than caching a hash of a moving tree. */
export function memoizedSourceHash(root, stats, hash = sourceHash, { movingTree = "refuse" } = {}) {
  root = resolve(root);
  const version = loadEsbuild(root).version;
  const signature = sourceSignature(root, version);
  const cached = sourceHashes.get(root);
  if (cached?.signature === signature) {
    stats.reused++;
    return cached.hash;
  }
  sourceHashes.delete(root);
  const started = performance.now();
  stats.computed++;
  try {
    const value = hash(root, version, stats);
    if (sourceSignature(root, version) !== signature) {
      // A currency check answers what the uncached hash would (the bytes it read), so a metadata-only touch
      // mid-hash cannot turn a matching bundle into a validation-error; the moving tree is just not memoized.
      if (movingTree === "uncached") return value;
      throw new Error("source changed while hashing child entry");
    }
    sourceHashes.set(root, { signature, hash: value });
    return value;
  } finally {
    stats.ms += performance.now() - started;
  }
}

/** Check that a previously hashed tree still has the same inputs, without reading their contents again. */
export function sourceHashStillCurrent(root, hash) {
  root = resolve(root);
  const cached = sourceHashes.get(root);
  return cached?.hash === hash && cached.signature === sourceSignature(root, loadEsbuild(root).version);
}

/** Carry a compact source witness across the wrapper process without hashing the source contents twice. */
export function mainEntrySource(root) {
  root = resolve(root);
  const hash = memoizedSourceHash(root, { computed: 0, reused: 0, bytes_read: 0, ms: 0 });
  return { hash, signature: payloadDigest(sourceHashes.get(root).signature) };
}

/**
 * An esbuild plugin that keeps every module's own `import.meta.url`. A bundle otherwise collapses
 * all of them to the bundle's URL, and 40-odd src modules derive repo-root, script and worker paths
 * from it. Each module gets a module-scoped constant pointing at ITS OWN source file, located
 * relative to the bundle, so the bundle resolves paths inside the tree it sits in. The `define`
 * below binds `import.meta.url` to that constant lexically, so string literals are untouched.
 */
function moduleUrlPlugin(bundleDir) {
  return {
    name: "rmd-module-url",
    setup(build) {
      // src/ also holds .mjs modules (e.g. src/lib/reservation-chain.mjs), so JS gets the prelude too.
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/ }, (args) => {
        const rel = relative(bundleDir, args.path).split(sep).join("/");
        // On the module's first line, not a line of its own: a linked map then names each frame's real source line.
        const prelude = `const __rmd_module_url = new URL(${JSON.stringify(rel)}, __rmd_bundle_url).href; `;
        const ts = /\.[cm]?tsx?$/.test(args.path);
        const loader = args.path.endsWith("x") ? (ts ? "tsx" : "jsx") : ts ? "ts" : "js";
        let text = readFileSync(args.path, "utf8");
        // An installed package's own map names sources that it does not ship. The bundle's map names the package's file
        // instead, or a reader that opens every source, such as Node's coverage report, fails (W1-T18506).
        if (args.path.includes(`${sep}node_modules${sep}`)) text = text.replace(/\n\/\/# sourceMappingURL=\S*\s*$/, "\n");
        // A hashbang must stay the first line, so the prelude goes after it.
        const cut = text.startsWith("#!") ? text.indexOf("\n") + 1 || text.length : 0;
        return { contents: text.slice(0, cut) + prelude + text.slice(cut), loader };
      });
    },
  };
}

/** What every bundle runs before its own modules: the reader that maps its stacks without keeping the whole source map. */
const STACK_MAP = "src/lib/bundle-stack-map.ts";

/** Stands for an entry's own path in the banner its whole pass shares; each bundle's text gets its own path instead. */
const ENTRY_MARK = "@@rmd-entry@@";

function bundleBanner({ worker = false } = {}) {
  // W1-T8777: every bundle marks its isolate, so a module it holds can tell it has no tsx loader (bundledWorkerUrl).
  const marked = [
    'import { createRequire as __rmd_createRequire } from "node:module";',
    "const require = __rmd_createRequire(import.meta.url);",
    "const __rmd_bundle_url = import.meta.url;",
    "globalThis.__rmd_bundled = true;",
  ];
  // A worker keeps its parent's `process.argv`: a worker module's main-module guard must not see itself as the entry.
  if (worker) return marked.join("\n");
  // `process.argv[1]` is set to the SOURCE entry, so a main-module guard such as run-task.ts's
  // `fileURLToPath(import.meta.url) === process.argv[1]` holds exactly as it does under tsx.
  return [
    'import { fileURLToPath as __rmd_fileURLToPath } from "node:url";',
    ...marked,
    `process.argv[1] = __rmd_fileURLToPath(new URL(${JSON.stringify(ENTRY_MARK)}, __rmd_bundle_url));`,
  ].join("\n");
}

/** `text` with the entry's own path in its banner. The path stands on one line, so the source map needs no change. */
function withEntryPath(text, entryRel) {
  const mark = Buffer.from(JSON.stringify(ENTRY_MARK));
  const at = text.indexOf(mark);
  if (at < 0) throw new Error(`the bundle of ${entryRel} has no banner`);
  return Buffer.concat([text.subarray(0, at), Buffer.from(JSON.stringify(entryRel)), text.subarray(at + mark.length)]);
}

/** Where the compiler's own memory cleaner starts to work harder: what one build held when each bundle had its own pass.
 *  A target, never a stop. */
const COMPILER_MEMORY_TARGET = "1100MiB";

/** Runs `work` with the target set for a compiler process it starts. A value the caller already set stays. */
async function withCompilerMemoryTarget(work) {
  if (process.env.GOMEMLIMIT !== undefined) return work();
  process.env.GOMEMLIMIT = COMPILER_MEMORY_TARGET;
  try {
    return await work();
  } finally {
    delete process.env.GOMEMLIMIT;
  }
}

/** SHA-256 of a bundle's bytes: a source hash says what a bundle was built FROM, never what the file now holds. */
export const payloadDigest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

/**
 * Build every declared entry into `<root>/<outDir>` and write the manifest last. Throws on any failure.
 * W1-T8776: `layoutDir` (default `outDir`) is where the bundle will RUN from, and every bundle-relative path
 * is computed against it; `outDir` is only where the bytes land. The shared store builds into a private
 * directory laid out as `<root>/dist/child-entries`, so a copy materialized there resolves inside its tree.
 */
export async function buildChildEntries({ root = SELF_ROOT, entries = childEntriesOf(root), workers = WORKER_ENTRIES, outDir = OUT_DIR, layoutDir = outDir, packages } = {}) {
  root = resolve(root);
  const esbuild = loadEsbuild(root);
  const bundleDir = resolve(root, outDir);
  const layout = resolve(root, layoutDir);
  mkdirSync(bundleDir, { recursive: true });
  // Remove the old manifest first, so a failed rebuild leaves no manifest vouching for half-written bundles.
  rmSync(join(bundleDir, MANIFEST_NAME), { force: true });
  const hashBefore = sourceHash(root, esbuild.version);
  /**
   * One pass for all of `wanted`, so a module they share is parsed once, not once per bundle: 35 CPU seconds a build fell
   * to 17. Built in memory as if at the layout paths, then written where outDir says: the bytes never depend on outDir.
   */
  const bundleAll = async (wanted, worker) => {
    if (wanted.length === 0) return [];
    for (const { label, source } of wanted) {
      if (!existsSync(resolve(root, source))) throw new Error(`${label}: source ${source} does not exist under ${root}`);
    }
    const stackMap = resolve(root, STACK_MAP);
    const { outputFiles } = await esbuild.build({
      absWorkingDir: root,
      // A fixture tree without the module builds as before.
      inject: existsSync(stackMap) ? [stackMap] : [],
      entryPoints: wanted.map(({ source, bundle }) => ({ in: resolve(root, source), out: basename(bundle, ".mjs") })),
      outdir: layout,
      outExtension: { ".js": ".mjs" },
      write: false,
      bundle: true,
      platform: "node",
      format: "esm",
      external: [...INSTALLED_PACKAGES],
      ...(packages === undefined ? {} : { packages }),
      logLevel: "silent",
      banner: { js: bundleBanner({ worker }) },
      define: { "import.meta.url": "__rmd_module_url" },
      // esbuild renames a symbol that collides across the merged modules (`spawn` -> `spawn4`); keepNames restores each
      // function's own name, which V8 prints in a stack frame, so serve.memory names a bundled spawn site as tsx does.
      keepNames: true,
      // bundlemain (operator ruling 2026-10-19): a LINKED map beside each bundle, so a process started with
      // --enable-source-maps names its .ts frames; without sourcesContent, since a stack needs only the mappings.
      sourcemap: "linked",
      sourcesContent: false,
      plugins: [moduleUrlPlugin(layout)],
    });
    return wanted.map(({ label, source, bundle }) => {
      const contentsOf = (name) => outputFiles?.find((f) => f.path === join(layout, name))?.contents;
      const outfile = join(bundleDir, bundle);
      const output = contentsOf(bundle);
      const map = contentsOf(`${bundle}.map`);
      rmSync(outfile, { force: true });
      rmSync(`${outfile}.map`, { force: true });
      if (map) writeFileSync(`${outfile}.map`, map);
      if (output) {
        const text = Buffer.from(output.buffer, output.byteOffset, output.byteLength);
        writeFileSync(outfile, worker ? text : withEntryPath(text, relative(layout, resolve(root, source)).split(sep).join("/")));
      }
      const payload = readIfPresent(outfile) ?? Buffer.alloc(0);
      if (payload.length === 0) throw new Error(`${label}: esbuild reported success but wrote no bundle at ${outfile}`);
      return { bundle, bytes: payload.length, sha256: payloadDigest(payload) };
    });
  };
  // A tree that lacks a declared worker module (a fixture, a consumer checkout) builds the rest; the real tree holding
  // every one is a test's claim, and a bundled parent missing one refuses loudly at the start (bundledWorkerUrl).
  const present = workers.filter((declared) => existsSync(resolve(root, declared)));
  // Two passes, one after the other: all bundles in one would hold more than twice the compiler memory.
  const [entryFiles, workerFiles] = await withCompilerMemoryTarget(async () => [
    await bundleAll(entries.map(({ name, source }) => ({ label: `child entry ${name}`, source, bundle: `${name}.mjs` })), false),
    await bundleAll(present.map((module) => ({ label: `worker entry ${module}`, source: module, bundle: workerBundleName(module) })), true),
  ]);
  const built = entries.map(({ name, source }, i) => ({ name, source, ...entryFiles[i] }));
  const builtWorkers = present.map((module, i) => ({ module, ...workerFiles[i] }));
  const hashAfter = sourceHash(root, esbuild.version);
  if (hashAfter !== hashBefore) throw new Error("src/ changed while the child entries were being built; rerun the build");
  const manifest = { schema: MANIFEST_SCHEMA, sourceHash: hashBefore, recipe: RECIPE_VERSION, esbuild: esbuild.version, entries: built, workers: builtWorkers };
  writeAtomic(join(bundleDir, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

/** The manifest at `<root>/<outDir>`, or null when there is none or it cannot be parsed. */
export function readChildEntryManifest(root = SELF_ROOT, outDir = OUT_DIR) {
  const path = join(resolve(root, outDir), MANIFEST_NAME);
  try {
    // One non-blocking descriptor: a FIFO or device named manifest.json is refused, never read or waited on.
    return JSON.parse(withRegularFile(path, (fd) => readFileSync(fd, "utf8")));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    process.stderr.write(`build-child-entries: unreadable manifest at ${path}: ${err.message}\n`);
    return null;
  }
}

const ENTRY_NAME = /^[a-z0-9][a-z0-9-]*$/;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const notCurrent = (reason) => ({ current: false, reason });

/** A repo-relative source path: no absolute prefix, no empty, `.` or `..` segment, no backslash or NUL. */
const isSafeRelativePath = (p) =>
  typeof p === "string" && p.length > 0 && p.length < 256 && !isAbsolute(p) && !p.includes("\\") && !p.includes("\0") &&
  p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");

/**
 * Whether a bundle for `name` exists, is the file the manifest vouches for, AND was built from the source
 * now in `root`. Any doubt reads as not current, so a caller falls back to tsx: a bundle is never assumed
 * current, and this never throws. The checks run cheapest first. The bundle is opened once, non-blocking
 * and without following a symlink, and is read only after fstat says it is a regular file, so a FIFO or
 * device cannot block the caller.
 *
 * A matching digest is integrity, not authenticity: someone who can replace both the payload and the
 * manifest passes. The store is instance-owned, which is the boundary this relies on.
 */
export function childEntryIsCurrent(root, name, { outDir = OUT_DIR, treeHash, hashSource = currencySourceHash } = {}) {
  try {
    return judgeChildEntry(resolve(root), name, outDir, treeHash, hashSource);
  } catch (err) {
    return notCurrent(`validation-error: ${String(err?.code ?? err?.message ?? err).slice(0, 80)}`);
  }
}

/**
 * W1-T13969: the default `hashSource` of a currency check is {@link memoizedSourceHash}: a tree whose every input has the
 * stat (size, mtime, ctime, inode, device, mode) it had when last hashed answers with that hash and reads no source
 * file; any changed stat reruns {@link sourceHash}. MEASURED 2026-11-20: rehashing the whole tree on each check held
 * the daemon loop 115 s in a day (engine-tree's bundleIsCurrent and spawnRunChild's newestCurrentEngine).
 */
const currencyHashStats = { computed: 0, reused: 0, bytes_read: 0, ms: 0 };
const currencySourceHash = (root) => memoizedSourceHash(root, currencyHashStats, sourceHash, { movingTree: "uncached" });

/** `treeHash`, when given, is `sourceHash(root)` the caller already computed (W1-T8776: one hash per lookup, not per entry). */
function judgeChildEntry(root, name, outDir, treeHash, hashSource) {
  if (typeof name !== "string" || !ENTRY_NAME.test(name)) return notCurrent("entry-name-invalid");
  const read = validManifest(root, outDir);
  if (!read.manifest) return read;
  const { manifest } = read;
  const entry = manifest.entries.find((e) => e && typeof e === "object" && e.name === name);
  if (!entry) return notCurrent("entry-not-built");
  const declared = CHILD_ENTRIES.find((e) => e.name === name);
  if (!isSafeRelativePath(entry.source) || (declared && declared.source !== entry.source)) return notCurrent("entry-source-invalid");
  if (entry.bundle !== `${name}.mjs`) return notCurrent("bundle-name-invalid");
  return judgeBundleFile(root, outDir, manifest, entry, treeHash, true, hashSource);
}

/** A manifest that this build wrote, or why not: the checks every entry kind starts from. */
function validManifest(root, outDir) {
  const manifest = readChildEntryManifest(root, outDir);
  if (!manifest) return notCurrent("no-manifest");
  if (typeof manifest !== "object" || Array.isArray(manifest)) return notCurrent("manifest-invalid");
  // The tree's own recipe counts beside this file's; the source hash then says whether the build is that tree's.
  const supported = manifest.recipe === RECIPE_VERSION || manifest.recipe === recipeOf(root);
  if (manifest.schema !== MANIFEST_SCHEMA || !supported) return notCurrent("manifest-unsupported");
  if (!Array.isArray(manifest.entries) || !SHA256_HEX.test(String(manifest.sourceHash))) return notCurrent("manifest-invalid");
  return { manifest };
}

/** The bundle a manifest entry names: a regular file inside the output directory, of the size and digest recorded, built from `root`'s source when `verifySource`. */
function judgeBundleFile(root, outDir, manifest, entry, treeHash, verifySource, hashSource = sourceHash) {
  if (!Number.isSafeInteger(entry.bytes) || entry.bytes <= 0 || !SHA256_HEX.test(String(entry.sha256))) return notCurrent("entry-metadata-invalid");
  const dir = resolve(root, outDir);
  const bundle = join(dir, entry.bundle);
  let refusal;
  try {
    refusal = withRegularFile(bundle, (fd, st) => {
      if (realpathSync(bundle) !== join(realpathSync(dir), basename(bundle))) return notCurrent("bundle-path-escapes");
      if (st.size !== entry.bytes) return notCurrent("bundle-size-mismatch");
      if (payloadDigest(readFileSync(fd)) !== entry.sha256) return notCurrent("bundle-digest-mismatch");
      return null;
    });
  } catch (err) {
    if (err?.code === "ENOENT") return notCurrent("bundle-missing");
    if (err?.code === "ELOOP" || err?.code === "ENOTREG") return notCurrent("bundle-not-regular-file");
    throw err;
  }
  if (refusal) return refusal;
  if (!verifySource) return { current: true, reason: "bundle-intact", bundle };
  const now = treeHash ?? hashSource(root);
  if (manifest.sourceHash !== now) return { current: false, reason: "source-changed", built: manifest.sourceHash, now };
  return { current: true, reason: "source-hash-match", bundle };
}

/**
 * W1-T8777: whether `<root>`'s build holds a sound bundle for the worker module `module` (a src/ path, as WORKER_ENTRIES lists).
 * `verifySource: false` is for a process that already runs bundled from this build: its workers must come from
 * the same build whatever the tree now holds, so only the bundle's integrity is judged. Never throws.
 */
export function workerBundle(root, module, { outDir = OUT_DIR, treeHash, verifySource = true } = {}) {
  try {
    root = resolve(root);
    if (!isSafeRelativePath(module) || !module.startsWith("src/")) return notCurrent("worker-module-invalid");
    const read = validManifest(root, outDir);
    if (!read.manifest) return read;
    const { manifest } = read;
    if (!Array.isArray(manifest.workers)) return notCurrent("manifest-invalid");
    const entry = manifest.workers.find((w) => w && typeof w === "object" && w.module === module);
    if (!entry) return notCurrent("worker-not-built");
    if (entry.bundle !== workerBundleName(module)) return notCurrent("bundle-name-invalid");
    return judgeBundleFile(root, outDir, manifest, entry, treeHash, verifySource);
  } catch (err) {
    return notCurrent(`validation-error: ${String(err?.code ?? err?.message ?? err).slice(0, 80)}`);
  }
}

// ── bundlemain: the daemon's own main starts from the run-task bundle (operator ruling 2026-10-19) ─────────────────

/**
 * W1-T14921: the verbs each rmd-*-fleet-watchdog tick runs from the daemon tree's bin/rmd. Like `review`, they start only
 * from an existing current bundle: they never build one and never read or write a daemon boot attempt.
 */
const HOST_WATCHDOG_VERBS = Object.freeze(["host-alert", "live-edits", "progress-watchdog", "deploy-run"]);
/**
 * W1-T9117 (ADR 0008, "Serve"): the two serve mains. They are not `rmd` verbs: `serve-generation` is what the serve
 * supervisor asks of a slot before it forks a generation there (src/lib/serve-supervisor.ts `generationCommand`), and
 * `serve-supervisor` is what deploy/serve-container.sh asks of the image before it starts the supervisor. `rmd serve`
 * itself stays on tsx. Both use only an existing bundle, since a slot's build is made and verified when the slot is
 * prepared (src/lib/serve-slots.ts) and the image's at image build, but both keep a boot attempt: a bundled start that
 * never reaches ready (a generation) or its start (the supervisor) sends the next start of that source to tsx.
 */
export const SERVE_GENERATION_VERB = "serve-generation";
export const SERVE_SUPERVISOR_VERB = "serve-supervisor";
/** The child entry each bundled main starts from; a verb not named here starts from the run-task bundle. */
const MAIN_ENTRY_OF = Object.freeze({ [SERVE_SUPERVISOR_VERB]: "serve-supervisor-main" });
/** What settles each verb's boot attempt, for the demotion reason; the daemon's is its first tick. */
const SETTLED_AT = Object.freeze({ [SERVE_GENERATION_VERB]: "ready", [SERVE_SUPERVISOR_VERB]: "its start" });
/**
 * The verbs that act on one pull request or proposal and exit. W1-T18553: `approve` and `reframe` joined `review`, because
 * compiling every source file at the start took 0.5 GiB more than starting from the bundle.
 */
const ONE_SHOT_VERBS = Object.freeze(["review", "approve", "reframe"]);
/** The `rmd` verbs bin/rmd starts from the run-task bundle when it is current, and the two serve mains. */
export const BUNDLED_MAIN_VERBS = Object.freeze(["daemon", ...ONE_SHOT_VERBS, ...HOST_WATCHDOG_VERBS, SERVE_GENERATION_VERB, SERVE_SUPERVISOR_VERB]);
/** The verbs that use only an existing bundle and never build one. */
const EXISTING_BUNDLE_VERBS = new Set([...ONE_SHOT_VERBS, ...HOST_WATCHDOG_VERBS, SERVE_GENERATION_VERB, SERVE_SUPERVISOR_VERB]);
/** The verbs that never read or write a boot attempt (the review rule). */
const UNATTEMPTED_VERBS = new Set([...ONE_SHOT_VERBS, ...HOST_WATCHDOG_VERBS]);
/** Written beside the bundle before a bundled main starts; settled by that main's first tick (ADR 0006 extension). */
export const MAIN_ATTEMPT_NAME = "main-attempt.json";
/** Present beside the bundle: every bundled main starts on tsx instead (the per-tree off switch). */
export const MAIN_OFF_NAME = "main-entry.off";
/** The env var bin/rmd hands the started main, `<kind>:<reason>`, so its boot row names the choice. */
export const MAIN_ENTRY_ENV = "RMD_MAIN_ENTRY";

const tsx = (reason) => ({ kind: "tsx", reason });

/**
 * W1-T17861: build the run-task entry the host watchdog verbs start from, once per source, into {@link HOST_OUT_DIR}. The
 * daemon builds {@link OUT_DIR} only when it boots from this very tree, and the watchdog's tick moves the tree's code
 * between boots (core's daemon boots from a deploy slot and never builds here), so the verbs found no current bundle.
 * The build lands in a private stage and is renamed in whole; a killed build leaves only a stage nothing reads, and the
 * next build removes it. The caller holds the lock (deploy/install-host-units.sh's build_host_entries).
 *
 * W1-T17925: with `shared`, a folder of the host user's own, the seven checkouts of one host build one source once: the first
 * leaves its build there under its source hash, and the others copy it ({@link takeSharedEntries}).
 */
export async function buildHostEntries(root, { build = buildChildEntries, shared } = {}) {
  root = resolve(root);
  if (existsSync(join(root, OUT_DIR, MAIN_OFF_NAME))) return { built: false, reason: "switched-off" };
  if ((await mainEntry(root, HOST_WATCHDOG_VERBS[0])).kind === "bundle") return { built: false, reason: "current" };
  const target = join(root, HOST_OUT_DIR);
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true });
  const clearStages = () => {
    for (const name of readdirSync(parent)) {
      if (name.startsWith(HOST_STAGE_PREFIX)) rmSync(join(parent, name), { recursive: true, force: true });
    }
  };
  clearStages();
  const stage = join(parent, `${HOST_STAGE_PREFIX}${process.pid}`);
  const store = shared === undefined ? undefined : sharedStore(shared);
  let copied = false;
  try {
    copied = store !== undefined && takeSharedEntries(store, sourceHash(root), stage);
    if (!copied) {
      rmSync(stage, { recursive: true, force: true });
      await build({ root, entries: CHILD_ENTRIES.filter((entry) => entry.name === "run-task"), outDir: stage, layoutDir: HOST_OUT_DIR });
      if (store !== undefined) shareEntries(store, stage);
    }
    if (existsSync(target)) renameSync(target, `${stage}-old`);
    renameSync(stage, target);
  } finally {
    clearStages();
  }
  return copied ? { built: false, copied: true, reason: "same-source-shared" } : { built: true, reason: "source-changed" };
}

/** Beside a shared build's files: each file's sha256, the maps included, which the build's own manifest does not list. */
const SHARED_DIGESTS = "sha256.json";
/** Builds kept in the shared folder: a checkout with work in flight can sit a commit or two behind the others. */
const SHARED_KEPT = 3;

/**
 * The shared folder, made if absent, or undefined when it cannot be trusted: the host runs what is copied from it, so
 * it must be a real directory that belongs to this user and that nobody else can write to.
 */
function sharedStore(dir) {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (st.isDirectory() && st.uid === process.getuid?.() && (st.mode & 0o022) === 0) return resolve(dir);
    process.stderr.write(`build-child-entries: shared folder ${dir} is not this user's own; building here\n`);
  } catch (err) {
    process.stderr.write(`build-child-entries: shared folder ${dir} is unusable (${err?.code ?? err?.message}); building here\n`);
  }
  return undefined;
}

/**
 * Copy the shared build of `hash` into `stage`; false when there is none or any byte differs from what was shared. The
 * files are copied, never hard-linked: a container can write its own checkout, and must not reach another's through it.
 */
function takeSharedEntries(store, hash, stage) {
  const from = join(store, hash);
  try {
    const digests = JSON.parse(readFileSync(join(from, SHARED_DIGESTS), "utf8"));
    mkdirSync(stage, { recursive: true });
    for (const [name, digest] of Object.entries(digests)) {
      const bytes = readFileSync(join(from, basename(name)));
      if (payloadDigest(bytes) !== digest) throw new Error(`${name} is not the file that was shared`);
      writeFileSync(join(stage, basename(name)), bytes);
    }
    if (JSON.parse(readFileSync(join(stage, MANIFEST_NAME), "utf8")).sourceHash !== hash) throw new Error("built from another source");
    return true;
  } catch (err) {
    if (err?.code !== "ENOENT") process.stderr.write(`build-child-entries: shared build ${from} refused (${err?.message ?? err}); building here\n`);
    return false;
  }
}

/** Leave the build at `stage` for the other checkouts, swapped in whole, and drop the oldest. A failure costs only the sharing. */
function shareEntries(store, stage) {
  const next = join(store, `next-${process.pid}`);
  try {
    const { sourceHash: hash } = JSON.parse(readFileSync(join(stage, MANIFEST_NAME), "utf8"));
    if (!SHA256_HEX.test(String(hash))) throw new Error("the build names no source hash");
    mkdirSync(next, { mode: 0o700 });
    const digests = {};
    for (const name of readdirSync(stage)) {
      const bytes = readFileSync(join(stage, name));
      digests[name] = payloadDigest(bytes);
      writeFileSync(join(next, name), bytes);
    }
    writeFileSync(join(next, SHARED_DIGESTS), JSON.stringify(digests));
    rmSync(join(store, hash), { recursive: true, force: true });
    renameSync(next, join(store, hash));
    const age = (name) => statSync(join(store, name)).mtimeMs;
    const others = readdirSync(store).filter((name) => name !== hash && (SHA256_HEX.test(name) || name.startsWith("next-")));
    // The caller holds the shared lock, so any other `next-` folder is a killed build's.
    const old = others.filter((name) => SHA256_HEX.test(name)).sort((a, b) => age(b) - age(a)).slice(SHARED_KEPT - 1);
    for (const name of [...old, ...others.filter((name) => name.startsWith("next-"))]) rmSync(join(store, name), { recursive: true, force: true });
  } catch (err) {
    process.stderr.write(`build-child-entries: this build was not shared (${err?.message ?? err})\n`);
    rmSync(next, { recursive: true, force: true });
  }
}

/** The attempt marker beside the bundle, or null when there is none or it cannot be read as one. */
export function readMainAttempt(root, outDir = OUT_DIR) {
  try {
    const parsed = JSON.parse(readFileSync(join(resolve(root, outDir), MAIN_ATTEMPT_NAME), "utf8"));
    return parsed && typeof parsed === "object" && typeof parsed.sourceHash === "string" ? parsed : null;
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    return { sourceHash: "unreadable", settled: false, reason: String(err?.code ?? err?.message ?? err).slice(0, 80) };
  }
}

/** A bundled main reached its first tick: its source hash is proven to boot, and later boots of it stay bundled. */
export function settleMainAttempt(root, outDir = OUT_DIR, now = () => new Date().toISOString()) {
  const attempt = readMainAttempt(root, outDir);
  if (!attempt || attempt.settled === true || attempt.sourceHash === "unreadable") return false;
  writeAtomic(join(resolve(root, outDir), MAIN_ATTEMPT_NAME), `${JSON.stringify({ ...attempt, settled: true, settledAt: now() })}\n`);
  return true;
}

/**
 * Which entry `rmd <verb>` starts from in `root`: the run-task bundle under plain node when it is current for the tree
 * AND every declared worker bundle is current AND its linked map is beside it AND no bundled boot of this source has
 * failed before its first tick; tsx on any doubt, with the reason. The daemon builds a stale or missing build once,
 * then writes an attempt marker settled at its first tick ({@link settleMainAttempt}); an unsettled attempt demotes
 * its next boot. Reviews and the host watchdog verbs use only existing bundles and never read or write daemon boot
 * attempts. A watchdog verb that finds none there takes the host's own build ({@link buildHostEntries}), by the
 * same checks. The two serve mains ({@link SERVE_GENERATION_VERB}, {@link SERVE_SUPERVISOR_VERB}) use only existing
 * bundles and keep an attempt too, armed again at every bundled start. Never throws.
 */
export async function mainEntry(root, verb, opts = {}) {
  const choice = await entryIn(root, verb, opts);
  if (choice.kind === "bundle" || choice.reason === "switched-off" || opts.outDir !== undefined || !HOST_WATCHDOG_VERBS.includes(verb)) return choice;
  const host = await entryIn(root, verb, { ...opts, outDir: HOST_OUT_DIR });
  return host.kind === "bundle" ? host : choice;
}

async function entryIn(root, verb, { outDir = OUT_DIR, build = buildChildEntries, now = () => new Date().toISOString(), source } = {}) {
  try {
    root = resolve(root);
    if (!BUNDLED_MAIN_VERBS.includes(verb)) return tsx("verb-not-bundled");
    const dir = resolve(root, outDir);
    if (existsSync(join(dir, MAIN_OFF_NAME))) return tsx("switched-off");
    if (source !== undefined && (!SHA256_HEX.test(source?.hash) ||
      source.signature !== payloadDigest(sourceSignature(root, loadEsbuild(root).version)))) return tsx("source-signature-changed");
    const entryName = MAIN_ENTRY_OF[verb] ?? "run-task";
    let treeHash = source?.hash ?? sourceHash(root);
    let verdict = childEntryIsCurrent(root, entryName, { outDir, treeHash });
    let built = false;
    // A current bundle without its map (a build from before recipe 5's maps) is rebuilt too: source maps stay on.
    if (!verdict.current || !existsSync(`${verdict.bundle}.map`)) {
      if (EXISTING_BUNDLE_VERBS.has(verb)) return tsx(verdict.current ? "map-missing" : verdict.reason);
      try {
        await build({ root, outDir, layoutDir: outDir });
      } catch (err) {
        return tsx(`build-failed: ${String(err?.message ?? err).slice(0, 120)}`);
      }
      built = true;
      treeHash = sourceHash(root);
      verdict = childEntryIsCurrent(root, entryName, { outDir, treeHash });
      if (!verdict.current) return tsx(`stale-after-build: ${verdict.reason}`);
    }
    for (const module of WORKER_ENTRIES) {
      const worker = workerBundle(root, module, { outDir, treeHash });
      if (!worker.current) return tsx(`worker-not-bundled: ${module}: ${worker.reason}`);
    }
    if (!existsSync(`${verdict.bundle}.map`)) return tsx("map-missing");
    if (UNATTEMPTED_VERBS.has(verb)) return { kind: "bundle", reason: verdict.reason, bundle: verdict.bundle };
    const attempt = readMainAttempt(root, outDir);
    if (attempt && attempt.sourceHash === treeHash && attempt.settled !== true) {
      const attempted = attempt.verb ?? verb;
      return tsx(`demoted: a bundled ${attempted} boot of this source never reached ${SETTLED_AT[attempted] ?? "its first tick"}`);
    }
    // A serve start is judged each time: a source that reached ready once can still fail its next start in the same slot,
    // so its settled attempt is armed again. The daemon's stays settled for its source.
    if (!attempt || attempt.sourceHash !== treeHash || SETTLED_AT[verb] !== undefined) {
      writeAtomic(join(dir, MAIN_ATTEMPT_NAME), `${JSON.stringify({ sourceHash: treeHash, verb, settled: false, at: now() })}\n`);
    }
    return { kind: "bundle", reason: built ? "built-at-boot" : verdict.reason, bundle: verdict.bundle };
  } catch (err) {
    return tsx(`resolver-error: ${String(err?.code ?? err?.message ?? err).slice(0, 80)}`);
  }
}

async function main(argv) {
  const rootAt = argv.indexOf("--root");
  const root = rootAt >= 0 ? resolve(argv[rootAt + 1] ?? ".") : SELF_ROOT;
  if (argv.includes("--hash")) {
    try {
      process.stdout.write(`source hash ${sourceHash(root)}\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`CHILD-ENTRY HASH FAILED: ${err?.message ?? err}\n`);
      return 1;
    }
  }
  if (argv.includes("--host-entries")) {
    try {
      const sharedAt = argv.indexOf("--shared");
      const { built, copied, reason } = await buildHostEntries(root, { shared: sharedAt >= 0 ? argv[sharedAt + 1] : undefined });
      process.stdout.write(`host entries ${built ? "built" : copied ? "copied" : "not built"}: ${reason}\n`);
      return 0;
    } catch (err) {
      process.stderr.write(`HOST-ENTRY BUILD FAILED: ${err?.message ?? err}\n`);
      return 1;
    }
  }
  const mainAt = argv.indexOf("--main-entry");
  if (mainAt >= 0) {
    // bin/rmd reads one line, `<kind>\t<reason>\t<bundle>`, and execs the bundle only for kind `bundle`.
    const sourceAt = argv.indexOf("--main-entry-source");
    let source;
    if (sourceAt >= 0 && argv[sourceAt + 1]) {
      try { source = JSON.parse(argv[sourceAt + 1]); }
      catch (err) {
        process.stdout.write(`tsx\tinvalid-source-witness: ${String(err.message).replace(/[\t\n]/g, " ")}\t\n`);
        return 0;
      }
    }
    const choice = await mainEntry(root, argv[mainAt + 1] ?? "", { source });
    process.stdout.write(`${choice.kind}\t${choice.reason.replace(/[\t\n]/g, " ")}\t${choice.bundle ?? ""}\n`);
    return 0;
  }
  if (argv.includes("--check")) {
    const results = childEntriesOf(root).map((e) => ({ name: e.name, ...childEntryIsCurrent(root, e.name) }));
    for (const r of results) process.stdout.write(`${r.name}: ${r.current ? "current" : `STALE (${r.reason})`}\n`);
    return results.every((r) => r.current) ? 0 : 1;
  }
  try {
    const outAt = argv.indexOf("--out");
    const outDir = outAt >= 0 ? resolve(argv[outAt + 1] ?? ".") : OUT_DIR;
    const manifest = await buildChildEntries({ root, outDir, layoutDir: OUT_DIR });
    for (const e of manifest.entries) process.stdout.write(`built ${OUT_DIR}/${e.bundle} (${e.bytes} bytes) from ${e.source}\n`);
    for (const w of manifest.workers) process.stdout.write(`built ${OUT_DIR}/${w.bundle} (${w.bytes} bytes) from ${w.module} (worker)\n`);
    process.stdout.write(`source hash ${manifest.sourceHash}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`CHILD-ENTRY BUILD FAILED: ${err?.message ?? err}\n`);
    if (Array.isArray(err?.errors)) for (const e of err.errors.slice(0, 10)) process.stderr.write(`  ${e.location?.file ?? "?"}:${e.location?.line ?? "?"} ${e.text}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // No top-level await: src/lib/child-entry-argv.ts require()s this module, which a TLA module refuses.
  main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
