/**
 * lib/install-hash.ts — the shared change-detector over `package.json` +
 * `package-lock.json`, extracted from `src/run-task.ts` so both freshness paths
 * consume the SAME primitive.
 *
 * W1-T151 (installFreshness): moved out of run-task.ts to make the same hash
 * available to `src/lib/worker.ts`'s W1-T2777 comparison at
 * {@link linkWorktreeNodeModules} without pulling worker.ts into the run-task
 * import graph. The `src/lib/*` → `src/run-task.ts` direction is the wrong one
 * (worker.ts is imported by run-task.ts, not vice versa), and duplicating this
 * function into worker.ts would create two independent hashes on the same
 * inputs — the exact class of drift silently-worse than sharing truth.
 *
 * `run-task.ts` re-exports the two symbols so every existing caller keeps its
 * import path unchanged; no test needs an import rewrite for the move alone.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * W1-T151 INSTALL FRESHNESS: sha256 of `package.json` + `package-lock.json` content
 * (order-stable, null-separated) — a workspaces field added to `package.json` with no
 * `package-lock.json` change (or vice versa) still moves this hash, so the fixture task
 * exists for ("the workspace conversion that broke operator builds while CI stayed
 * green") is caught either way. A missing file hashes as empty content rather than
 * throwing — deterministic either way, never a crash on a repo with no lockfile yet.
 * This is a change-detector, not a security digest — collision resistance beyond
 * "npm's own two source files changed" is not the property being relied on.
 *
 * W1-T17911: a pnpm checkout's `pnpm-lock.yaml`, `pnpm-workspace.yaml` and `.npmrc` join the hash, so a changed
 * pnpm lockfile gets its own tree. A checkout without a `pnpm-lock.yaml` hashes exactly as before.
 */
export function hashInstallInputs(
  repoDir: string,
  deps: { readFile?: (p: string) => string; exists?: (p: string) => boolean } = {},
): string {
  const readFile = deps.readFile ?? ((p: string) => {
    try {
      return readFileSync(p, "utf8");
    } catch {
      // Missing/unreadable file hashes as empty content — the function's contract
      // says "deterministic either way, never a crash on a repo with no lockfile yet".
      return "";
    }
  });
  const pkg = readFile(join(repoDir, "package.json"));
  const lock = readFile(join(repoDir, "package-lock.json"));
  const hash = createHash("sha256").update(pkg).update("\0").update(lock);
  if ((deps.exists ?? existsSync)(join(repoDir, "pnpm-lock.yaml"))) {
    for (const name of ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".npmrc"]) hash.update(`\0${name}\0`).update(readFile(join(repoDir, name)));
  }
  return hash.digest("hex");
}

/** The scripts npm runs by itself during an install (npm 11, `npm help scripts`, "npm ci" and "npm install"). */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepublish", "preprepare", "prepare", "postprepare", "dependencies"];

/**
 * W1-T19328: {@link hashInstallInputs} with the scripts left out that an install never runs, so a changed command line for a
 * test names the same install. Only a package.json that defines none of {@link INSTALL_SCRIPTS} has its scripts left out: one
 * that does may start any other script from it. Every other field counts, and a file that does not parse counts whole.
 */
export function hashInstallEffect(repoDir: string): string {
  return hashInstallInputs(repoDir, { readFile: (path) => {
    if (!existsSync(path)) return "";
    const text = readFileSync(path, "utf8");
    if (!path.endsWith("package.json")) return text;
    try {
      const { scripts, ...rest } = JSON.parse(text) as { scripts?: Record<string, unknown> };
      return Object.keys(scripts ?? {}).some((name) => INSTALL_SCRIPTS.includes(name)) ? text : JSON.stringify(rest);
    } catch {
      return text; // Reason: npm will say what is wrong with it; until then any change to it means another install.
    }
  } });
}

/** Where the last-successful-install hash is persisted — inside `node_modules` itself
 * (never committed, and naturally invalidated if `node_modules` is ever wiped wholesale). */
export function installHashMarkerPath(repoDir: string): string {
  return join(repoDir, "node_modules", ".rmd-install-hash");
}

type LockedPackages = Record<string, { version?: string; integrity?: string; optional?: boolean; devOptional?: boolean; peer?: boolean; link?: boolean; resolved?: string } | undefined>;
const lockedPackages = (path: string): LockedPackages => (JSON.parse(readFileSync(path, "utf8")) as { packages?: LockedPackages }).packages ?? {};

/**
 * W1-T18437: the first package under `root`'s `node_modules` whose installed version is not the one `root`'s own lock file asks for,
 * read from the lock npm keeps inside the install. A tree that links a shared install can fall behind or run ahead of it: on
 * 2026-12-23 review trees and an engine tree met the other side of a TypeScript upgrade and every child died at import. Versions
 * and not the marker hash, because a changed script in package.json changes no package. A tree or an install without a lock file
 * is not judged; a lock file that does not parse throws.
 */
export function foreignPackage(root: string): string | undefined {
  const wantedPath = join(root, "package-lock.json");
  const installedPath = join(root, "node_modules", ".package-lock.json");
  if (!existsSync(wantedPath) || !existsSync(installedPath)) return undefined;
  const installed = lockedPackages(installedPath);
  for (const [path, wanted] of Object.entries(lockedPackages(wantedPath))) {
    if (!path.startsWith("node_modules/") || !wanted || wanted.link) continue;
    const present = installed[path];
    if (present === undefined && (wanted.optional || wanted.devOptional || wanted.peer)) continue; // npm leaves these out by platform
    if (present?.version !== wanted.version) {
      return `${path.slice("node_modules/".length)} is ${present?.version ?? "missing"} and the lock file asks for ${wanted.version}`;
    }
  }
  return undefined;
}

/** The install-input hash `source` was really installed from: the marker `ensureInstallFresh` (run-task.ts) writes inside the
 *  RESOLVED install, else that install's own package files. Never the linking tree's: an engine tree links the canonical
 *  install, which a restart re-installs, while its own package files stay at the revision it was cut from — on
 *  2026-10-17 that refused every implement run for 4 h against engine 649bcb7, an install current since 14:53Z. */
export function linkedInstallInputsHash(source: string): string {
  let real = source;
  try {
    real = realpathSync(source);
  } catch (error) {
    void error; // an unresolvable link is judged where it sits
  }
  try {
    const marker = readFileSync(installHashMarkerPath(dirname(real)), "utf8").trim();
    if (/^[0-9a-f]{64}$/.test(marker)) return marker;
  } catch (error) {
    void error; // no marker: the install's own package files are the record
  }
  return hashInstallInputs(dirname(real));
}

/** W1-T7813: names a package set by what npm installs from, so a changed script in package.json names the same set. A checkout npm
 *  does not install keeps {@link hashInstallInputs}. */
export function lockedPackagesHash(root: string): string {
  const lock = join(root, "package-lock.json");
  if (!existsSync(lock) || existsSync(join(root, "pnpm-lock.yaml"))) return hashInstallInputs(root);
  return createHash("sha256").update("package-lock\0").update(readFileSync(lock)).digest("hex");
}

/** W1-T7813: does the install at `modules` hold exactly the packages `root`'s lock file asks for? npm leaves an optional
 *  package for another platform out, and nothing inside the install says so. An absent optional package is therefore accepted only
 *  when the lock file this install was made from, beside it, already named it; any other absent package is missing. A side without a lock file
 *  proves nothing, so it answers no.
 *  A set installed from the package files alone names no workspace, because npm found no workspace folder; worker.ts links each one
 *  in afterwards. Such a workspace is held when its link leads somewhere. On 2026-12-30 every stored set was refused for this. */
export function installHoldsLockedPackages(root: string, modules: string): boolean {
  const wantedPath = join(root, "package-lock.json");
  const installedPath = join(modules, ".package-lock.json");
  if (!existsSync(wantedPath) || !existsSync(installedPath)) return false;
  const wanted = lockedPackages(wantedPath);
  const installed = lockedPackages(installedPath);
  const madeIn = dirname(realpathSync(modules));
  const madeFrom = existsSync(join(madeIn, "package-lock.json")) && linkedInstallInputsHash(modules) === hashInstallInputs(madeIn)
    ? lockedPackages(join(madeIn, "package-lock.json"))
    : {};
  const linkedIn = new Set(Object.entries(wanted).flatMap(([path, asked]) =>
    asked?.link === true && path.startsWith("node_modules/") && installed[path] === undefined && existsSync(join(madeIn, path))
      ? [path, asked.resolved ?? path] : []));
  return Object.keys(installed).every((path) => wanted[path] !== undefined) && Object.entries(wanted).every(([path, asked]) => {
    if (path === "" || asked === undefined || linkedIn.has(path)) return true;
    const held = installed[path] ?? (asked.optional || asked.devOptional || asked.peer ? madeFrom[path] : undefined);
    if (held === undefined) return false;
    // A workspace folder is source, not an installed package: only its presence counts.
    return !path.includes("node_modules/") || (held.version === asked.version && held.integrity === asked.integrity);
  });
}
