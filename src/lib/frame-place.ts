/**
 * The name of the file a profiled frame ran in. It stands alone because the daily CPU loop (cpu-waste.ts `countedBy`)
 * forgets a program's older days whenever the code that names its files changes.
 */
import { isBuiltin } from "node:module";

/** The folder this code was started from, as a URL: a profile names a source file in full when no bundle was built. */
const OWN_ROOT = new URL("../../", import.meta.url).href;
const REPO_FILE = /^(?:src|scripts|packages)(?:\/\w[\w.-]*)+\.[cm]?[jt]sx?$/;
const PACKAGE_FILE = /^(?:.*\/)?node_modules\/((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)\//;

/**
 * The public file a profiled frame ran in: a file of this repository, a package or a Node builtin; undefined for anything else.
 * The row's line number is left out, because it counts lines of the compiled file, not of the source.
 */
export function framePlace(frame: Record<string, unknown>): string | undefined {
  const full = typeof frame.url === "string" ? frame.url.split(/[?#]/, 1)[0]! : "";
  const url = full.startsWith(OWN_ROOT) ? full.slice(OWN_ROOT.length) : full;
  const file = typeof frame.module === "string" ? frame.module : url;
  if (url.length > 400 || file.length > 160) return undefined;
  // The package goes first: the comments of a package's own bundle can name its modules `src/…` too.
  const pkg = PACKAGE_FILE.exec(url)?.[1] ?? PACKAGE_FILE.exec(file)?.[1];
  if (pkg !== undefined) return `node_modules/${pkg}`;
  if (file.startsWith("node:")) return isBuiltin(file) ? file : file.startsWith("node:internal/") ? "node:internal" : undefined;
  return REPO_FILE.test(file) ? file : undefined;
}
