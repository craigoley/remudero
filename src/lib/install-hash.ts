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
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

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

/** Where the last-successful-install hash is persisted — inside `node_modules` itself
 * (never committed, and naturally invalidated if `node_modules` is ever wiped wholesale). */
export function installHashMarkerPath(repoDir: string): string {
  return join(repoDir, "node_modules", ".rmd-install-hash");
}

type LockedPackages = Record<string, { version?: string; optional?: boolean; devOptional?: boolean; peer?: boolean; link?: boolean } | undefined>;
const lockedPackages = (path: string): LockedPackages => (JSON.parse(readFileSync(path, "utf8")) as { packages?: LockedPackages }).packages ?? {};

/**
 * W1-T18437: the first package under `root`'s `node_modules` whose installed version is not the one `root`'s own lock file asks for,
 * read from the lock npm keeps inside the install. A tree that links a shared install can fall behind or run ahead of it: on
 * 2026-12-23 review trees and an engine tree met the other side of a TypeScript upgrade and every child died at import. Versions
 * and not the marker hash, because a changed script in package.json changes no package. A tree or an install without a lock file
 * is not judged; a lock file that does not parse throws. `modules` names an install the tree does not link yet.
 */
export function foreignPackage(root: string, modules: string = join(root, "node_modules")): string | undefined {
  const wantedPath = join(root, "package-lock.json");
  const installedPath = join(modules, ".package-lock.json");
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

/** W1-T7813: does the install at `modules` hold exactly the packages `root`'s lock file asks for? {@link foreignPackage} finds a missing
 *  or different one; a package the lock file no longer names counts too. A side without a lock file proves nothing, so it answers no. */
export function installHoldsLockedPackages(root: string, modules: string): boolean {
  const wantedPath = join(root, "package-lock.json");
  const installedPath = join(modules, ".package-lock.json");
  if (!existsSync(wantedPath) || !existsSync(installedPath) || foreignPackage(root, modules) !== undefined) return false;
  const wanted = lockedPackages(wantedPath);
  return Object.keys(lockedPackages(installedPath)).every((path) => wanted[path] !== undefined);
}
