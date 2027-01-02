import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";

/** One entry of `git status --porcelain -z`: its two status letters, its path, and a rename's or copy's source path. */
export interface PorcelainStatusEntry { code: string; path: string; source?: string }

/** Reads `git status --porcelain -z`. A rename or copy is written `XY new\0old\0`: the old path is a record of its own with
 *  no status letters, so slicing three characters off it names a path that does not exist (2026-12-23: `t/review/...`). */
export function porcelainStatusEntries(raw: string): PorcelainStatusEntry[] {
  const records = raw.split("\0");
  const entries: PorcelainStatusEntry[] = [];
  for (let i = 0; i < records.length; i++) {
    const record = records[i]!;
    if (record.length < 4) continue; // "XY " and at least one character of path
    const code = record.slice(0, 2);
    const source = /[RC]/.test(code) ? records[++i] : undefined;
    entries.push({ code, path: record.slice(3), ...(source ? { source } : {}) });
  }
  return entries;
}

/** Every path the status says changed. A rename changes its old path too (it is deleted); a copy leaves its source as it was. */
export function porcelainChangedPaths(raw: string): string[] {
  return [...new Set(porcelainStatusEntries(raw).flatMap(({ code, path, source }) =>
    source !== undefined && code.includes("R") ? [path, source] : [path]))];
}

/** The deletions already in the index with no file on disk: a staged `D`, and the old path of a staged rename. `git add`
 *  matches nothing there and fails, and the index already commits them. */
export function stagedDeletionPaths(raw: string, dir: string): Set<string> {
  return new Set(porcelainStatusEntries(raw)
    .flatMap(({ code, path, source }) => code === "D " ? [path] : code[0] === "R" && source !== undefined ? [source] : [])
    .filter((path) => !existsSync(join(dir, path))));
}

/** Is `path` inside the declared surface? A declared entry is either the path itself or a
 *  directory prefix of it -- `src/lib/` covers `src/lib/a.ts`, and `src/lib` does NOT cover
 *  `src/libel.ts`, which a bare `startsWith` would wrongly admit. */
export function pathIsUnderDeclaredSurface(path: string, declaredPaths: readonly string[]): boolean {
  return declaredPaths.some((declared) => {
    const d = declared.endsWith("/") ? declared.slice(0, -1) : declared;
    return path === d || path.startsWith(`${d}/`);
  });
}

/** The reason a harness commit names when the worker left no edit to commit. */
export const WORKER_CHANGED_NOTHING_REASON = "the worker changed nothing";

/** The root names an agent's sandbox write-protects. When one does not exist, the sandbox makes an empty file there so
 *  that it has something to mount over, and takes it away when the command ends. */
const SANDBOX_PLACEHOLDER_ROOT_NAMES: ReadonlySet<string> = new Set([
  ".bash_profile", ".bashrc", ".gitconfig", ".gitmodules", ".idea", ".mcp.json", ".profile", ".ripgreprc", ".vscode",
  ".zprofile", ".zshrc",
]);

/** W1-T18810: the untracked, empty files that an agent's sandbox left in `dir`, which no commit may take. A restart ends a
 *  worker in the middle of a command, so they were still there: wild-trails #276 and remudero-console #2836 each committed
 *  22 of them. A name the task declared, a file with any content and a tracked file are never placeholders. */
export function sandboxPlaceholderPaths(dir: string, rawStatus: string, declaredPaths: readonly string[] = []): Set<string> {
  return new Set(porcelainStatusEntries(rawStatus)
    .filter(({ code, path }) => code === "??" && (SANDBOX_PLACEHOLDER_ROOT_NAMES.has(path) || /^\.claude\/[^/]+$/.test(path)) && !pathIsUnderDeclaredSurface(path, declaredPaths))
    .map(({ path }) => path)
    .filter((path) => {
      const stat = lstatSync(join(dir, path), { throwIfNoEntry: false });
      return stat === undefined || (!stat.isDirectory() && !stat.isSymbolicLink() && stat.size === 0);
    }));
}

export interface TaskScratchOmission { entries: string[]; files: number; bytes: number }

/** Only untracked root entries owned by this task, outside its declared surface. W1-T20790: a worker may name its folder
 *  after the task's number alone (`.t462-data`, `.vitest-t405`), and a restart save committed a test token from both. */
export function taskScratchPaths(rawStatus: string, taskId: string, declaredPaths: readonly string[] = []): Set<string> {
  const prefix = `.${taskId.toLowerCase()}`;
  const number = /-(t\d+)$/.exec(prefix)?.[1];
  return new Set(porcelainStatusEntries(rawStatus).filter(({ code, path }) => {
    const root = path.split("/")[0]!.toLowerCase();
    const named = root.startsWith(prefix) && (root.length === prefix.length || /^[^a-z0-9]/.test(root.slice(prefix.length)));
    const numbered = number !== undefined && root.startsWith(".") && root.slice(1).split(/[^a-z0-9]+/).includes(number);
    return code === "??" && (named || numbered) &&
      !pathIsUnderDeclaredSurface(path, declaredPaths);
  }).map(({ path }) => path));
}

/** `git add -A` for the whole worktree, without `placeholders`. */
export function addAllArgs(placeholders: ReadonlySet<string>): string[] {
  return placeholders.size === 0 ? ["add", "-A"] : ["add", "-A", "--", ".", ...[...placeholders].map((path) => `:(exclude,literal)${path}`)];
}
