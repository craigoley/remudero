import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

/** Where the image installs Codex's system-managed requirements (deploy/codex-requirements.toml). */
export const CODEX_REQUIREMENTS_PATH = "/etc/codex/requirements.toml";

/** The folder a relocated prompt-only run starts in, inside its own worker home. */
export const CODEX_PROMPT_ONLY_CWD = "codex-prompt-only-cwd";

/**
 * W1-T15315: the absolute `deny_read` paths of Codex's managed requirements file. Codex refuses every read under
 * them, including its own AGENTS.md and skills load at thread start, whatever the permission profile grants.
 */
export function codexManagedDenyReadPaths(path: string = CODEX_REQUIREMENTS_PATH): string[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    // No readable requirements file means no managed deny this process can see, so no cwd is relocated and
    // every spawn keeps today's cwd: the answer for a host or test run without the image's policy.
    return [];
  }
  const block = /^[ \t]*deny_read[ \t]*=[ \t]*\[([^\]]*)\]/m.exec(text);
  if (block === null) return [];
  return [...block[1]!.matchAll(/"([^"\\\n]*)"/g)].map((match) => match[1]!).filter((entry) => isAbsolute(entry));
}

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function physical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    // A cwd that cannot be resolved is compared by its lexical path alone; the lexical check still runs.
    return resolve(path);
  }
}

/** W1-T17012: whether `path`, as written or through its links, lies under one of the managed `denies`. */
export function underManagedDenyRead(path: string, denies: readonly string[] = codexManagedDenyReadPaths()): boolean {
  const lexical = resolve(path), real = physical(path);
  return denies.some((root) => within(lexical, resolve(root)) || within(real, physical(root)));
}

/**
 * W1-T17012: `args` without the read roots a managed rule denies. Codex refuses a permission profile that grants a managed
 * `deny_read` path and exits before its first turn, so such a grant never gave a read: it only stopped the run. Nothing is
 * granted in its place, and the managed rules stay as they are.
 */
export function withoutManagedDeniedReadRoots<T extends { sandboxReadRoots?: string[] }>(
  args: T, denies: readonly string[] = codexManagedDenyReadPaths(),
): T {
  const kept = args.sandboxReadRoots?.filter((root) => !underManagedDenyRead(root, denies));
  return kept === undefined || kept.length === args.sandboxReadRoots!.length ? args : { ...args, sandboxReadRoots: kept };
}

/**
 * W1-T15315: a prompt-only, read-only Codex run (tools: [], not a disposable review) whose cwd lies under a managed
 * `deny_read` path cannot start: Codex is denied its own cwd and aborts at thread start ("failed to load AGENTS.md
 * instructions … Permission denied"). Since slot deploys the daemon's checkout, and so every judge's cwd, sits under
 * the managed `state` deny. Such a run starts instead in an empty folder inside its own worker home, which no managed
 * rule denies. Every other run, and every run whose cwd no managed rule covers, keeps its cwd exactly.
 */
export function codexPromptOnlyCwd<T extends { cwd: string; workerHome: string; tools?: string[]; sandboxIntent?: string }>(
  args: T, denies: readonly string[] = codexManagedDenyReadPaths(),
): T {
  if (args.sandboxIntent === "disposable-review" || !Array.isArray(args.tools) || args.tools.length !== 0) return args;
  if (!underManagedDenyRead(args.cwd, denies)) return args;
  const cwd = join(args.workerHome, CODEX_PROMPT_ONLY_CWD);
  mkdirSync(cwd, { recursive: true });
  return { ...args, cwd };
}
