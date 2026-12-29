#!/usr/bin/env node
// scripts/test-location-codemod.mjs — W1-T9864: make a test file LOCATION-FREE, as a content-only edit.
//
// WHY. A test's relative imports (`../src/x.js`, `./helpers/y.js`) encode its folder depth, so moving it
// rewrites its content and git stops pairing the move as a rename past ~1,100 files. package.json
// declares `#src/*`, `#scripts/*` and `#test/*` subpath imports; this codemod rewrites each relative
// specifier that lands in src/, scripts/ or test/ to its alias, so a later move is a PURE RENAME.
//
// WHAT IT REWRITES (static `from`, side-effect `import "x"`, and dynamic `import("x")`):
//   ../src/lib/x.js       -> #src/lib/x.js
//   ../scripts/y.mjs      -> #scripts/y.mjs
//   ./helpers/z.js, ./sibling.js, ../test/q.js -> #test/<path from test/>
//   workspace modules with a public runtime export use that package specifier.
//   a FIRST LINE `// test/<own-name>.test.ts` self-path comment is removed (it is false after a move).
//   repo-root expressions, fixture directories and new URL(path, import.meta.url) use the shared root.
// WHAT IT LISTS AND NEVER GUESSES: a relative specifier that leaves src/scripts/test (package.json, bin,
// packages), import-like text INSIDE a string or template literal (source a test writes to a scratch file, hands
// to `--eval` or feeds a recognizer: it resolves from where that code runs, not from the test's folder),
// self URLs, fixture strings and test/<name> strings (often test data). Rooted __dirname names are also
// reported by the conservative text scan; their initializer no longer depends on the test's location.
//
// USAGE: node scripts/test-location-codemod.mjs [--folder <name> ...] [--files <list-file>] [--write] [file ...]
//   --folder <name>  every test the placement table (scripts/test-placement/test-folders.tsv, W1-T9874) maps to
//                    <name> or a sub-folder. Moved tests keep their reviewed assignment; new tests use placeTest.
//                    When the table is absent the folder selects nothing and says so.
//   --files <path>   a newline-separated list of test files.
//   --write          write the rewrite in place; without it the codemod only reports (a dry run).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseSync } from "@swc/core";
import { repoRoot } from "./lib/repo-root.mjs";
import { rewriteSource as rewriteRepoRoot } from "./test-repo-root-codemod.mjs";

/** The specifier of a static `from "x"`, a side-effect `import "x"`, or a dynamic `import("x")`. */
const SPECIFIER_RE = /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(["'])(\.{1,2}\/[^"'\n]*)\2/g;

/** The same shape as an ERE for `git grep -E` — POSIX classes, no `\s`/`\b`, which a POSIX engine drops silently. */
export const LOCATION_RELATIVE_ERE = "(from|import)[[:space:]]*\\(?[[:space:]]*[\"']\\.{1,2}/";

/**
 * True for a path under a scratch directory some test makes INSIDE test/ (`.tmp-*`, `proof-status-*`). Such a
 * directory is untracked and exists only while its owner runs, so a count that walks the working tree must not
 * see it: a sibling test in the same shard makes it appear and vanish between two reads.
 */
export function isTransientTestPath(path) {
  return /(^|\/)(\.tmp-[^/]*|proof-status-[^/]*)\//.test(path);
}

/** True when `text` carries at least one location-relative import specifier. */
export function hasLocationRelativeSpecifier(text) {
  return new RegExp(SPECIFIER_RE.source).test(text);
}

const ALIASES = [
  ["src/", "#src/"],
  ["scripts/", "#scripts/"],
  ["test/", "#test/"],
];

/** The alias for a repo-relative target path, or null when the target is outside src/scripts/test. */
export function aliasFor(target) {
  for (const [dir, alias] of ALIASES) if (target.startsWith(dir) && target.length > dir.length) return alias + target.slice(dir.length);
  return null;
}

function workspaceAliasFor(target, root) {
  const directory = /^packages\/[^/]+\//.exec(target)?.[0];
  if (!directory) return null;
  const manifestPath = resolve(root, directory, "package.json");
  if (!existsSync(manifestPath)) return null;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (typeof manifest.name !== "string") return null;
  for (const [subpath, entry] of Object.entries(manifest.exports ?? {})) {
    const runtime = typeof entry === "string" ? entry : entry?.import;
    if (!subpath.startsWith(".") || typeof runtime !== "string") continue;
    if (posix.normalize(posix.join(directory, runtime)).replace(/\.ts$/, ".js") === target) return manifest.name + subpath.slice(1);
  }
  return null;
}

/** Lines whose text reads a path at runtime in a location-dependent way. Reported, never rewritten. */
const RUNTIME_SHAPES = [
  [/import\.meta\.(url|dirname|filename)|__dirname|__filename/, "path derived from the file's own location"],
  [/["'`](\.\/)?fixtures\//, "runtime read of ./fixtures"],
  [/["'`]test\/[A-Za-z0-9_./-]+\.test\.ts["'`]/, "read of another test by its test/<name> path"],
];

/**
 * A mask over `text`: 1 where a character sits inside a string literal or the text part of a template literal,
 * 0 in code and comments. A `from "../x"` there is DATA — source a test writes to a scratch file, hands to
 * `--eval`, or feeds a recognizer — and resolves from wherever that code runs, never from the test's folder,
 * so the codemod must not rewrite it. Template `${…}` substitutions are code again; a regex literal is skipped
 * whole so a quote inside it does not open a string.
 */
export function stringLiteralMask(text) {
  let tree;
  try {
    tree = parseSync(text, { syntax: "typescript", tsx: true });
  } catch (error) {
    // Legacy callers also supply incomplete snippets; retain their lexical treatment on syntax errors.
    if (error.code !== "GenericFailure") throw error;
    return snippetLiteralMask(text);
  }
  const bytes = Buffer.from(text);
  const mask = new Uint8Array(text.length);
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (["StringLiteral", "TemplateElement", "RegExpLiteral"].includes(node.type)) {
      // SWC spans count UTF-8 bytes; replace() offsets count UTF-16 code units.
      const start = bytes.subarray(0, node.span.start - 1).toString().length;
      const end = bytes.subarray(0, node.span.end - 1).toString().length;
      mask.fill(1, start, end);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  visit(tree);
  return mask;
}

function snippetLiteralMask(text) {
  const n = text.length;
  const mask = new Uint8Array(n);
  let i = 0;
  const mark = (from, to) => mask.fill(1, from, Math.min(to, n));
  function quoted(q) {
    const start = i;
    i += 1;
    while (i < n && text[i] !== q && text[i] !== "\n") i += text[i] === "\\" ? 2 : 1;
    i = Math.min(i + 1, n);
    mark(start, i);
  }
  function template() {
    while (i < n) {
      const c = text[i];
      if (c === "\\") { mark(i, i + 2); i += 2; continue; }
      if (c === "`") { i += 1; return; }
      if (c === "$" && text[i + 1] === "{") { i += 2; code(true); i += 1; continue; }
      mark(i, i + 1);
      i += 1;
    }
  }
  function regex() {
    let inClass = false;
    i += 1;
    while (i < n && text[i] !== "\n") {
      const c = text[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "[") inClass = true;
      else if (c === "]") inClass = false;
      else if (c === "/" && !inClass) { i += 1; break; }
      i += 1;
    }
    while (i < n && /[a-z]/i.test(text[i])) i += 1;
  }
  function code(untilBrace) {
    let depth = 0;
    let prev = "";
    while (i < n) {
      const c = text[i];
      const d = text[i + 1];
      if (c === "/" && d === "/") { while (i < n && text[i] !== "\n") i += 1; continue; }
      if (c === "/" && d === "*") { const end = text.indexOf("*/", i + 2); i = end < 0 ? n : end + 2; continue; }
      if (c === '"' || c === "'") { quoted(c); prev = c; continue; }
      if (c === "`") { i += 1; template(); prev = "`"; continue; }
      if (c === "/" && (prev === "" || "(,=:[!&|?{};<>+-*%~^".includes(prev) || /\b(return|typeof|case|in|of|delete|void|throw|new|else|do)\s*$/.test(text.slice(Math.max(0, i - 12), i)))) {
        regex();
        prev = "/";
        continue;
      }
      if (untilBrace) {
        if (c === "{") depth += 1;
        else if (c === "}") { if (depth === 0) return; depth -= 1; }
      }
      if (!/\s/.test(c)) prev = c;
      i += 1;
    }
  }
  code(false);
  return mask;
}

/**
 * Rewrite one test file's content.
 * @param {string} text   the file's source
 * @param {string} file   repo-relative posix path of the file (its depth decides what each specifier resolves to)
 * @returns {{ text: string, rewritten: number, selfPathRemoved: boolean, runtimeRewritten: number, unresolved: string[] }}
 */
export function rewriteSource(text, file, root = repoRoot()) {
  const dir = posix.dirname(file);
  const unresolved = [];
  let rewritten = 0;
  const inString = stringLiteralMask(text);
  const out = text.replace(SPECIFIER_RE, (whole, lead, quote, spec, offset) => {
    if (inString[offset] === 1) {
      unresolved.push(`${spec} (import-like text inside a string or template literal — data, left as written)`);
      return whole;
    }
    const target = posix.normalize(posix.join(dir, spec));
    const alias = aliasFor(target) ?? workspaceAliasFor(target, root);
    if (alias === null) {
      unresolved.push(`${spec} (leaves src/, scripts/ and test/)`);
      return whole;
    }
    rewritten += 1;
    return `${lead}${quote}${alias}${quote}`;
  });
  const selfPath = new RegExp(`^//[ \\t]*${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[ \\t]*\\r?\\n`);
  const selfPathRemoved = selfPath.test(out);
  const withoutSelfPath = selfPathRemoved ? out.replace(selfPath, "") : out;
  const rooted = rewriteRuntimePaths(withoutSelfPath, file);
  const final = placeRootImports(recognizableRootNames(rooted.text), file);
  for (const line of final.split("\n")) {
    if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
    for (const [re, why] of RUNTIME_SHAPES) if (re.test(line)) unresolved.push(`${why}: ${line.trim().slice(0, 100)}`);
  }
  return { text: final, rewritten, selfPathRemoved, runtimeRewritten: rooted.rewritten, unresolved };
}

/** Placement recognizes REPO_ROOT in an expression, including an imported alias. */
function recognizableRootNames(source) {
  const names = new Map(["test", "location"].flatMap((kind) => {
    const old = `__${kind}RepoRoot`;
    return source.includes(`import { REPO_ROOT as ${old} } from "#test/helpers/repo-root.js";`)
      ? [[old, `__${kind}REPO_ROOT`]] : [];
  }));
  if (source.includes("function __locationURLBase() {")) names.set("__locationURLBase", "__locationREPO_ROOT_URL");
  if (!names.size) return source;
  const inString = stringLiteralMask(source);
  return source.replace(/\b__(?:(?:test|location)RepoRoot|locationURLBase)\b/g, (name, offset) => inString[offset] ? name : names.get(name) ?? name);
}

/** Header markers and an import's @ts-ignore must keep their original targets. */
function placeRootImports(source, file) {
  const shebang = source.startsWith("#!") ? source.indexOf("\n") + 1 : 0;
  const prefix = /^(?:(?:import \{ (?:REPO_ROOT as __(?:test|location)(?:RepoRoot|REPO_ROOT)|pathToFileURL as __locationPathToFileURL|join as __locationJoin) \} from "(?:#test\/helpers\/repo-root\.js|node:url|node:path)";\n)|(?:function __location(?:URLBase|REPO_ROOT_URL)\(\) \{[^\n]+\}\n))+/.exec(source.slice(shebang))?.[0];
  if (!prefix) return source;
  const rest = source.slice(0, shebang) + source.slice(shebang + prefix.length);
  const bytes = Buffer.from(rest);
  const tree = parseSync(rest, { syntax: "typescript", tsx: file.endsWith(".tsx") });
  const lastImport = tree.body.filter((node) => node.type === "ImportDeclaration").at(-1);
  const insertion = lastImport ? lastImport.span.end - 1 : tree.body.length ? tree.body[0].span.start - 1 : bytes.length;
  const added = lastImport ? `\n${prefix.trimEnd()}` : prefix;
  return Buffer.concat([bytes.subarray(0, insertion), Buffer.from(added), bytes.subarray(insertion)]).toString();
}

/** Keep fixture directories and URL bases fixed when their calling test changes folders. */
function rewriteRuntimePaths(source, file) {
  const original = source;
  if (!/import\.meta\.|__dirname/.test(source)) return { text: source, rewritten: 0 };
  let tree;
  try { tree = parseSync(source, { syntax: "typescript", tsx: file.endsWith(".tsx") }); }
  catch (error) {
    if (error.code !== "GenericFailure") throw error;
    return { text: source, rewritten: 0 };
  }
  source = rewriteRepoRoot(source, file).source;
  tree = parseSync(source, { syntax: "typescript", tsx: file.endsWith(".tsx") });
  const bytes = Buffer.from(source);
  const text = (node) => bytes.subarray(node.span.start - 1, node.span.end - 1).toString();
  const imports = new Map();
  for (const item of tree.body) {
    if (item.type !== "ImportDeclaration") continue;
    for (const spec of item.specifiers) if (spec.type === "ImportSpecifier") {
      imports.set(spec.local.value, [item.source.value.replace(/^node:/, ""), spec.imported?.value ?? spec.local.value]);
    }
  }
  const called = (node, module, name) => node?.type === "CallExpression" && node.arguments.length === 1
    && node.callee.type === "Identifier" && imports.get(node.callee.value)?.join(":") === `${module}:${name}`;
  const meta = (node, key) => node?.type === "MemberExpression" && text(node).replace(/\s+/g, "") === `import.meta.${key}`;
  const args = (node) => node.arguments.map((arg) => arg.expression);
  const edits = [];
  let url = false;
  const directory = posix.dirname(file);
  const rootName = "__locationREPO_ROOT";
  const urlName = "__locationPathToFileURL";
  const joinName = [...imports].find(([, entry]) => entry.join(":") === "path:join")?.[0] ?? "__locationJoin";
  // A colliding user binding is reported by the ordinary unresolved scan, never overwritten.
  if (new RegExp(`\\b(${rootName}|${urlName}|__locationJoin|__locationREPO_ROOT_URL)\\b`).test(source)) return { text: source, rewritten: 0 };
  const rooted = directory === "." ? rootName : `${joinName}(${rootName}, ${JSON.stringify(directory)})`;
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    let replacement;
    if (meta(node, "dirname") || (called(node, "path", "dirname") && called(args(node)[0], "url", "fileURLToPath")
      && meta(args(args(node)[0])[0], "url"))) replacement = rooted;
    else if (node.type === "NewExpression" && node.callee.value === "URL" && args(node).length === 2 && meta(args(node)[1], "url")) {
      // Keep URL objects (and dynamic URL arguments), including trailing slash, encoding, query and fragment semantics.
      const base = args(node)[1];
      edits.push({ start: base.span.start - 1, end: base.span.end - 1, replacement: "__locationREPO_ROOT_URL()" });
      url = true;
      return;
    }
    if (replacement !== undefined) {
      edits.push({ start: node.span.start - 1, end: node.span.end - 1, replacement });
      return;
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  };
  visit(tree);
  let output = bytes;
  for (const edit of edits.toSorted((a, b) => b.start - a.start)) {
    output = Buffer.concat([output.subarray(0, edit.start), Buffer.from(edit.replacement), output.subarray(edit.end)]);
  }
  let prefix = edits.length ? `import { REPO_ROOT as ${rootName} } from "#test/helpers/repo-root.js";\n` : "";
  if (url) prefix += `import { pathToFileURL as ${urlName} } from "node:url";\n`;
  if (edits.length && directory !== "." && joinName === "__locationJoin") prefix += 'import { join as __locationJoin } from "node:path";\n';
  if (url) prefix += `function __locationREPO_ROOT_URL() { return ${urlName}(${rooted} + "/"); }\n`;
  const rewritten = output.toString();
  const insertion = rewritten.startsWith("#!") ? rewritten.indexOf("\n") + 1 : 0;
  return { text: rewritten.slice(0, insertion) + prefix + rewritten.slice(insertion), rewritten: edits.length + (source !== original ? 1 : 0) };
}

/** The placement step of {@link folderMembers}, run in a child `node --import tsx` so src/lib/test-placement.ts
 *  loads as ESM. This module must stay synchronous and loadable with require() (src/lib/added-test-alias-rewrite.ts
 *  loads it that way), so it cannot await tsImport at top level. tsx's CommonJS api is not an option either: it
 *  compiles the src graph as CommonJS and plants <define:import.meta> sources in coverage (W1-T9565). */
const PLACEMENT_CHILD = `
import { randomUUID } from "node:crypto";
import { posix } from "node:path";
const [placementUrl, root, folders] = JSON.parse(process.argv[1]);
const { loadPlacementData, populationFor, placeFeatures } = await import(placementUrl);
const selected = (destination) => folders.some((name) => destination === name || destination?.startsWith(name + "/"));
const data = loadPlacementData(root);
const { population, features } = populationFor(root, data, randomUUID());
const reviewed = new Map(data.folders.map((row) => [posix.basename(row.testPath), row.folder]));
const members = [...features].filter(([file, feature]) =>
  selected(reviewed.get(posix.basename(file)) ?? placeFeatures(feature, data.map, population).folder)).map(([file]) => file);
process.stdout.write(JSON.stringify(members));
`;

/** The tests a placement table maps to `folder`; null when the table does not exist yet. */
export function folderMembers(folder, root = repoRoot()) {
  const tsv = resolve(root, "scripts/test-placement/test-folders.tsv");
  if (!existsSync(tsv)) return null;
  const folders = Array.isArray(folder) ? folder : [folder];
  const selected = (destination) => folders.some((name) => destination === name || destination?.startsWith(`${name}/`));
  const members = [];
  for (const line of readFileSync(tsv, "utf8").split("\n")) {
    const [file, dest] = line.split("\t");
    if (file && selected(dest)) members.push(file);
  }
  const map = resolve(root, "scripts/test-placement/subsystem-map.json");
  if (!existsSync(map)) return members.filter((file) => existsSync(resolve(root, file)));
  const placementUrl = pathToFileURL(resolve(repoRoot(), "src/lib/test-placement.ts")).href;
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const out = execFileSync(process.execPath,
    ["--import", "tsx", "--input-type=module", "--eval", PLACEMENT_CHILD, JSON.stringify([placementUrl, root, folders])],
    { cwd: repoRoot(), env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(out);
}

function parseArgs(argv) {
  const opts = { folders: [], listFile: null, write: false, files: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--folder") opts.folders.push(argv[(i += 1)]);
    else if (a === "--files") opts.listFile = argv[(i += 1)];
    else if (a === "--write") opts.write = true;
    else opts.files.push(a);
  }
  return opts;
}

export function main(argv, root = repoRoot()) {
  const opts = parseArgs(argv);
  const files = [...opts.files];
  if (opts.listFile) files.push(...readFileSync(opts.listFile, "utf8").split("\n").filter(Boolean));
  if (opts.folders.length) {
    const members = folderMembers(opts.folders, root);
    if (members === null) process.stderr.write(`--folder ${opts.folders.join(", ")}: scripts/test-placement/test-folders.tsv does not exist yet — selects no test\n`);
    else files.push(...members);
  }
  let changed = 0;
  for (const raw of new Set(files)) {
    const file = relative(root, resolve(root, raw)).split("\\").join("/");
    const abs = resolve(root, file);
    const source = readFileSync(abs, "utf8");
    const result = rewriteSource(source, file, root);
    for (const item of result.unresolved) process.stdout.write(`UNRESOLVED ${file}: ${item}\n`);
    if (result.text === source) continue;
    changed += 1;
    if (opts.write) writeFileSync(abs, result.text);
    process.stdout.write(`${opts.write ? "REWROTE" : "WOULD REWRITE"} ${file}: ${result.rewritten} specifier(s)${result.selfPathRemoved ? ", self-path line removed" : ""}${result.runtimeRewritten ? ", runtime paths rooted" : ""}\n`);
  }
  process.stdout.write(`${changed} of ${files.length} file(s) ${opts.write ? "rewritten" : "would change"}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
