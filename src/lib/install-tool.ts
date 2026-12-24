/**
 * lib/install-tool.ts — which package manager installs a checkout, and the exact command it runs (W1-T17911).
 *
 * Every install here read `package-lock.json` alone, so a pnpm repo (oley-arcade, Word Isles) got core's own
 * dependencies in its worktrees and no dependencies in its review proofs. The lockfile decides the tool. A checkout
 * with two lockfiles, or none, gets a refusal that names the reason, because each caller records it.
 *
 * pnpm keeps the npm path's rules: the lockfile is frozen, a proof install runs no code from the pull request, and the
 * package files are copied out of the shared store, so a worker that edits its tree cannot change another tree.
 * Verified against pnpm 10.34.4 and corepack 0.37.0.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

export type InstallRefusalStage = "no_lockfile" | "two_lockfiles" | "pnpm_version_undeclared";
export type InstallTool =
  | { kind: "npm"; lockfile: "package-lock.json"; inputs: readonly string[] }
  /** `spec` is the checkout's own `packageManager` value: `pnpm@<exact version>`, with its hash when it has one. */
  | { kind: "pnpm"; lockfile: "pnpm-lock.yaml"; inputs: readonly string[]; spec: string }
  | { kind: "refused"; stage: InstallRefusalStage; reason: string };
type RunnableTool = Exclude<InstallTool, { kind: "refused" }>;

/** An exact release only: a range, a tag or a URL would let the version move, or name code that no registry signed. */
const PNPM_SPEC = /^pnpm@\d+\.\d+\.\d+(?:\+sha\d+\.[0-9a-f]+)?$/;

function declaredPackageManager(dir: string): unknown {
  try {
    return (JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { packageManager?: unknown } | null)?.packageManager;
  } catch (error) {
    // An unreadable package.json declares no version; the refusal below says so and carries this reason.
    return `unreadable (${error instanceof Error ? error.message : String(error)})`;
  }
}

export function resolveInstallTool(dir: string): InstallTool {
  const npm = existsSync(join(dir, "package-lock.json"));
  const pnpm = existsSync(join(dir, "pnpm-lock.yaml"));
  if (npm && pnpm) {
    return { kind: "refused", stage: "two_lockfiles",
      reason: `${dir} has both package-lock.json and pnpm-lock.yaml; delete the one the repo does not install from` };
  }
  if (npm) return { kind: "npm", lockfile: "package-lock.json", inputs: ["package.json", "package-lock.json", ".npmrc"] };
  if (!pnpm) return { kind: "refused", stage: "no_lockfile", reason: `${dir} has no package-lock.json or pnpm-lock.yaml` };
  const spec = declaredPackageManager(dir);
  if (typeof spec !== "string" || !PNPM_SPEC.test(spec)) {
    return { kind: "refused", stage: "pnpm_version_undeclared",
      reason: `${dir} has a pnpm-lock.yaml, but package.json names no exact pnpm version in packageManager (read ${JSON.stringify(spec) ?? "nothing"})` };
  }
  return { kind: "pnpm", lockfile: "pnpm-lock.yaml", inputs: ["package.json", "pnpm-lock.yaml", ".npmrc", "pnpm-workspace.yaml"], spec };
}

/** The pnpm install. Each folder is named on the command line, which outranks the checkout's own config: a pull
 *  request's `.npmrc` or `pnpm-workspace.yaml` could otherwise point pnpm at a folder outside the checkout. */
function pnpmInstallArgs(spec: string, home: string | undefined, proof: boolean): string[] {
  return [
    // pnpm prints its errors on stdout by default, where no caller here looks.
    spec, "install", "--frozen-lockfile", "--use-stderr",
    // `.pnpmfile.cjs` is code pnpm runs while it resolves, so --ignore-scripts alone does not keep a pull request's code out.
    ...(proof ? ["--ignore-scripts", "--ignore-pnpmfile"] : []),
    "--package-import-method=copy", "--modules-dir=node_modules", "--virtual-store-dir=node_modules/.pnpm", "--lockfile-dir=.",
    "--config.enable-global-virtual-store=false", "--config.confirm-modules-purge=false",
    // `null` means the Node that is running. A checkout could otherwise name a Node version and the mirror that serves both
    // it and its checksums, and pnpm would keep that Node in HOME, where a later install would run it. An empty value is
    // not the same: pnpm checks each package's engines.node against it and stops (W1-T18049).
    "--config.use-node-version=null",
    // The tree is renamed after it is installed; without this each `.bin` script names the folder it was built in.
    "--config.extend-node-path=false",
    ...(home ? [`--store-dir=${join(home, ".local/share/pnpm/store")}`, `--config.cache-dir=${join(home, ".cache/pnpm")}`,
      `--config.state-dir=${join(home, ".local/state/pnpm")}`] : []),
  ];
}

export interface InstallCommand { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }

/** `npmArgs` stays each caller's own, so an npm checkout installs exactly as before. */
export function installCommand(tool: RunnableTool, env: NodeJS.ProcessEnv, opts: { npmArgs: readonly string[]; proof: boolean }): InstallCommand {
  if (tool.kind === "npm") return { command: "npm", args: opts.npmArgs, env };
  // corepack fetches the declared version and checks the registry's signature; the prompt would wait on a terminal.
  // COREPACK_ENV_FILE=0: a checkout's own .corepack.env could otherwise name the registry pnpm itself is downloaded from.
  return { command: "corepack", args: pnpmInstallArgs(tool.spec, env.HOME, opts.proof), env: { ...env, COREPACK_ENABLE_DOWNLOAD_PROMPT: "0", COREPACK_ENV_FILE: "0" } };
}

/** Callers keep one line of a failed install. A host with no corepack fails as a bare `spawn corepack ENOENT`, and
 *  Node ends a crash with its own version, so put the line that says what went wrong first. */
export function installToolError(tool: RunnableTool, error: unknown): unknown {
  if (tool.kind !== "pnpm") return error;
  const child = error as { code?: unknown; signal?: unknown; stderr?: unknown } | null;
  if (child?.code === "ENOENT") return new Error(`${tool.spec} is not available on this host: corepack is not on PATH`, { cause: error });
  const line = child?.signal ? undefined : /^.*\b(?:ERR_[A-Z_]+|\w*Error:).*$/m.exec(String(child?.stderr ?? ""))?.[0];
  return line === undefined ? error : new Error(line.trim(), { cause: error });
}

/** The version the checkout's lockfile pins for a direct dependency, or undefined when it pins none. */
export function lockedVersion(dir: string, name: string): string | undefined {
  const tool = resolveInstallTool(dir);
  if (tool.kind === "refused") throw new Error(tool.reason);
  const text = readFileSync(join(dir, tool.lockfile), "utf8");
  if (tool.kind === "npm") {
    return (JSON.parse(text) as { packages?: Record<string, { version?: string }> }).packages?.[`node_modules/${name}`]?.version;
  }
  type Importer = Record<"dependencies" | "devDependencies" | "optionalDependencies", Record<string, { version?: string }> | undefined>;
  const root = (parseYaml(text) as { importers?: Record<string, Importer | undefined> } | null)?.importers?.["."];
  // pnpm appends the resolved peers: `5.1.2(jsdom@31.3.0)`.
  return (root?.devDependencies?.[name] ?? root?.dependencies?.[name] ?? root?.optionalDependencies?.[name])?.version?.split("(")[0];
}
