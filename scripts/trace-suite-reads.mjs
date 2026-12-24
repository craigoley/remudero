// scripts/trace-suite-reads.mjs — W1-T18382: note which repository files each test file opens.
//
// The retro's pre-publish check loads this with `--require`. Node hands that flag to the process of each test file, so
// one line per test file is appended to RMD_SUITE_READS_FILE when that process ends. src/lib/retro-suite-reads.ts reads it.
// A file opened by a program the test starts is not seen here. Hosted CI runs every suite, and one it fails joins the list.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Two path segments name a read closely enough: `MASTER-PLAN.md`, `docs/ORIENTATION.md`, `plan/proposals.d`. */
function readRoot(repoRoot, path) {
  if (path instanceof URL && path.protocol === "file:") path = fileURLToPath(path);
  if (Buffer.isBuffer(path)) path = path.toString();
  if (typeof path !== "string" || path.length === 0) return undefined;
  const local = relative(repoRoot, resolve(path));
  if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return undefined;
  return local.split(sep, 2).join("/") || ".";
}

/** Wrap every way to open, list or look at a path. `seen` gets the roots that are not code or packages. */
export function traceSuiteReads(repoRoot, seen, api = fs) {
  const wrap = (target, name) => {
    const original = target[name];
    const traced = (path, ...args) => {
      const root = readRoot(repoRoot, path);
      // Looking at the checkout itself lists nothing; only reading the directory does.
      if (root !== undefined && !/^(node_modules|src|test|scripts)(\/|$)/.test(root) &&
          (root !== "." || /^(readdir|opendir)/.test(name))) seen.add(root);
      return original.call(target, path, ...args);
    };
    target[name] = Object.assign(traced, original);
    if (original.native) wrap(target[name], "native");
  };
  for (const name of ["readFile", "readdir", "stat", "lstat", "open", "opendir", "access", "realpath", "readlink", "copyFile", "cp"]) {
    wrap(api, name);
    wrap(api, `${name}Sync`);
    wrap(api.promises, name);
  }
  for (const name of ["exists", "existsSync", "createReadStream"]) wrap(api, name);
}

/** Trace this process when `env` asks for it, and append its line when `onExit` runs. */
export function traceThisProcess(env, entry, api = fs, onExit = (done) => { process.on("exit", done); }) {
  const { RMD_SUITE_READS_ROOT: root, RMD_SUITE_READS_FILE: file, NODE_TEST_CONTEXT: context } = env;
  // Only the process of one test file reports: the runner above it names the first file of the batch in its own argv.
  if (!root || !file || !context?.startsWith("child") || !entry) return;
  const seen = new Set();
  traceSuiteReads(root, seen, api);
  syncBuiltinESMExports();
  const suite = relative(root, resolve(entry)).split(sep).join("/");
  onExit(() => api.appendFileSync(file, `${JSON.stringify({ suite, reads: [...seen].sort() })}\n`));
}

traceThisProcess(process.env, process.argv[1]);
