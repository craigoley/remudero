#!/usr/bin/env node
// Finds imports and locals that nothing uses, the way CodeQL's js/unused-local-variable counts them, and removes the
// imports. The compiler alone is not enough: it counts a name spelled only in a doc comment's {@link} as used.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isImportDeclaration, isNamedImports } from "typescript/ast/is";
import { serverFS } from "typescript/fs";
import { API } from "typescript/sync";
import { isMainModule, parseArgv } from "./lib/argv.mjs";
import { REPO_ROOT } from "./lib/repo-root.mjs";

/** TS6133 a value never read, TS6192 a whole import unused, TS6196 a type never used, TS6198 a whole pattern unused. */
const UNUSED_CODES = new Set([6133, 6192, 6196, 6198]);
const CHECKED = /^(?:src|scripts|packages\/[^/]+\/src)\/.*\.(?:ts|mjs)$/;
/** The files this check reads: CodeQL reads the same ones, since its config leaves out only test/. */
export const isCheckedSource = path => CHECKED.test(path) && !/\.d\.m?ts$/.test(path);
/** Same length, so every position still fits the file on disk. */
const withoutDocReferences = text => text.replace(/@(?=(?:link|linkcode|linkplain|see)\b)/g, "#");

/** The text left after the unused names go. An import statement with no name left goes whole. */
function withoutUnusedImports(text, source, unused) {
  const dead = name => unused.some(({ start, end }) => start <= name.getStart(source) && name.end <= end);
  const cuts = [];
  for (const statement of source.statements) {
    if (!isImportDeclaration(statement) || !statement.importClause) continue;
    const { name, namedBindings } = statement.importClause;
    const named = namedBindings && isNamedImports(namedBindings) ? [...namedBindings.elements] : [];
    const kept = named.filter(element => !dead(element.name));
    const others = [name, namedBindings && !isNamedImports(namedBindings) ? namedBindings.name : undefined].filter(Boolean);
    if (kept.length === named.length && !others.some(dead)) continue;
    if (kept.length === 0 && others.every(dead)) {
      const start = statement.getStart(source);
      cuts.push([start, text[statement.end] === "\n" ? statement.end + 1 : statement.end]);
      continue;
    }
    if (name && namedBindings && dead(name)) cuts.push([name.getStart(source), namedBindings.getStart(source)]);
    if (kept.length === 0) {
      if (name && !dead(name)) cuts.push([name.end, namedBindings.end]);
      continue;
    }
    let previous;
    for (let i = 0; i < named.length; i++) {
      if (kept.includes(named[i])) { previous = named[i]; continue; }
      const next = named[i + 1];
      if (next) cuts.push([named[i].getStart(source), next.getStart(source)]);
      else cuts.push([previous.end, named[i].end]);
    }
  }
  // The last dead names of a list end in one cut from the last kept name; an earlier cut may lie inside it.
  const merged = [];
  for (const cut of cuts.sort((a, b) => a[0] - b[0] || b[1] - a[1])) {
    const last = merged.at(-1);
    if (last && cut[0] < last[1]) last[1] = Math.max(last[1], cut[1]);
    else merged.push([...cut]);
  }
  return merged.reduceRight((out, [start, end]) => out.slice(0, start) + out.slice(end), text);
}

/**
 * Every unused import and local in `files`, with the text each file has once its unused imports are gone.
 * `read` answers a file's text, so a caller can ask about another version of it.
 */
export function unusedDeclarations(root, files, read = path => readFileSync(join(root, path), "utf8")) {
  if (files.length === 0) return [];
  const texts = new Map(files.map(file => [resolve(root, file), read(file)]));
  const configPath = join(root, ".unused-imports.tsconfig.json");
  const config = JSON.stringify({
    extends: "./tsconfig.json",
    compilerOptions: { noUnusedLocals: true, noEmit: true, allowJs: true, checkJs: true },
    files: [...texts.keys()],
    include: [],
  });
  const api = new API({
    cwd: root,
    fs: {
      directoryExists: serverFS.useOS, getAccessibleEntries: serverFS.useOS, realpath: serverFS.useOS, stat: serverFS.useOS,
      writeFile: serverFS.noop, removeFile: serverFS.noop,
      fileExists: file => file === configPath ? true : serverFS.useOS,
      readFile: file => file === configPath ? config : texts.has(file) ? withoutDocReferences(texts.get(file)) : serverFS.useOS,
    },
  });
  try {
    using snapshot = api.createSnapshot({ openProjects: [configPath] });
    const project = snapshot.getConfiguredProject(configPath);
    if (!project) throw new Error("the compiler did not load the unused-import project");
    return files.flatMap(file => {
      const path = resolve(root, file);
      const text = texts.get(path);
      const source = project.program.getSourceFile(path);
      if (!source) throw new Error(`the compiler did not load ${file}`);
      const found = project.program.getSemanticDiagnostics(path)
        .filter(diagnostic => UNUSED_CODES.has(diagnostic.code))
        .map(diagnostic => ({ start: diagnostic.pos, end: diagnostic.end, line: text.slice(0, diagnostic.pos).split("\n").length, message: diagnostic.text }));
      return found.length === 0 ? [] : [{ file, found, fixed: withoutUnusedImports(text, source, found) }];
    });
  } finally {
    api.close();
  }
}

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });

/** The checked files that differ from where this branch left `base`, with uncommitted and new files. */
export function changedSources(root, base) {
  const from = git(root, ["merge-base", base, "HEAD"]).trim();
  const lines = [git(root, ["diff", "--name-only", "--diff-filter=d", from]), git(root, ["ls-files", "--others", "--exclude-standard"])];
  const paths = lines.join("\n").split("\n").filter(path => isCheckedSource(path) && existsSync(join(root, path)));
  return { from, files: [...new Set(paths)].sort() };
}

/** Only what this branch adds: a name that was already unused where the branch started is not its concern. */
export function addedUnusedDeclarations(root, base) {
  const { from, files } = changedSources(root, base);
  const now = unusedDeclarations(root, files);
  if (now.length === 0) return [];
  const before = new Map();
  const old = new Set(git(root, ["ls-tree", "-r", "--name-only", from, "--", ...now.map(({ file }) => file)]).split("\n").filter(Boolean));
  for (const { file, found } of unusedDeclarations(root, [...old], path => git(root, ["show", `${from}:${path}`]))) {
    before.set(file, new Set(found.map(({ message }) => message)));
  }
  return now.map(entry => ({ ...entry, found: entry.found.filter(({ message }) => !before.get(entry.file)?.has(message)) }))
    .filter(({ found }) => found.length > 0);
}

const HELP = `Usage: node scripts/unused-imports.mjs [--base <ref> | --all] [--fix] [--root <dir>]
Names each unused import and local that this branch adds under src/, scripts/ and packages/*/src/.
  --base <ref>  what the branch is compared with (default origin/main)
  --all         every checked file, not only what the branch adds
  --fix         remove the unused imports of each file it names; an unused local is named and left to you
Exit 0 clean, 1 a name to remove, 2 could not measure.`;

export function main(argv) {
  const { values, helpRequested } = parseArgv(argv, { base: { type: "string", default: "origin/main" }, all: { type: "boolean" },
    fix: { type: "boolean" }, root: { type: "string", default: REPO_ROOT } }, { helpText: HELP });
  if (helpRequested) return 0;
  const root = resolve(values.root);
  const read = () => values.all ? unusedDeclarations(root, git(root, ["ls-files"]).split("\n").filter(isCheckedSource))
    : addedUnusedDeclarations(root, values.base);
  let entries = read();
  if (values.fix && entries.length > 0) {
    for (const { file, fixed } of entries) {
      if (fixed === readFileSync(join(root, file), "utf8")) continue;
      writeFileSync(join(root, file), fixed);
      console.log(`fixed ${file}`);
    }
    entries = read();
  }
  for (const { file, found } of entries) for (const { line, message } of found) console.log(`${file}:${line} ${message}`);
  if (entries.length > 0) console.error("Remove each name above. `node scripts/unused-imports.mjs --fix` removes the imports.");
  return entries.length > 0 ? 1 : 0;
}

if (isMainModule(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`unused-imports: could not measure: ${String(error?.message ?? error)}`);
    process.exitCode = 2;
  }
}
