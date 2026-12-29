/**
 * test/setup/read-map.ts — W1-T6084: EACH TEST FILE RECORDS THE NON-CODE FILES IT READS.
 *
 * Which suites a change to `openapi/`, `deploy/` or a json file reaches was GUESSED from source text
 * (`enumeratesPopulation`, `sourceTextPathsRead` in scripts/diff-class.mjs) or answered with a full run.
 * This hook OBSERVES it: when `RMD_READ_MAP_DIR` is set, every fs read entry point below records the
 * repo-relative NON-CODE path it was handed, per test FILE, and the file's record is written at exit.
 * src/lib/affected-suites.ts merges the records into one read map and selects from it.
 *
 *   - A read of a file records the path (code files — `.ts`, `.mjs`, … — are the import graph's, not
 *     this map's). A directory LISTING records the directory, so a suite that walks a tree is a census
 *     reader of every file in it; `{ recursive: true }` records `dir/**`, because one call walks the
 *     whole subtree.
 *   - It is a NO-OP when `RMD_READ_MAP_DIR` is unset (one property read), in a worker thread, and in a
 *     process that is neither a `test/**.test.ts` suite nor a hooked child of one.
 *   - A patched function keeps EVERY own property of the original — `name`, `length`, and the
 *     `util.promisify.custom` symbol — so a promisified caller still gets the original's shape.
 *     Dropping that symbol is the falsifier: `promisify(fn)` would fall back to the callback
 *     convention and resolve the wrong shape for a function that defines its own.
 *   - A NODE CHILD the suite starts is credited to that suite (W1-T12536). {@link hookedLaunch} adds this file
 *     to the child's NODE_OPTIONS; the child writes one record of its own, and the suite merges it at flush.
 *     The preload is this file, not tmp-hygiene.ts: that one replaces HOME, PATH and the exit code, which
 *     would change what a child under test does. It runs under node's own type stripping, so keep this file
 *     free of repository imports and of syntax that has to be compiled.
 *   - Any other child leaves coverage UNKNOWN, not an empty reusable read set: one that is not node, that was
 *     given an environment without these variables, or that left no record.
 *     Child custom promisifiers are wrapped too while preserving their native output shape.
 */
import fs from "node:fs";
import childProcess from "node:child_process";
import { promisify } from "node:util";
import { devNull, tmpdir } from "node:os";
import { registerHooks, syncBuiltinESMExports } from "node:module";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import workerThreads, { isMainThread } from "node:worker_threads";

export const READ_RECORD_FORMAT = "rmd-read-record-v2";
export const READ_MAP_DIR_ENV = "RMD_READ_MAP_DIR";
export const READ_MAP_ROOT_ENV = "RMD_READ_MAP_ROOT";
/** Set only in a hooked child, which removes both as it starts: the suite its reads belong to, and its own record file. */
export const READ_MAP_PARENT_SUITE_ENV = "RMD_READ_MAP_PARENT_SUITE";
export const READ_MAP_CHILD_RECORD_ENV = "RMD_READ_MAP_CHILD_RECORD";

/** One test file's record: the non-code paths it read, and the directories it listed. */
export interface ReadRecord {
  format: typeof READ_RECORD_FORMAT;
  suite: string;
  reads: string[];
  listed: string[];
  /** Includes descendants whose file reads this process cannot observe. UNKNOWN is sticky. */
  unknownDescriptors: boolean;
}

/** A hooked child's record. `ppid` proves that the process its parent launched wrote it, not a descendant of that one. */
interface ChildReadRecord extends ReadRecord {
  ppid: number;
}

const CODE_FILE = /\.(?:ts|mts|cts|mjs|js|cjs)$/;
const SUITE = /^test\/.*\.test\.ts$/;

/** The path an fs call was handed, as a string: undefined for a file descriptor or a non-file URL. */
function pathOf(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (Buffer.isBuffer(raw)) return raw.toString("utf8");
  return raw instanceof URL && raw.protocol === "file:" ? fileURLToPath(raw) : undefined;
}

/** The repo-relative form of a path an fs call was handed, or undefined when it is not a repo path
 *  worth recording: a file descriptor, a non-file URL, anything outside `root`, node_modules, .git. */
export function repoRelative(raw: unknown, root: string, cwd: string = process.cwd()): string | undefined {
  const abs = pathOf(raw);
  if (abs === undefined || abs === "") return undefined;
  const rel = relative(root, resolve(cwd, abs)).split(sep).join("/");
  if (rel === "") return ".";
  if (rel === ".." || rel.startsWith("../") || isAbsolute(rel)) return undefined;
  if (/^(?:node_modules|\.git)(?:\/|$)/.test(rel)) return undefined;
  return rel;
}

export interface ReadRecorder {
  read(raw: unknown): void;
  list(raw: unknown, recursive?: boolean): void;
  unknown(): void;
  snapshot(): ReadRecord;
}

/** The accumulator behind the patched functions: sets, so a hot read costs one lookup. */
export function createReadRecorder(root: string, suite: string): ReadRecorder {
  const reads = new Set<string>();
  const listed = new Set<string>();
  let unknownDescriptors = false;
  return {
    read(raw) {
      const rel = repoRelative(raw, root);
      if (rel !== undefined && !CODE_FILE.test(rel)) reads.add(rel);
    },
    list(raw, recursive = false) {
      const rel = repoRelative(raw, root);
      if (rel !== undefined) listed.add(recursive ? `${rel === "." ? "" : `${rel}/`}**` : rel);
    },
    unknown: () => { unknownDescriptors = true; },
    snapshot: () => ({ format: READ_RECORD_FORMAT, suite, reads: [...reads].sort(), listed: [...listed].sort(), unknownDescriptors }),
  };
}

type AnyFn = (...args: unknown[]) => unknown;

/** `wrapper`, carrying every own property of `original` — string AND symbol keys — so the patched
 *  function is indistinguishable by identity properties (`util.promisify.custom` above all). */
export function preserveProperties<F extends AnyFn>(original: F, wrapper: F): F {
  for (const key of Reflect.ownKeys(original)) {
    Object.defineProperty(wrapper, key, Object.getOwnPropertyDescriptor(original, key)!);
  }
  return wrapper;
}

function recursiveOption(options: unknown): boolean {
  return typeof options === "object" && options !== null && (options as { recursive?: unknown }).recursive === true;
}

/** Entry points that READ a path, and those that LIST a directory, on `fs` and on `fs.promises`. */
const READERS = ["readFileSync", "readFile", "existsSync", "statSync", "stat", "lstatSync", "lstat", "accessSync", "access", "readlinkSync", "readlink", "realpathSync", "realpath", "openAsBlob"] as const;
const LISTERS = ["readdirSync", "readdir", "opendir", "opendirSync"] as const;
const PROMISE_READERS = ["readFile", "stat", "lstat", "access", "readlink", "realpath"] as const;
const PROMISE_LISTERS = ["readdir", "opendir"] as const;

type Patchable = Record<string, unknown>;

function patchTable(
  table: Patchable, names: readonly string[], onCall: (args: unknown[]) => void, undo: Array<() => void>,
): void {
  for (const name of names) {
    const original = table[name];
    if (typeof original !== "function") continue;
    const wrapper = preserveProperties(original as AnyFn, ((...args: unknown[]) => {
      onCall(args);
      return Reflect.apply(original, table, args);
    }) as AnyFn);
    table[name] = wrapper;
    undo.push(() => {
      table[name] = original;
    });
  }
}

/** Patches `target`'s read and listing entry points to feed `recorder`. Returns the undo. */
export function patchFsForReadMap(recorder: ReadRecorder, target: { promises?: unknown } = fs, handlePrototype?: object): () => void {
  const undo: Array<() => void> = [];
  const descriptors = new Map<number, { path: unknown; identity: string }>();
  const identity = (fd: number): string => {
    const stat = nativeFstat(fd, { bigint: true });
    return `${stat.dev}:${stat.ino}`;
  };
  const observe = (fn: () => void) => { try { fn(); } catch { recorder.unknown(); } };
  const read = (raw: unknown) => observe(() => {
    const fd = typeof raw === "number" ? raw : handlePrototype && raw !== null && typeof raw === "object" &&
      handlePrototype.isPrototypeOf(raw) ? (raw as { fd: number }).fd : undefined;
    if (fd === undefined) { recorder.read(raw); return; }
    const entry = descriptors.get(fd);
    if (!entry || entry.identity !== identity(fd)) { descriptors.delete(fd); recorder.unknown(); return; }
    recorder.read(entry.path);
  });
  const track = (fd: number, path: unknown) => observe(() => {
    if (descriptors.size >= 4096) { descriptors.clear(); recorder.unknown(); }
    descriptors.set(fd, { path, identity: identity(fd) });
  });
  const absolute = (raw: unknown) => typeof raw === "string" ? resolve(raw) : Buffer.isBuffer(raw) ? resolve(raw.toString("utf8")) : raw;
  const wrap = (table: Patchable, name: string, run: (original: AnyFn, receiver: unknown, args: unknown[]) => unknown) => {
    const original = table[name];
    if (typeof original !== "function") return;
    const wrapper = preserveProperties(original as AnyFn, function (this: unknown, ...args: unknown[]) {
      return run(original as AnyFn, this, args);
    });
    table[name] = wrapper;
    undo.push(() => { table[name] = original; });
  };
  const table = target as Patchable;
  wrap(table, "openSync", (original, receiver, args) => {
    const path = absolute(args[0]); read(path);
    const fd = Reflect.apply(original, receiver, args) as number; track(fd, path); return fd;
  });
  wrap(table, "open", (original, receiver, args) => {
    const path = absolute(args[0]); read(path);
    const callback = args.at(-1);
    if (typeof callback !== "function") return Reflect.apply(original, receiver, args);
    args[args.length - 1] = function (this: unknown, ...result: unknown[]) {
      if (result[0] == null && typeof result[1] === "number") track(result[1], path);
      return Reflect.apply(callback, this, result);
    };
    return Reflect.apply(original, receiver, args);
  });
  wrap(table, "closeSync", (original, receiver, args) => {
    const result = Reflect.apply(original, receiver, args); descriptors.delete(args[0] as number); return result;
  });
  wrap(table, "close", (original, receiver, args) => {
    // Forget before an asynchronous close: a failed close becomes conservative UNKNOWN, not a stale fd alias.
    descriptors.delete(args[0] as number); return Reflect.apply(original, receiver, args);
  });
  wrap(table, "createReadStream", (original, receiver, args) => {
    const options = args[1];
    let fd: number | undefined;
    let entry: { path: unknown; identity: string } | undefined;
    observe(() => {
      if (options !== null && typeof options === "object" && "fs" in options) recorder.unknown();
      if (options !== null && typeof options === "object" && "fd" in options) {
        const property = Object.getOwnPropertyDescriptor(options, "fd");
        if (!property || !Object.hasOwn(property, "value")) recorder.unknown();
        else if (property.value != null) {
          read(property.value);
          fd = typeof property.value === "number" ? property.value : property.value.fd;
          entry = descriptors.get(fd!);
        }
        else read(args[0]);
      } else read(args[0]);
    });
    const stream = Reflect.apply(original, receiver, args) as fs.ReadStream;
    stream.once("close", () => { if (fd !== undefined && descriptors.get(fd) === entry) descriptors.delete(fd); });
    return stream;
  });
  patchTable(table, ["read", "readSync", "readv", "readvSync", "fstat", "fstatSync"], args => read(args[0]), undo);
  const hooks = (readers: readonly string[], listers: readonly string[], table: Patchable) => {
    patchTable(table, readers, (args) => read(args[0]), undo);
    patchTable(table, listers, (args) => recorder.list(args[0], recursiveOption(args[1])), undo);
  };
  hooks(READERS, LISTERS, target as Patchable);
  if (typeof target.promises === "object" && target.promises !== null) {
    hooks(PROMISE_READERS, PROMISE_LISTERS, target.promises as Patchable);
    wrap(target.promises as Patchable, "open", (original, receiver, args) => {
      const path = absolute(args[0]); read(path);
      return (Reflect.apply(original, receiver, args) as Promise<{ fd: number; once: (event: string, fn: () => void) => void }>).then(handle => {
        const fd = handle.fd; track(fd, path); const entry = descriptors.get(fd);
        handle.once("close", () => { if (descriptors.get(fd) === entry) descriptors.delete(fd); });
        return handle;
      });
    });
  }
  if (handlePrototype) for (const name of ["read", "readv", "readFile", "stat", "readLines", "createReadStream", "readableWebStream"]) {
    wrap(handlePrototype as Patchable, name, (original, receiver, args) => { read(receiver); return Reflect.apply(original, receiver, args); });
  }
  else if (target === fs) recorder.unknown();
  return () => {
    for (const restore of undo.reverse()) restore();
  };
}

/** The suite a process is running: its entry file, when that is a `test/**.test.ts` under `root`. */
export function suiteOfEntry(entry: string | undefined, root: string): string | undefined {
  const rel = entry === undefined ? undefined : repoRelative(entry, root);
  return rel !== undefined && SUITE.test(rel) ? rel : undefined;
}

/** The record file one suite writes inside the records directory. */
export function recordFileName(suite: string): string {
  return `${suite.split("/").join("__")}.json`;
}

export interface ReadMapHandle {
  recorder: ReadRecorder;
  /** Writes the record (merged with one a retry of the same file already wrote) and returns its path. */
  flush(): string;
  restore(): void;
}

// Captured BEFORE any patch: the record write must never be recorded, nor can it recurse.
const writeFileSync = fs.writeFileSync;
const readFileSync = fs.readFileSync;
const mkdirSync = fs.mkdirSync;
const existsSync = fs.existsSync;
const nativeFstat = fs.fstatSync;
const nativeOpen = fs.promises.open;
const accessSync = fs.accessSync;
const mkdtempSync = fs.mkdtempSync;
const renameSync = fs.renameSync;
const rmSync = fs.rmSync;
const realpathSync = fs.realpathSync.native;
const NODE = process.execPath;

/** What a hooked child's NODE_OPTIONS starts with: this file, loaded before any preload the launch itself names. */
const PRELOAD_FLAG = `--import=${pathToFileURL(fileURLToPath(import.meta.url)).href}`;

/** The node options a hooked child may carry. Any other leaves it unhooked, so its suite stays UNKNOWN: `--require`,
 *  `--env-file` and `--snapshot-blob` read files before the hook loads, `--test` and `--watch` start processes of
 *  their own, `--permission` refuses the hook, and the flag that exposes node's internals reaches reads that no fs entry point sees. */
const FLAGS = new Set(["--enable-source-maps", "--no-warnings", "--trace-warnings", "--trace-uncaught", "--expose-gc",
  "--expose_gc", "--max-old-space-size", "--max-semi-space-size", "--stack-trace-limit", "--unhandled-rejections"]);
const VALUE_FLAGS = new Set(["--import", "--eval", "-e", "--print", "-p", "-pe", "--input-type", "--conditions", "-C", "--disable-warning"]);

/** Whether every node option in `argv`, up to the script or a `--`, is one the hook can observe under. */
export function hookableNodeOptions(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--" || arg === "-" || !arg.startsWith("-")) return true;
    const assigned = arg.startsWith("--") && arg.includes("=");
    const name = assigned ? arg.slice(0, arg.indexOf("=")) : arg;
    if (VALUE_FLAGS.has(name)) i += assigned ? 0 : 1;
    else if (!FLAGS.has(name)) return false;
  }
  return true;
}

/** Whether launching `file` runs this node binary itself: its path, or a bare `node` that `path` finds. A shim is not. */
function runsNode(file: unknown, path: string | undefined): boolean {
  if (typeof file !== "string") return false;
  if (isAbsolute(file)) return realpathSync(file) === realpathSync(NODE);
  if (file !== "node") return false;
  for (const dir of (path ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) return false;
    try {
      accessSync(join(dir, file), fs.constants.X_OK);
    } catch {
      continue; // Not in this directory: the launch looks in the next one too.
    }
    return realpathSync(join(dir, file)) === realpathSync(NODE);
  }
  return false;
}

/** The arguments that start this node child with the hook, writing to `record`; or undefined for a launch the hook cannot
 *  follow: a shell, another program, an option it cannot observe under, or an environment that is not this run's own. */
function hookedLaunch(api: string, args: readonly unknown[], opts: { dir: string; root: string; suite: string }, record: () => string): unknown[] | undefined {
  if (api === "exec" || api === "execSync") return undefined;
  const at = Array.isArray(args[1]) || (args[1] == null && args.length > 1) ? 2 : 1;
  const given = args[at];
  const absent = given === undefined || typeof given === "function";
  if (!absent && (given === null || typeof given !== "object")) return undefined;
  const options = (absent ? {} : { ...given }) as { env?: NodeJS.ProcessEnv; shell?: unknown; execPath?: string; execArgv?: readonly string[] };
  const env: NodeJS.ProcessEnv = {};
  // for-in, as child_process itself copies an environment: inherited keys reach the child too.
  const source = options.env ?? process.env;
  for (const key in source) env[key] = source[key];
  if (env[READ_MAP_DIR_ENV] !== opts.dir || (env[READ_MAP_ROOT_ENV] ?? opts.root) !== opts.root) return undefined;
  const fork = api === "fork";
  if (!fork && options.shell) return undefined;
  const argv = fork ? options.execArgv ?? process.execArgv : Array.isArray(args[1]) ? args[1] : [];
  const inherited = env.NODE_OPTIONS;
  if (!runsNode(fork ? options.execPath ?? NODE : args[0], env.PATH) || !hookableNodeOptions(argv.map(String))) return undefined;
  if (inherited !== undefined && (/["\\]/.test(inherited) || !hookableNodeOptions(inherited.split(/\s+/).filter(Boolean)))) return undefined;
  options.env = {
    ...env, [READ_MAP_ROOT_ENV]: opts.root, [READ_MAP_PARENT_SUITE_ENV]: opts.suite, [READ_MAP_CHILD_RECORD_ENV]: record(),
    NODE_OPTIONS: inherited === undefined ? PRELOAD_FLAG : `${PRELOAD_FLAG} ${inherited}`,
  };
  const out = [...args];
  out.splice(at, typeof given === "function" ? 0 : 1, options);
  return out;
}

/** The record the child launched with `file` wrote for `suite`, or undefined when it left none this process can credit. */
function childRecord(file: string, suite: string): ReadRecord | undefined {
  let value: Partial<ChildReadRecord> | null;
  try {
    value = JSON.parse(readFileSync(file, "utf8")) as Partial<ChildReadRecord> | null;
  } catch {
    return undefined; // Killed, still running, or never loaded the hook: the caller answers UNKNOWN for each.
  }
  const paths = (list: unknown) => Array.isArray(list) && list.every((path) => typeof path === "string");
  return value?.format === READ_RECORD_FORMAT && value.suite === suite && value.ppid === process.pid && paths(value.reads) &&
    paths(value.listed) && typeof value.unknownDescriptors === "boolean" ? value as ReadRecord : undefined;
}

/** The recorder of a child process. Its suite was UNKNOWN before children were credited, so it also credits a path that
 *  reaches the repository through a symlink, and answers UNKNOWN where a path cannot be judged. */
function childRecorder(recorder: ReadRecorder, root: string): ReadRecorder {
  const realRoot = realpathSync(root);
  const both = (raw: unknown, credit: (path: unknown) => void) => {
    try {
      credit(raw);
      const path = pathOf(raw);
      if (path === undefined || path === "") return;
      // A missing file still names a path: resolve the links of the nearest directory that exists.
      let found = resolve(path);
      let missing = "";
      for (; !existsSync(found); found = dirname(found)) missing = join(basename(found), missing);
      const inside = relative(realRoot, join(realpathSync(found), missing));
      if (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)) credit(join(root, inside));
    } catch {
      recorder.unknown(); // A removed working directory or an unreadable link: the read happened, and names no path here.
    }
  };
  return {
    ...recorder,
    read: (raw) => both(raw, (path) => recorder.read(path)),
    list: (raw, recursive) => both(raw, (path) => recorder.list(path, recursive)),
  };
}

/** esbuild's own worker thread, which tsx uses for every module it has not cached. A `transform` is handed its source
 *  and reads no file; any other command (`build`) may read the tree. */
const ESBUILD = /[\\/]node_modules[\\/]esbuild[\\/]lib[\\/]main\.js$/;

/** What a child reads past the entry points {@link patchFsForReadMap} covers. A worker thread's reads and a glob's walk
 *  are not observed, so each is UNKNOWN. Modules are seen as they load: tsx reads a JSON module on its own thread,
 *  and node reads the package.json files above a module without calling fs. */
function patchChildOnlyReads(recorder: ReadRecorder, undo: Array<() => void>): void {
  for (const table of [fs, fs.promises] as unknown as Patchable[]) {
    patchTable(table, ["exists", "copyFile", "copyFileSync", "watch", "watchFile"], (args) => recorder.read(args[0]), undo);
    patchTable(table, ["cp", "cpSync"], (args) => { recorder.read(args[0]); recorder.list(args[0], true); }, undo);
    patchTable(table, ["glob", "globSync"], () => recorder.unknown(), undo);
  }
  const { Worker } = workerThreads;
  workerThreads.Worker = new Proxy(Worker, {
    construct(target, args, newTarget) {
      const worker = Reflect.construct(target, args, newTarget) as workerThreads.Worker;
      if (typeof args[0] !== "string" || !ESBUILD.test(args[0])) recorder.unknown();
      else {
        const post = worker.postMessage;
        worker.postMessage = function (this: unknown, ...sent: unknown[]) {
          if ((sent[0] as { command?: unknown } | undefined)?.command !== "transform") recorder.unknown();
          return Reflect.apply(post, this, sent) as void;
        };
      }
      return worker;
    },
  });
  undo.push(() => { workerThreads.Worker = Worker; });
  const scopes = new Set<string>();
  const scope = (from: string) => {
    for (let dir = from; !scopes.has(dir); dir = dirname(dir)) {
      scopes.add(dir);
      recorder.read(join(dir, "package.json"));
    }
  };
  scope(process.cwd());
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      if (url.startsWith("file:")) {
        const path = fileURLToPath(url);
        recorder.read(path);
        scope(dirname(path));
      }
      return nextLoad(url, context);
    },
  });
  undo.push(() => hooks.deregister());
}

/** Installs the hook for `suite`, recording into `dir`, or into `childRecord` in a child process of that suite. */
export async function installReadMap(opts: { dir: string; root: string; suite: string; target?: { promises?: unknown }; childRecord?: string }): Promise<ReadMapHandle> {
  const own = createReadRecorder(opts.root, opts.suite);
  const recorder = opts.childRecord === undefined ? own : childRecorder(own, opts.root);
  let handlePrototype: object | undefined;
  if (opts.target === undefined || opts.target === fs) {
    const probe = await nativeOpen(devNull, "r");
    try { handlePrototype = Object.getPrototypeOf(probe) as object; } finally { await probe.close(); }
  }
  const restoreFs = patchFsForReadMap(recorder, opts.target, handlePrototype);
  const childUndo: Array<() => void> = [];
  const realFs = opts.target === undefined || opts.target === fs;
  // Records of hooked children not merged yet. A child shares its parent's directory; the suite makes and removes it.
  const pending: string[] = [];
  const merged = { reads: new Set<string>(), listed: new Set<string>() };
  const temp = tmpdir();
  let childDir = opts.childRecord === undefined ? undefined : dirname(opts.childRecord);
  let launched = 0;
  const nextRecord = () => {
    childDir ??= mkdtempSync(join(temp, `rmd-test-read-map-children-${process.pid}-`));
    launched += 1;
    return join(childDir, `${process.pid}-${launched}.json`);
  };
  const settleChildren = () => {
    for (const path of pending.splice(0)) {
      const child = childRecord(path, opts.suite);
      if (child === undefined || child.unknownDescriptors) recorder.unknown();
      for (const read of child?.reads ?? []) merged.reads.add(read);
      for (const list of child?.listed ?? []) merged.listed.add(list);
    }
    if (opts.childRecord === undefined && childDir !== undefined) {
      rmSync(childDir, { recursive: true, force: true });
      childDir = undefined;
    }
  };
  if (realFs) {
    // Observing a launch does not observe its reads. Only a record the child itself wrote does; every other
    // launch is UNKNOWN. Never infer what an executable is going to read.
    let launching = 0;
    const table = childProcess as unknown as Patchable;
    for (const name of ["exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork"]) {
      const original = table[name];
      if (typeof original !== "function") { recorder.unknown(); continue; }
      const marked = (fn: AnyFn): AnyFn => function (this: unknown, ...args: unknown[]) {
        let hooked: unknown[] | undefined;
        try {
          hooked = hookedLaunch(name, args, opts, () => {
            const record = nextRecord();
            pending.push(record);
            return record;
          });
        } catch {
          hooked = undefined; // An unresolvable program or no temp directory: launch it as given, UNKNOWN.
        }
        if (hooked === undefined) recorder.unknown();
        launching += 1;
        try {
          return Reflect.apply(fn, this, hooked ?? args);
        } finally {
          launching -= 1;
        }
      };
      const wrapper = marked(original as AnyFn);
      // Node's custom promisifier closes over the native function, bypassing a plain API wrapper.
      // Preserve its flags and output shape, but wrap its call too; identity cannot stay native.
      for (const key of Reflect.ownKeys(original)) {
        const property = Object.getOwnPropertyDescriptor(original, key)!;
        // Define a native non-configurable custom descriptor only ONCE on the new function.
        if (key === promisify.custom && typeof property.value === "function") property.value =
          preserveProperties(property.value as AnyFn, marked(property.value as AnyFn));
        Object.defineProperty(wrapper, key, property);
      }
      table[name] = wrapper;
      childUndo.push(() => { table[name] = original; });
    }
    // node:test's own runner reaches past the patched entry points to this method.
    const prototype = childProcess.ChildProcess.prototype as unknown as Patchable;
    const spawn = prototype.spawn as AnyFn;
    prototype.spawn = preserveProperties(spawn, function (this: unknown, ...args: unknown[]) {
      if (launching === 0) recorder.unknown();
      return Reflect.apply(spawn, this, args);
    });
    childUndo.push(() => { prototype.spawn = spawn; });
    if (opts.childRecord !== undefined) patchChildOnlyReads(recorder, childUndo);
    syncBuiltinESMExports();
  }
  const ppid = process.ppid;
  const file = opts.childRecord ?? join(opts.dir, recordFileName(opts.suite));
  return {
    recorder,
    restore: () => {
      for (const restore of childUndo.reverse()) restore();
      restoreFs();
      if (realFs) syncBuiltinESMExports();
    },
    flush() {
      settleChildren();
      const seen = recorder.snapshot();
      const own: ReadRecord = {
        ...seen,
        reads: [...new Set([...seen.reads, ...merged.reads])].sort(),
        listed: [...new Set([...seen.listed, ...merged.listed])].sort(),
      };
      if (opts.childRecord !== undefined) {
        // Renamed into place, so a parent never reads half a record. The directory is the suite's to make: gone means
        // the suite has already answered.
        writeFileSync(`${file}.part`, JSON.stringify({ ...own, ppid } satisfies ChildReadRecord));
        renameSync(`${file}.part`, file);
        return file;
      }
      let union = own;
      if (existsSync(file)) {
        // A retry pass re-runs the same file in a fresh process: keep what the first pass saw too.
        const before = JSON.parse(readFileSync(file, "utf8")) as Partial<ReadRecord>;
        union = {
          ...own,
          reads: [...new Set([...(before.reads ?? []), ...own.reads])].sort(),
          listed: [...new Set([...(before.listed ?? []), ...own.listed])].sort(),
          unknownDescriptors: own.unknownDescriptors || before.format !== READ_RECORD_FORMAT || before.unknownDescriptors !== false,
        };
      }
      mkdirSync(opts.dir, { recursive: true });
      writeFileSync(file, `${JSON.stringify(union)}\n`);
      return file;
    },
  };
}

const CHILD_HANDLE = Symbol.for("remudero.read-map.child-handle");
const processState = globalThis as { [CHILD_HANDLE]?: ReadMapHandle };

/** The child half of {@link hookedLaunch}. The variables it added are removed first, so the program under test sees the
 *  environment its caller passed, and a grandchild started past the hook cannot write this child's record. */
async function installInChild(env: NodeJS.ProcessEnv, dir: string, root: string): Promise<ReadMapHandle | undefined> {
  const { [READ_MAP_PARENT_SUITE_ENV]: suite, [READ_MAP_CHILD_RECORD_ENV]: record, NODE_OPTIONS: options } = env;
  delete env[READ_MAP_PARENT_SUITE_ENV];
  delete env[READ_MAP_CHILD_RECORD_ENV];
  if (options === PRELOAD_FLAG) delete env.NODE_OPTIONS;
  else if (options?.startsWith(`${PRELOAD_FLAG} `)) env.NODE_OPTIONS = options.slice(PRELOAD_FLAG.length + 1);
  if (suite === undefined || record === undefined) return undefined;
  const handle = await installReadMap({ dir, root, suite, childRecord: record });
  processState[CHILD_HANDLE] = handle;
  // Wrapping emit, not adding a listener: the record is written after every "exit" listener has done its own reads.
  const emit = process.emit as AnyFn;
  process.emit = function (this: unknown, ...args: unknown[]) {
    const result = Reflect.apply(emit, this, args);
    if (args[0] === "exit") {
      try {
        handle.flush();
      } catch {
        // No record leaves the suite UNKNOWN. The child's own output and exit code must not change.
      }
    }
    return result;
  } as typeof process.emit;
  return handle;
}

/** The preload's entry: a no-op unless `RMD_READ_MAP_DIR` is set, this is the main thread, and the process is a test
 *  suite or a hooked child of one. Flushes the record at process exit. */
export async function installReadMapFromEnv(env: NodeJS.ProcessEnv = process.env, entry: string | undefined = process.argv[1]): Promise<ReadMapHandle | undefined> {
  const dir = env[READ_MAP_DIR_ENV];
  if (dir === undefined || dir === "" || !isMainThread) return undefined;
  const root = env[READ_MAP_ROOT_ENV] ?? process.cwd();
  if (env[READ_MAP_CHILD_RECORD_ENV] !== undefined) return installInChild(env, dir, root);
  // A hooked child that also loads the suite preload, a test file run as a child: its reads are already credited.
  if (processState[CHILD_HANDLE] !== undefined) return processState[CHILD_HANDLE];
  const suite = suiteOfEntry(entry, root);
  if (suite === undefined) return undefined;
  const handle = await installReadMap({ dir, root, suite });
  process.on("exit", () => {
    handle.restore();
    handle.flush();
  });
  return handle;
}

// Only a hooked child starts with this variable set, and it loads this file as its preload.
if (process.env[READ_MAP_CHILD_RECORD_ENV] !== undefined) {
  try {
    await installReadMapFromEnv();
  } catch {
    // The child runs as it would have without the hook, and its missing record leaves the suite UNKNOWN.
  }
}
