// W1-T8396: what a test file reaches through imports, read from git at one commit instead of from a checkout.
import { buildAffectedSuitesGraphInTurns, stripComments } from "./affected-suites.js";

/** The lines of a tree that can name a module: an import, a re-export, a require, or a repo path literal. One `git grep`
 *  per tree instead of a read per file. POSIX ERE: no `\s` here. */
const MODULE_EDGE_LINE = "(from[[:space:]]*['\"]|import[[:space:]]*\\(|import[[:space:]]+['\"]|require[[:space:]]*\\(|['\"`](src|scripts|bin|test)/)";
const CLOSURE_ROOTS = ["src", "scripts", "bin", "test"];

/** One edge line without its comments. A `git grep` for edge lines hands over a line that opens a block comment without the
 *  one that closes it, so joined with the rest it would hide every import below it (#24696). */
export function edgeLineCode(line: string): string {
  return line.includes("/*") ? stripComments(line) : line;
}

type GitText = (args: string[]) => Promise<string>;
/** Each file of one commit, with the files it imports or names. */
type ImportGraph = ReadonlyMap<string, readonly string[]>;

/** How many commits' graphs are kept: main's, and the heads a few red pull requests are asked about again each pass.
 *  A bound on memory, not on age: a commit's files never change, so a kept graph is never out of date. */
const KEPT_GRAPHS = 4;
/** The kept graphs, by repository and commit, the one asked for longest ago first. */
const keptGraphs = new Map<string, Promise<ImportGraph>>();

/**
 * BACKSTOP (W1-T19778): one graph takes seconds to read. On 2026-12-28 one never settled, no git process of it was left,
 * and since a kept graph is shared, every pull request that asked about the same main waited with it. Past this the read
 * fails, so it is no longer kept and the next asker reads afresh.
 */
export const IMPORT_GRAPH_WAIT_MS = 5 * 60_000;

function endedWithin<T>(read: Promise<T>, waitMs: number, rev: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const overdue = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the import graph of ${rev} was not read within ${waitMs}ms`)), waitMs);
    timer.unref();
  });
  return Promise.race([read, overdue]).finally(() => clearTimeout(timer));
}

/** One commit's import graph, built from the edge lines of its tree. A multi-line import's `} from "x"` line is re-read as
 *  an import. */
async function readImportGraph(gitText: GitText, rev: string): Promise<ImportGraph> {
  const paths = (await gitText(["ls-tree", "-r", "--name-only", rev, "--", ...CLOSURE_ROOTS])).split("\n").filter(Boolean);
  const edges = await gitText(["grep", "-I", "-E", MODULE_EDGE_LINE, rev, "--", ...CLOSURE_ROOTS]);
  const files = new Map<string, string>();
  for (const line of edges.split("\n")) {
    const rest = line.startsWith(`${rev}:`) ? line.slice(rev.length + 1) : undefined;
    const at = rest?.indexOf(":") ?? -1;
    if (rest === undefined || at < 0) continue;
    const text = edgeLineCode(rest.slice(at + 1));
    const reread = [...text.matchAll(/\bfrom\s*["']([^"']+)["']/g)].map((m) => `import "${m[1]}";`).join("\n");
    files.set(rest.slice(0, at), `${files.get(rest.slice(0, at)) ?? ""}${text}\n${reread}\n`);
  }
  const { dependencies } = await buildAffectedSuitesGraphInTurns(files, paths, undefined, { cutTexts: true });
  // The graph's own names are cut from the searched text and would keep all of it in memory, so the listed names stand in.
  const listed = new Map(paths.map((path) => [path, path]));
  return new Map(paths.map((path) => [path, [...(dependencies.get(path) ?? [])].flatMap((name) => listed.get(name) ?? [])]));
}

/** {@link readImportGraph}, once for each commit while it is kept. A name that can move, such as a branch, is read each
 *  time, and a read that failed is not kept. */
function importGraphAt(repoDir: string, gitText: GitText, rev: string, waitMs: number): Promise<ImportGraph> {
  if (!/^[0-9a-f]{40}$/.test(rev)) return endedWithin(readImportGraph(gitText, rev), waitMs, rev);
  const key = `${repoDir}\n${rev}`;
  const graph = keptGraphs.get(key) ?? endedWithin(readImportGraph(gitText, rev), waitMs, rev);
  keptGraphs.delete(key);
  keptGraphs.set(key, graph);
  graph.then(undefined, (error: unknown) => {
    void error; // Reason: every asker awaits this same graph and gets the error; here it only stops being kept.
    if (keptGraphs.get(key) === graph) keptGraphs.delete(key);
  });
  for (const oldest of keptGraphs.keys()) {
    if (keptGraphs.size <= KEPT_GRAPHS) break;
    keptGraphs.delete(oldest);
  }
  return graph;
}

/** W1-T8396 — each test file's import closure over `revs`, unioned. A test on no tree has no entry — an unknown closure,
 *  never an empty one. */
export async function importClosureAt(
  repoDir: string, gitText: GitText, revs: readonly string[], testFiles: readonly string[], waitMs = IMPORT_GRAPH_WAIT_MS,
): Promise<Map<string, Set<string>>> {
  const closure = new Map<string, Set<string>>();
  // Asked for together, so that of many asks at once each one names main again just before its own head.
  for (const graph of await Promise.all(revs.map((rev) => importGraphAt(repoDir, gitText, rev, waitMs)))) {
    for (const test of testFiles.filter((file) => graph.has(file))) {
      const reached = closure.get(test) ?? new Set<string>();
      const visited = new Set([test]);
      // A Set yields what is added while it is walked.
      for (const file of visited) for (const next of graph.get(file) ?? []) visited.add(next);
      for (const file of visited) reached.add(file);
      closure.set(test, reached);
    }
  }
  return closure;
}
