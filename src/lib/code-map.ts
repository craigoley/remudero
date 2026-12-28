// src/lib/code-map.ts — a map of the repository a builder works in, to look up with one search instead of many reads.
//
// Two text files go into the build's checkout before it starts. `files.txt` says what each source file is for, what it
// exports and how many files import it; `edges.txt` names every importer. A task that leaves a file out of its scope
// most often leaves out a caller or a test one import away, so no list here is ever cut short. The map is read from the
// commit's tree, never from the working files, so it cannot go stale; it is git-ignored, so it is never committed; and
// the prompt says only where it is (W1-T19586).

import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, posix, relative } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { systemClock } from "./clock.js";
import { citation } from "./provenance.js";
import { TASK_ARM_UNIT, taskArmWithheld } from "./task-arm.js";
import { maskLiterals, stripComments } from "./test-impact-map.js";
import { excludeNodeModulesFromGit } from "./worker.js";
import { hostWorktreeGitAsync } from "./worktree-git.js";

/** The checkout-relative directory the map is written to. Kept out of git by the common dir's `info/exclude`. */
export const CODE_MAP_DIR = ".rmd-map";
/** The draw that leaves half of the tasks without a map: an even split answers with the fewest builds. */
export const CODE_MAP_ARM = { unit: "code-map", epoch: "code-map-v1", share: 0.5 } as const;
/** Names the cache folder. A change to what is read from a file, or to how a line is written, is a new version. */
const CACHE_VERSION = "v1";
/** Trees kept per repository. A bound on disk, not on age: a tree's map never changes, and a new tree starts from the
 *  newest kept one, so an older one only saves work for a build that starts on that same tree again. */
const KEPT_TREES = 4;
/** File text asked of git in one call: well under its 64 MiB answer limit, and small enough to hold beside a build. */
const BATCH_BYTES = 16 * 1024 * 1024;
/** Characters read between two turns of the caller's loop, a few milliseconds of work. */
const CHARS_PER_TURN = 1 << 18;
/** The longest line of `files.txt`. Claude's search tool asks ripgrep for a width limit, and ripgrep then drops a longer
 *  line whole, so the files that export most would have shown nothing. */
const LINE_CHARS = 400;
/** The most of a line its purpose takes. */
const PURPOSE_CHARS = 240;
/** A git read that has not answered by now gives the build no map; it never holds the build. */
const GIT_TIMEOUT_MS = 60_000;

const READ_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
/** Languages whose imports are not read. Their files are listed by path, so a search still finds them. */
const UNREAD_SOURCE = /\.(?:astro|bash|c|cc|cpp|cs|css|dart|ex|exs|go|h|hpp|java|kt|kts|lua|m|mm|php|pl|proto|ps1|py|r|rb|rs|scala|scss|sh|sql|svelte|swift|tf|vue|zsh)$/;
const CONFIG_FILE = /(?:^|\/)(?:package|tsconfig[^/]*)\.json$/;

/** One tracked regular file of the commit. */
export interface TreeFile { readonly path: string; readonly sha: string; readonly bytes: number; readonly executable: boolean }

/** What one file's text says, whatever its path: this is what the cache keeps by blob. */
export interface FileFacts {
  readonly purpose: string | null;
  readonly exports: readonly string[];
  readonly lines: number;
  /** Module specifiers as written, each once. */
  readonly imports: readonly string[];
}

/** One line of a comment without its markers. */
const commentLine = (line: string): string => line.replace(/^\s*(?:\/\/+|\/\*+|\*+(?!\/))?\s?/, "").replace(/\s*\*+\/\s*$/, "").trim();
/** Comments written for a tool or a lawyer, which say nothing about the file. */
const NOT_A_PURPOSE = /^(?:eslint|@ts-|ts-|prettier|biome|istanbul|c8|v8|jshint|global |<reference|@vitest|@jest|copyright|\(c\)|spdx|@license|licensed|#(?:region|endregion))/i;

const IMPORT_STATEMENT = /^import\b[^;"'`]*["'][^"'\n]*["'](?:\s*with\s*\{[^}]*\})?[ \t]*;?/;
/** The first sentence of the comment that opens the file, or null when code comes first. Below the imports only a comment
 *  with an empty line after it is the file's own; one written against the code describes that code. */
function openingPurpose(text: string, path: string): string | null {
  let rest = text.replace(/^\uFEFF/, "").replace(/^#!.*\n?/, "");
  for (let belowImports = false; ;) {
    rest = rest.replace(/^(?:\s+|["']use [a-z]+["'];?)+/, "");
    const imported = IMPORT_STATEMENT.exec(rest)?.[0];
    if (imported !== undefined) {
      belowImports = true;
      rest = rest.slice(imported.length);
      continue;
    }
    const comment = /^\/\*[\s\S]*?\*\/|^(?:\/\/.*(?:\n[ \t]*(?=\/\/)|$|(?=\n)))+/.exec(rest)?.[0];
    if (comment === undefined) return null;
    rest = rest.slice(comment.length);
    if (belowImports && !/^\s*\n[ \t]*(?:\n|$)/.test(`${rest}\n\n`.slice(0, 200))) continue;
    const lines = comment.split("\n").map(commentLine);
    const from = lines.findIndex((line) => line !== "" && !NOT_A_PURPOSE.test(line));
    if (from < 0 || lines.slice(0, from).some((line) => /^(?:copyright|\(c\)|spdx|@license|licensed)/i.test(line))) continue;
    const blank = lines.indexOf("", from);
    const paragraph = lines.slice(from, blank < 0 ? undefined : blank).join(" ").replace(/\s+/g, " ");
    // Many files open by naming themselves: "src/lib/clock.ts — the one place that reads the time."
    const base = posix.basename(path).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const said = paragraph.replace(new RegExp(`^\`?(?:[\\w@.-]+/)*${base}\`?\\s*(?:\\([^)]*\\)\\s*)?(?:—|–|-+|:)\\s*`), "");
    const sentences = said.match(/.*?[.!?]["')\]`]*(?=\s+["'(\[`]?[A-Z0-9]|$)\s*|.+$/g) ?? [];
    // A sentence of task numbers alone says nothing: "W1-T5346, W1-T18827."
    const sentence = sentences.map((one) => one.trim()).find((one) => /[a-z]{2}/.test(one));
    if (sentence !== undefined) return sentence;
  }
}

/** Every name a file exports, in order. `code` is the file without comments and with its literals blanked. */
function exportedNames(code: string): string[] {
  const names = new Set<string>();
  for (const found of code.matchAll(/^[ \t]*export\s+(?:declare\s+)?(?:(default)\b|(?:abstract\s+|async\s+|const\s+(?=enum\b))*(?:function\s*\*?|class|const|let|var|interface|type|enum|namespace)\s+([\w$]+)(?!\s*\{\s*[\w$]+\s*\}\s*from)|type\s*\{([^}]*)\}|\{([^}]*)\}|(\*)(?:\s*as\s+([\w$]+))?)/gm)) {
    const [, isDefault, declared, types, listed, star, starName] = found;
    if (isDefault) names.add("default");
    else if (declared !== undefined) names.add(declared);
    else if (star) names.add(starName ?? "*");
    else for (const item of (types ?? listed ?? "").split(",")) {
      const name = item.trim().replace(/^type\s+/, "").split(/\s+as\s+/).pop()!;
      if (name !== "") names.add(name);
    }
  }
  return [...names];
}

const IMPORT_SITE = /\b(?:from|import)\s*(?=["'])|\b(?:import|require)\s*\(\s*(?=["'])/g;

/** What one file's text says. Names inside a string or a comment are not imports: a test that writes code has none. */
export function readFileFacts(path: string, text: string): FileFacts {
  const uncommented = stripComments(text);
  const code = maskLiterals(uncommented);
  const imports = new Set<string>();
  for (const site of code.matchAll(IMPORT_SITE)) {
    const open = site.index + site[0].length;
    const close = code.indexOf(code[open]!, open + 1);
    if (close > open + 1) imports.add(uncommented.slice(open + 1, close));
  }
  const newlines = text.split("\n").length - 1;
  // A short piece cut from a text keeps all of that text in memory, so the facts are copied out of it.
  return JSON.parse(JSON.stringify({
    purpose: openingPurpose(text, path), exports: exportedNames(code), imports: [...imports],
    lines: text === "" || text.endsWith("\n") ? newlines : newlines + 1,
  } satisfies FileFacts)) as FileFacts;
}

/** One alias key with at most one `*`, and the repository paths it may stand for. */
interface Alias { readonly prefix: string; readonly suffix: string | undefined; readonly targets: readonly string[] }

const alias = (key: string, targets: readonly string[]): Alias => {
  const star = key.indexOf("*");
  return star < 0 ? { prefix: key, suffix: undefined, targets } : { prefix: key.slice(0, star), suffix: key.slice(star + 1), targets };
};
/** Every string in an `imports` target, whose conditions may nest. */
const targetStrings = (value: unknown): string[] => typeof value === "string" ? [value]
  : value !== null && typeof value === "object" ? Object.values(value).flatMap(targetStrings) : [];
const inDirectory = (dir: string, path: string): string => posix.normalize(posix.join(dir, path));

/** Resolves module specifiers to tracked files: relative ones, the `imports` of the nearest package.json, and the
 *  `paths` of the nearest tsconfig.json with what it extends or references. */
class ModuleResolver {
  /** Configurations that did not parse, whose aliases are therefore missing from the map. */
  readonly unreadConfigs = new Set<string>();
  readonly #known: ReadonlySet<string>;
  readonly #configs: ReadonlyMap<string, string>;
  readonly #aliases = new Map<string, readonly Alias[]>();

  constructor(known: ReadonlySet<string>, configs: ReadonlyMap<string, string>) {
    this.#known = known;
    this.#configs = configs;
  }

  resolve(from: string, specifier: string): string | undefined {
    const dir = posix.dirname(from);
    if (/^\.\.?(?:\/|$)/.test(specifier)) return this.#file(inDirectory(dir, specifier));
    if (specifier.startsWith("node:")) return undefined;
    for (const { prefix, suffix, targets } of this.#aliasesFor(dir)) {
      const wild = suffix !== undefined;
      if (wild ? !(specifier.length >= prefix.length + suffix.length && specifier.startsWith(prefix) && specifier.endsWith(suffix)) : specifier !== prefix) continue;
      const rest = wild ? specifier.slice(prefix.length, specifier.length - suffix.length) : "";
      for (const target of targets) {
        const found = this.#file(target.replaceAll("*", () => rest));
        if (found !== undefined) return found;
      }
    }
    return undefined;
  }

  /** The tracked file a path without a sure extension names, TypeScript's `.js` for a `.ts` file included. */
  #file(base: string): string | undefined {
    const written = /^(.*)\.([cm]?)js(x?)$/.exec(base);
    const typed = written === null ? [] : [`${written[1]}.${written[2]}ts${written[3]}`, `${written[1]}.tsx`];
    const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json"];
    return [base, ...typed, ...extensions.map((e) => base + e), ...extensions.map((e) => posix.join(base, `index${e}`))]
      .find((path) => this.#known.has(path));
  }

  #aliasesFor(dir: string): readonly Alias[] {
    const kept = this.#aliases.get(dir);
    if (kept !== undefined) return kept;
    const pkg = this.#nearest(dir, "package.json");
    const tsconfig = this.#nearest(dir, "tsconfig.json");
    const found = [...(pkg === undefined ? [] : this.#packageAliases(pkg)), ...(tsconfig === undefined ? [] : this.#pathAliases(tsconfig, new Set()))]
      // An exact key wins over a pattern, and a longer prefix over a shorter one, as Node and TypeScript both resolve.
      .sort((a, b) => Number(a.suffix !== undefined) - Number(b.suffix !== undefined) || b.prefix.length - a.prefix.length);
    this.#aliases.set(dir, found);
    return found;
  }

  #nearest(dir: string, name: string): string | undefined {
    for (let at = dir; ; at = posix.dirname(at)) {
      const path = inDirectory(at, name);
      if (this.#configs.has(path)) return path;
      if (at === "." || at === "/") return undefined;
    }
  }

  #json(path: string): Record<string, unknown> {
    try {
      const parsed: unknown = JSON.parse(stripComments(this.#configs.get(path) ?? "{}").replace(/,(?=\s*[}\]])/g, ""));
      return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    } catch (error) {
      void error; // Reason: the map stays useful without these aliases, and the ledger row counts the file.
      this.unreadConfigs.add(path);
      return {};
    }
  }

  #packageAliases(path: string): Alias[] {
    const imports = this.#json(path).imports;
    return imports === null || typeof imports !== "object" ? []
      : Object.entries(imports).map(([key, target]) => alias(key, targetStrings(target).map((t) => inDirectory(posix.dirname(path), t))));
  }

  #pathAliases(path: string, seen: Set<string>): Alias[] {
    if (seen.has(path) || !this.#configs.has(path)) return [];
    seen.add(path);
    const dir = posix.dirname(path);
    const config = this.#json(path);
    const { baseUrl, paths } = (config.compilerOptions ?? {}) as { baseUrl?: unknown; paths?: unknown };
    const root = typeof baseUrl === "string" ? inDirectory(dir, baseUrl) : dir;
    const own = paths !== null && typeof paths === "object"
      ? Object.entries(paths).map(([key, target]) => alias(key, targetStrings(target).map((t) => inDirectory(root, t)))) : [];
    if (typeof baseUrl === "string") own.push(alias("*", [inDirectory(root, "*")]));
    const references = Array.isArray(config.references) ? config.references.map((r: { path?: unknown } | null) => r?.path) : [];
    for (const other of [config.extends, ...references].flat()) {
      if (typeof other !== "string" || !other.startsWith(".")) continue;
      const at = inDirectory(dir, other);
      const next = [at, `${at}.json`, posix.join(at, "tsconfig.json")].find((candidate) => this.#configs.has(candidate));
      if (next !== undefined) own.push(...this.#pathAliases(next, seen));
    }
    return own;
  }
}

export interface CodeMap {
  /** One line per source file, and more that start with the same path when its exports do not fit on one. */
  readonly files: string;
  readonly fileCount: number;
  /** One line per import, `<file> <- <importer>`, sorted by file. */
  readonly edges: string;
  readonly unreadConfigs: number;
}

/** What `files.txt` says about one file. */
function fileLines(path: string, said: FileFacts, importers: number): string[] {
  const purpose = said.purpose ?? "no purpose stated";
  const shown = purpose.length <= PURPOSE_CHARS ? purpose : `${purpose.slice(0, PURPOSE_CHARS).replace(/\s+\S*$/, "")} …`;
  const lines = [`${path} | ${shown} | ${said.lines} lines | importers: ${importers} | exports:`];
  if (said.exports.length === 0) lines[0] += " none";
  let first = true;
  for (const name of said.exports) {
    const last = lines.length - 1;
    const next = `${lines[last]}${first ? "" : ","} ${name}`;
    if (next.length <= LINE_CHARS) lines[last] = next;
    else lines.push(`${path} | more exports: ${name}`);
    first = false;
  }
  return lines;
}

/** Files looked at between two turns of the caller's loop: resolving the imports of all of them at once took 0.3 s. */
const FILES_PER_TURN = 256;

/** The two texts of the map, from the commit's files and what each one says. Pure: the same tree gives the same bytes. */
export async function renderCodeMap(
  tree: readonly TreeFile[], facts: ReadonlyMap<string, FileFacts>, configs: ReadonlyMap<string, string>,
): Promise<CodeMap> {
  const resolver = new ModuleResolver(new Set(tree.map((file) => file.path)), configs);
  const importers = new Map<string, Set<string>>();
  for (const [at, { path, sha }] of tree.entries()) {
    if (at % FILES_PER_TURN === 0) await turn();
    for (const specifier of (READ_SOURCE.test(path) ? facts.get(sha)?.imports : undefined) ?? []) {
      const target = resolver.resolve(path, specifier);
      if (target === undefined || target === path) continue;
      const known = importers.get(target);
      if (known === undefined) importers.set(target, new Set([path]));
      else known.add(path);
    }
  }
  const lines: string[] = [];
  let fileCount = 0;
  const inOrder = [...tree].sort((a, b) => (a.path < b.path ? -1 : 1));
  for (const [at, { path, sha, executable }] of inOrder.entries()) {
    if (at % FILES_PER_TURN === 0) await turn();
    const said = READ_SOURCE.test(path) ? facts.get(sha) : undefined;
    if (said === undefined && !executable && !UNREAD_SOURCE.test(path)) continue;
    fileCount++;
    lines.push(...(said === undefined ? [path] : fileLines(path, said, importers.get(path)?.size ?? 0)));
  }
  await turn();
  const edges = [...importers].sort(([a], [b]) => (a < b ? -1 : 1))
    .flatMap(([file, from]) => [...from].sort().map((importer) => `${file} <- ${importer}`));
  const text = (all: readonly string[]): string => all.length === 0 ? "" : `${all.join("\n")}\n`;
  return { files: text(lines), fileCount, edges: text(edges), unreadConfigs: resolver.unreadConfigs.size };
}

type TreeGit = (args: readonly string[], opts?: { input?: string; encoding?: "utf8" | "latin1" }) => Promise<string>;

/** The regular files of `HEAD`'s tree. A link or a submodule has no text of its own here. */
async function listTree(git: TreeGit): Promise<TreeFile[]> {
  return (await git(["ls-tree", "-r", "-z", "-l", "HEAD"])).split("\0").flatMap((entry) => {
    const found = /^100(644|755) blob ([0-9a-f]+) +(\d+)\t([^\n]+)$/.exec(entry);
    return found === null ? [] : [{ path: found[4]!, sha: found[2]!, bytes: Number(found[3]), executable: found[1] === "755" }];
  });
}

/** Hands each blob's text to `use`, in as many git calls as their size needs. Read as latin1, so one character is one
 *  byte and a declared size cuts exactly. */
async function eachBlob(git: TreeGit, wanted: readonly TreeFile[], use: (file: TreeFile, text: string) => void): Promise<void> {
  let read = 0;
  for (let from = 0; from < wanted.length;) {
    let to = from;
    for (let bytes = 0; to < wanted.length && (to === from || bytes + wanted[to]!.bytes <= BATCH_BYTES); to++) bytes += wanted[to]!.bytes;
    const batch = wanted.slice(from, to);
    const out = await git(["cat-file", "--batch"], { input: batch.map((file) => `${file.sha}\n`).join(""), encoding: "latin1" });
    let at = 0;
    for (const file of batch) {
      const start = out.indexOf("\n", at) + 1;
      if (start === 0 || out.slice(at, start) !== `${file.sha} blob ${file.bytes}\n`) throw new Error(`git did not return ${file.path}`);
      use(file, Buffer.from(out.slice(start, start + file.bytes), "latin1").toString("utf8"));
      at = start + file.bytes + 1;
      read += file.bytes;
      if (read >= CHARS_PER_TURN) { read = 0; await turn(); }
    }
    from = to;
  }
}

/** The kept trees of one repository, the newest first. No folder yet is no tree yet. */
async function keptTrees(cache: string): Promise<string[]> {
  const names = await readdir(cache).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const dated = await Promise.all(names.filter((name) => /^[0-9a-f]{40,64}$/.test(name))
    // One that another run is removing right now counts as the oldest.
    .map(async (name) => ({ name, at: await stat(join(cache, name)).then((s) => s.mtimeMs, () => 0) })));
  return dated.sort((a, b) => b.at - a.at).map(({ name }) => name);
}

/** What earlier trees' files said, by blob. A kept tree another run is removing or that cannot be read is worth nothing
 *  here: its files are read again. */
async function keptFacts(cache: string): Promise<Map<string, FileFacts>> {
  for (const name of await keptTrees(cache)) {
    try {
      return new Map(Object.entries(JSON.parse(await readFile(join(cache, name, "facts.json"), "utf8")) as Record<string, FileFacts>));
    } catch (error) {
      void error; // Reason: the next kept tree, or none, answers; only time is lost.
    }
  }
  return new Map();
}

export interface BuiltCodeMap extends CodeMap { readonly tree: string; readonly cacheHit: boolean; readonly filesRead: number; readonly kept: boolean }

/** The map of `HEAD`'s tree: the kept one, or a new one that reads only the files the newest kept tree did not have. */
async function codeMapOfHead(git: TreeGit, cache: string, mayKeep: boolean): Promise<BuiltCodeMap> {
  const tree = (await git(["rev-parse", "HEAD^{tree}"])).trim();
  const at = join(cache, tree);
  try {
    const [files, edges, about] = await Promise.all(["files.txt", "edges.txt", "about.json"].map((name) => readFile(join(at, name), "utf8")));
    return { ...JSON.parse(about!) as Pick<CodeMap, "fileCount" | "unreadConfigs">, tree, files: files!, edges: edges!, cacheHit: true, filesRead: 0, kept: true };
  } catch (error) {
    void error; // Reason: not kept, or being removed: it is built again from the same tree.
  }
  const listed = await listTree(git);
  const before = await keptFacts(cache);
  const facts = new Map<string, FileFacts>();
  const configs = new Map<string, string>();
  const wanted = listed.filter(({ path, sha }) => {
    const known = READ_SOURCE.test(path) ? before.get(sha) : undefined;
    if (known !== undefined) facts.set(sha, known);
    return CONFIG_FILE.test(path) || (READ_SOURCE.test(path) && known === undefined);
  });
  await eachBlob(git, wanted, (file, text) => {
    if (CONFIG_FILE.test(file.path)) configs.set(file.path, text);
    else facts.set(file.sha, readFileFacts(file.path, text));
  });
  const map = await renderCodeMap(listed, facts, configs);
  const kept = mayKeep && await keepTree(cache, tree, map, facts).then(() => true, (error: unknown) => {
    void error; // Reason: this build has its map; only the next one reads more, and the row says so.
    return false;
  });
  return { ...map, tree, cacheHit: false, filesRead: wanted.length, kept };
}

/** Keeps a new tree's map, and drops the oldest ones past the bound. Written beside its place and moved there whole, so a
 *  reader never sees half of one. */
async function keepTree(cache: string, tree: string, map: CodeMap, facts: ReadonlyMap<string, FileFacts>): Promise<void> {
  const partial = join(cache, `.${tree}.${process.pid}.${systemClock.now()}`);
  await mkdir(partial, { recursive: true });
  try {
    await Promise.all([
      writeFile(join(partial, "files.txt"), map.files), writeFile(join(partial, "edges.txt"), map.edges),
      writeFile(join(partial, "about.json"), JSON.stringify({ fileCount: map.fileCount, unreadConfigs: map.unreadConfigs })),
      writeFile(join(partial, "facts.json"), JSON.stringify(Object.fromEntries(facts))),
    ]);
    await rename(partial, join(cache, tree));
  } finally {
    // After the move this names nothing. When another run kept the same tree first, the move fails and its copy stays.
    await rm(partial, { recursive: true, force: true });
  }
  for (const old of (await keptTrees(cache)).slice(KEPT_TREES)) await rm(join(cache, old), { recursive: true, force: true });
}

/** The one line a prompt carries. It says how to look something up, and never what the map holds. */
export function renderCodeMapLine(taskId: string): string {
  return `- CODE MAP of this repository as your task starts, to search and never to read whole: grep \`^<path>\` in ${CODE_MAP_DIR}/files.txt for what a file is for, ` +
    `its exports and its number of importers, and grep \`^<path> <- \` in ${CODE_MAP_DIR}/edges.txt for every file that imports it, tests included. ` +
    `The source is the authority; never commit the map. ${citation(`plan#${taskId}`)}`;
}

/** The prompt line for a task that gets the map, "" for one that works without it. The side comes from the task's id, so
 *  every lane of a task is on the same one; a pull request that names no task is `PR-<n>` in each lane. Every run writes one
 *  `code_map.staged` or `code_map.unavailable` row with its arm. The directory is added to `info/exclude` before it is
 *  written, so no commit or scope check ever sees it. A map that cannot be built costs the build nothing but its line. */
export async function prepareCodeMapLine(
  task: { id: string },
  context: { stateDir: string; worktreePath: string; repo: string; lane?: "fix" | "review"; git?: TreeGit },
  log: (step: string, fields: Record<string, unknown>) => void,
): Promise<string> {
  const withheld = taskArmWithheld({ taskId: task.id, ...CODE_MAP_ARM });
  // A row without `map_lane` is a build's.
  const drawn = { ...(context.lane === undefined ? {} : { map_lane: context.lane }), arm: withheld ? "withheld" : "offered", arm_unit: TASK_ARM_UNIT, arm_epoch: CODE_MAP_ARM.epoch, arm_share: CODE_MAP_ARM.share };
  if (withheld) {
    log("code_map.staged", drawn);
    return "";
  }
  const started = systemClock.now();
  const dir = join(context.worktreePath, CODE_MAP_DIR);
  try {
    const git = context.git ?? ((args, opts) => hostWorktreeGitAsync(context.worktreePath, args, { ...opts, timeout: GIT_TIMEOUT_MS }));
    // Read off the loop here, and handed over: the exclude's own read of it would block.
    const commonDir = await hostWorktreeGitAsync(context.worktreePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"], { timeout: GIT_TIMEOUT_MS })
      .then((out) => ({ out: out.trim() }), (error: unknown) => ({ error }));
    const excluded = excludeNodeModulesFromGit(context.worktreePath,
      { commonDir: () => { if ("error" in commonDir) throw commonDir.error; return commonDir.out; } }, `/${CODE_MAP_DIR}/`);
    if (excluded === "failed") throw new Error("git exclude not written");
    // A state directory inside the checkout would leave the kept map there as a stray file for the round to commit.
    const toState = relative(context.worktreePath, context.stateDir);
    const map = await codeMapOfHead(git, join(context.stateDir, "cache", "code-map", CACHE_VERSION, encodeURIComponent(context.repo)),
      toState.startsWith("..") || isAbsolute(toState));
    await mkdir(dir, { recursive: true });
    await Promise.all([writeFile(join(dir, "files.txt"), map.files), writeFile(join(dir, "edges.txt"), map.edges)]);
    log("code_map.staged", {
      ...drawn, tree_sha: map.tree, files: map.fileCount, edges: map.edges.split("\n").length - 1,
      bytes: Buffer.byteLength(map.files) + Buffer.byteLength(map.edges), build_ms: systemClock.now() - started,
      cache_hit: map.cacheHit, files_read: map.filesRead, configs_unread: map.unreadConfigs, kept: map.kept,
    });
    return renderCodeMapLine(task.id);
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch((left: unknown) => {
      void left; // deliberate: a half-written map is git-ignored and no prompt names it, so the build may start beside it.
    });
    log("code_map.unavailable", { ...drawn, reason: String((error as Error)?.message ?? error) });
    return "";
  }
}
