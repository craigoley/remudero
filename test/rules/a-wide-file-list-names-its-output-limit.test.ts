// @source-text-subject: every tracked source, script and test file that reads git's file list.
// @census-reads: src/**/*.ts scripts/**/*.mjs scripts/**/*.mts test/**/*.ts
//
// A child process that names no `maxBuffer` may print 1 MiB, and one byte more ends it with ENOBUFS. On 2026-12-29 the names
// of core's tracked files reached 1,048,522 bytes, so every pull request that added a file failed checks it did not touch
// (#25382). A list that grows with the repository therefore names its own limit where it is read.
//
// Judged: a call that lists the whole tree or a whole top folder, straight through node:child_process or through a helper
// of the same file. Not judged: a helper that is imported or handed in, because its limit is set elsewhere.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { parse, type AnyNode } from "acorn";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as precheck from "#scripts/census-precheck.mjs";

function javascriptOf(source: string): string {
  try {
    return stripTypeScriptTypes(source);
  } catch {
    return stripTypeScriptTypes(source, { mode: "transform" }); // a parameter property has no strip-only form
  }
}

type Call = Extract<AnyNode, { type: "CallExpression" }>;

const childrenOf = (node: AnyNode): AnyNode[] => Object.values(node).flat()
  .filter((value): value is AnyNode => typeof (value as AnyNode | null)?.type === "string");

function* within(node: AnyNode): Generator<AnyNode> {
  yield node;
  for (const child of childrenOf(node)) yield* within(child);
}

const textOf = (node: AnyNode | null | undefined): string | undefined =>
  node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;

/** A whole top folder, or a pattern that reaches into one: each grows with the repository. */
const TOP_FOLDER = /^(?::\(glob\))?(?:src|scripts|test|plan)(?:\/?$|\/.*\*)/;

/** Whether these git arguments list the whole tree or a whole top folder. */
function listsWidely(args: AnyNode | undefined): boolean {
  if (args?.type !== "ArrayExpression") return false;
  const words = args.elements.map(textOf);
  // The verb is the first word that is neither a git option nor an option's value: `grep -l ls-files` lists nothing.
  let at = 0;
  while (words[at]?.startsWith("-") === true) at += 2;
  if (words[at] !== "ls-files" && words[at] !== "ls-tree") return false;
  if (words[0] === "--git-dir") return false; // a fixture's bare repository, never this one
  const rest = words.slice(at + 1);
  if (rest.some((word) => word === "--error-unmatch" || word === "--others" || word === "-u")) return false;
  const flags = rest.filter((word) => word?.startsWith("-") === true);
  if (words[at] === "ls-tree" && !flags.some((flag) => /^-\w*r/.test(flag!))) return false;
  // `ls-tree` names a tree before its paths.
  const paths = rest.filter((word) => word?.startsWith("-") !== true).slice(words[at] === "ls-tree" ? 1 : 0);
  return paths.length === 0 || paths.some((path) => path === undefined || TOP_FOLDER.test(path));
}

/** The calls that read a wide file list with Node's default output limit, as they are written. */
function unboundedLists(source: string): string[] {
  const code = javascriptOf(source);
  const program = parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true });
  const nodes = [...within(program)];
  const spawns = new Set(nodes.flatMap((node) => node.type === "ImportDeclaration" && /^(?:node:)?child_process$/.test(String(node.source.value))
    ? node.specifiers.map((it) => it.local.name) : []));
  const helpers = new Map<string, AnyNode>();
  const aliases = new Map<string, string>();
  for (const node of nodes) {
    if (node.type === "FunctionDeclaration" && node.id) helpers.set(node.id.name, node);
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) {
      if (/Function/.test(node.init.type)) helpers.set(node.id.name, node.init);
      // `const run = promisify(execFile)` runs the same child with the same default.
      if (node.init.type === "CallExpression" && node.init.arguments.some((it) => it.type === "Identifier" && spawns.has(it.name))) spawns.add(node.id.name);
    }
    // A parameter whose default is a helper of this file: `(root, git = defaultGit)`.
    if (node.type === "AssignmentPattern" && node.left.type === "Identifier" && node.right.type === "Identifier") aliases.set(node.left.name, node.right.name);
  }
  const nameOf = (call: Call): string | undefined => call.callee.type === "Identifier" ? call.callee.name : undefined;
  const isGitChild = (call: Call): boolean => spawns.has(nameOf(call) ?? "") && textOf(call.arguments[0]) === "git";
  /** An option object that is spelled out and names no limit. One that is handed in or spread may name it. */
  const namesNoLimit = (call: Call): boolean => {
    const options = call.arguments[2];
    if (options === undefined) return true;
    return options.type === "ObjectExpression" && options.properties.every((it) => it.type === "Property" && !(it.key.type === "Identifier" && it.key.name === "maxBuffer"));
  };
  const found = new Set<string>();
  const add = (call: Call): void => void found.add(code.slice(call.start, call.end).replace(/\s+/g, " "));
  for (const node of nodes) {
    if (node.type !== "CallExpression") continue;
    if (isGitChild(node)) {
      if (listsWidely(node.arguments[1]) && namesNoLimit(node)) add(node);
      continue;
    }
    const name = nameOf(node);
    const helper = name === undefined ? undefined : helpers.get(name) ?? helpers.get(aliases.get(name) ?? "");
    if (helper === undefined || !node.arguments.some((it) => listsWidely(it))) continue;
    for (const child of within(helper)) if (child.type === "CallExpression" && isGitChild(child) && namesNoLimit(child) && !listsWidely(child.arguments[1])) add(child);
  }
  return [...found];
}

test("a wide read is found without a limit, through a helper too, and a bounded or narrow one is not", () => {
  const head = 'import { execFileSync, spawnSync } from "node:child_process";\n';
  const found = (line: string): boolean => unboundedLists(head + line).length > 0;
  for (const line of [
    'execFileSync("git", ["ls-files"]);',
    'execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" });',
    'execFileSync("git", ["ls-files", "--", "src", "test"], { cwd: root });',
    'execFileSync("git", ["ls-files", "test/*.test.ts"], { cwd: root });',
    'execFileSync("git", ["ls-files", "--", ...folders], { cwd: root });',
    'spawnSync("git", ["ls-tree", "-r", "--name-only", "HEAD"], { cwd: root });',
    'function git(args: string[]) { return execFileSync("git", args, { cwd: root }); }\ngit(["ls-files"]);',
    'const git = (args: string[], cwd: string) => spawnSync("git", ["-C", cwd, ...args], {});\nfunction list(cwd: string, run = git) { return run(["ls-files", "-z"], cwd); }',
  ]) assert.equal(found(line), true, line);
  for (const line of [
    'execFileSync("git", ["ls-files"], { maxBuffer: 1 << 28 });',
    'execFileSync("git", ["ls-files"], options);',
    'execFileSync("git", ["ls-files", "src/lib/status.ts"], { cwd: root });',
    'execFileSync("git", ["ls-files", "--error-unmatch", "--", path], { cwd: root });',
    'execFileSync("git", ["ls-tree", "HEAD", "--", "plan"], { cwd: root });',
    'execFileSync("git", ["--git-dir", bare, "ls-tree", "-r", "--name-only", branch], { env });',
    'execFileSync("git", ["grep", "-l", "ls-files", "--", "test/*.test.ts"], { cwd: root });',
    'function git(args: string[]) { return execFileSync("git", args, { maxBuffer: 1 << 28 }); }\ngit(["ls-files"]);',
    'function git(args: string[]) { return execFileSync("git", args, { cwd: root }); }\ngit(["status"]);',
    'handedIn(["ls-files"]);',
  ]) assert.equal(found(line), false, line);

  // The author hears of it before the push: the census precheck asks this suite when a changed file reads the file list.
  const suite = "test/rules/a-wide-file-list-names-its-output-limit.test.ts";
  type Row = { testFile: string; trigger(input: { changed: string[]; readHead(path: string): string | null }): boolean };
  const row = (precheck.PRECHECK_PATH_TRIGGERED_SUITES as Row[]).find((it) => it.testFile === suite);
  const asks = (path: string, text: string): boolean | undefined =>
    row?.trigger({ changed: [path], readHead: (file) => file === path ? text : file === suite ? "here" : null });
  assert.equal(asks("src/lib/a.ts", 'execFileSync("git", ["ls-files"]);'), true, "a changed file that reads the list asks it");
  assert.equal(asks("src/lib/a.ts", 'execFileSync("git", ["status"]);'), false, "a changed file that reads no list does not");
  assert.equal(asks("plan/a.yaml", '"ls-files"'), false, "a file that is not code does not");
});

const tracked = execFileSync("git", ["ls-files", "-z", "--", "src", "scripts", "test"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 1 << 28 })
  .split("\0").filter((file) => /\.(?:ts|mts|mjs)$/.test(file) && !file.startsWith("test/fixtures/"));
const readers = tracked.map((file) => [file, readFileSync(join(REPO_ROOT, file), "utf8")] as const).filter(([, source]) => /["']ls-(?:files|tree)["']/.test(source));

test("every wide read of git's file list names its output limit", () => {
  assert.ok(readers.length > 100, `only ${readers.length} files read git's file list, so the search saw too little`);
  const found = readers.flatMap(([file, source]) => unboundedLists(source).map((call) => `${file}: ${call}`));
  assert.deepEqual(found, [], "add `maxBuffer: 1 << 28` to each: the list outgrows Node's 1 MiB default");
});
