/**
 * The cash worker's `grep_files` and `glob_files` (OPENWEIGHT_FUNCTIONS, src/lib/worker-provider.ts).
 *
 * They walk the WHOLE worktree, in name order, and bound what they RETURN, never what they search. The
 * walk used to stop at the first 100 FILES; in this repository those are dotfiles, `.github/` and the
 * root documents, so a grep never reached `plan/`, `src/`, `docs/` or `test/`. The inbox draft prompt
 * tells its worker to grep the plan and its task shards for a dependency, and that grep could
 * only come back empty, which left whole-file reads as the worker's one way to ground a draft.
 *
 * The walk is asynchronous: these tools run inside the daemon process, and a whole-tree read must not
 * hold its event loop. Symlinks are not followed, so the walk cannot leave the worktree.
 */
import { open, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";

/** PRIMARY CONTROL: matches or paths one call returns; past it the result says `truncated` so the worker
 *  narrows `path`. It bounds what a call adds to the conversation, never what it searches. */
export const OPENWEIGHT_SEARCH_MAX_RESULTS = 100;
/** BACKSTOP: a file larger than this is not searched. No source or plan file comes near it (the largest,
 *  the plan itself, is about 1 MB); it fires only on a generated bundle or data dump. */
export const OPENWEIGHT_GREP_MAX_FILE_BYTES = 4 * 1024 * 1024;
/** Characters kept from a matching line. */
export const OPENWEIGHT_GREP_LINE_CHARS = 500;

async function* walk(dir: string): AsyncGenerator<string> {
  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name === ".git" || entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile()) yield path;
  }
}

/** The files under `scope`, a contained directory or file; `undefined` when nothing is there. */
async function filesUnder(scope: string): Promise<AsyncGenerator<string> | undefined> {
  const info = await stat(scope).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
    throw error;
  });
  if (info?.isDirectory()) return walk(scope);
  if (info?.isFile()) return (async function* () { yield scope; })();
  return undefined;
}

/** The file's text, or `undefined` past the size backstop. Size and text come from ONE open handle, so
 *  the file checked is the file read. */
async function readSmallText(path: string): Promise<string | undefined> {
  const handle = await open(path, "r");
  try {
    if ((await handle.stat()).size > OPENWEIGHT_GREP_MAX_FILE_BYTES) return undefined;
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

export interface OpenWeightGrepMatch { path: string; line: number; text: string }

/**
 * Lines under `scope` that contain `query` literally. `root` is the worktree's real path, which every
 * returned path is relative to. A `scope` with nothing at it returns no matches and names it as
 * `missing`, rather than failing the worker's whole conversation over a guessed path.
 */
export async function openWeightGrep(root: string, scope: string, query: string):
  Promise<{ matches: OpenWeightGrepMatch[]; truncated?: true; missing?: string }> {
  const files = await filesUnder(scope);
  if (!files) return { matches: [], missing: relative(root, scope) };
  const matches: OpenWeightGrepMatch[] = [];
  for await (const path of files) {
    const text = await readSmallText(path);
    if (text === undefined || !text.includes(query)) continue;
    const lines = text.split("\n");
    for (let index = 0; index < lines.length; index++) {
      if (!lines[index]!.includes(query)) continue;
      if (matches.length === OPENWEIGHT_SEARCH_MAX_RESULTS) return { matches, truncated: true };
      matches.push({ path: relative(root, path), line: index + 1, text: lines[index]!.slice(0, OPENWEIGHT_GREP_LINE_CHARS) });
    }
  }
  return { matches };
}

/** Paths under `scope` that end with `pattern` once its leading `*`s are dropped. */
export async function openWeightGlob(root: string, scope: string, pattern: string):
  Promise<{ paths: string[]; truncated?: true; missing?: string }> {
  const files = await filesUnder(scope);
  if (!files) return { paths: [], missing: relative(root, scope) };
  const suffix = pattern.replace(/^\*+/, "");
  const paths: string[] = [];
  for await (const path of files) {
    if (!path.endsWith(suffix)) continue;
    if (paths.length === OPENWEIGHT_SEARCH_MAX_RESULTS) return { paths, truncated: true };
    paths.push(relative(root, path));
  }
  return { paths };
}
