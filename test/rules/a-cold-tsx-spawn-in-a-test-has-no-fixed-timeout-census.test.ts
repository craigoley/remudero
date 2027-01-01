// @source-text-subject: every tracked test file, for the fixed timeout around each tsx child it starts.
// @census-reads: test/**/*.ts test/**/*.mts test/**/*.mjs test/**/*.js scripts/cold-tsx-spawn-timeout-baseline.json
//
// A cold `node --import tsx` start takes 7 s on one host and over 30 s on a loaded one, so a fixed timeout around it
// reads `null !== 2` and blames the diff (#15532). The conforming forms are a measured bound or no timeout.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { parse, type AnyNode } from "acorn";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as precheck from "#scripts/census-precheck.mjs";

const SUITE = "test/rules/a-cold-tsx-spawn-in-a-test-has-no-fixed-timeout-census.test.ts";
const BASELINE = "scripts/cold-tsx-spawn-timeout-baseline.json";
const SPAWNS = new Set(["spawnSync", "execFileSync", "spawn", "execFile"]);

type Counts = Record<string, number>;
/** A name's `const` value in one scope; `null` for a parameter or `let`, which hides an outer constant. */
type Scope = Map<string, AnyNode | null>;

const childrenOf = (node: AnyNode): AnyNode[] => Object.values(node).flat()
  .filter((value): value is AnyNode => typeof (value as AnyNode | null)?.type === "string");

function declarations(node: AnyNode): Scope {
  const scope: Scope = new Map();
  if ("params" in node) for (const param of node.params) if (param.type === "Identifier") scope.set(param.name, null);
  const body = node.type === "Program" || node.type === "BlockStatement" ? node.body : [];
  for (const statement of body) {
    const declared = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (declared?.type !== "VariableDeclaration") continue;
    for (const entry of declared.declarations) {
      if (entry.id.type === "Identifier") scope.set(entry.id.name, declared.kind === "const" ? entry.init ?? null : null);
    }
  }
  return scope;
}

const lookup = (name: string, scopes: Scope[]): AnyNode | null =>
  scopes.findLast((scope) => scope.has(name))?.get(name) ?? null;

/** A number written out in the file: a literal, arithmetic on literals, or a `const` bound to either. */
function isFixedNumber(node: AnyNode, scopes: Scope[], depth = 0): boolean {
  if (depth > 5) return false;
  if (node.type === "Literal") return typeof node.value === "number";
  if (node.type === "BinaryExpression") {
    return isFixedNumber(node.left as AnyNode, scopes, depth + 1) && isFixedNumber(node.right, scopes, depth + 1);
  }
  const bound = node.type === "Identifier" ? lookup(node.name, scopes) : null;
  return bound !== null && isFixedNumber(bound, scopes, depth + 1);
}

/** Every string an argv expression spells, in order, following `const` names and spreads. */
function words(node: AnyNode, scopes: Scope[], depth = 0): string[] {
  if (depth > 5) return [];
  if (node.type === "Literal") return typeof node.value === "string" ? [node.value] : [];
  if (node.type === "TemplateElement") return [node.value.raw];
  if (node.type === "Identifier") {
    const bound = lookup(node.name, scopes);
    return bound === null ? [] : words(bound, scopes, depth + 1);
  }
  return childrenOf(node).flatMap((child) => words(child, scopes, depth + 1));
}

/** `--import tsx`, `--import=tsx`, a tsx loader path or the tsx bin. */
const startsTsx = (argv: string[]): boolean => argv.some((word, at) =>
  /(?:--import|--loader)[= ]tsx(?![\w-])|(?:^|[/ ])\.bin\/tsx(?![\w.-])|node_modules\/tsx\//.test(word) ||
  word === "tsx" && ["--import", "--loader", ".bin", undefined].includes(argv[at - 1]));

/** Whether these options name a fixed `timeout`, directly or through a `const` object or a spread. */
function hasFixedTimeout(node: AnyNode, scopes: Scope[], depth = 0): boolean {
  if (depth > 5) return false;
  if (node.type === "Identifier") {
    const bound = lookup(node.name, scopes);
    return bound !== null && hasFixedTimeout(bound, scopes, depth + 1);
  }
  if (node.type !== "ObjectExpression") return false;
  // The last writer wins, so a later measured bound replaces a spread fixed one.
  for (const property of [...node.properties].reverse()) {
    if (property.type === "SpreadElement") {
      if (hasFixedTimeout(property.argument, scopes, depth + 1)) return true;
    } else if (((property.key as { name?: string }).name ?? (property.key as { value?: unknown }).value) === "timeout") {
      return isFixedNumber(property.value, scopes);
    }
  }
  return false;
}

function calleeName(callee: AnyNode): string | undefined {
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && callee.property.type === "Identifier") return callee.property.name;
  // `promisify(execFile)(…)` starts the same child.
  if (callee.type === "CallExpression" && calleeName(callee.callee) === "promisify") return calleeName(callee.arguments[0] as AnyNode);
  return undefined;
}

/** The line of each tsx child in `source` that is started under a fixed timeout. */
function fixedTimeoutSpawns(source: string): number[] {
  if (!source.includes("tsx") || !source.includes("timeout")) return [];
  let code: string;
  try {
    code = stripTypeScriptTypes(source); // keeps every line where it was
  } catch {
    code = stripTypeScriptTypes(source, { mode: "transform" }); // a parameter property has no strip-only form
  }
  const program = parse(code, { ecmaVersion: "latest", sourceType: "module", allowHashBang: true, locations: true });
  const lines: number[] = [];
  const aliases = new Set<string>();
  const visit = (node: AnyNode, outer: Scope[]): void => {
    const scopes = [...outer, declarations(node)];
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init?.type === "CallExpression" &&
        calleeName(node.init.callee) === "promisify" && SPAWNS.has(calleeName(node.init.arguments[0] as AnyNode) ?? "")) {
      aliases.add(node.id.name);
    }
    if (node.type === "CallExpression") {
      const name = calleeName(node.callee) ?? "";
      const [command, ...rest] = node.arguments as AnyNode[];
      if ((SPAWNS.has(name) || aliases.has(name)) && command !== undefined &&
          startsTsx([command, ...rest.slice(0, 1)].flatMap((arg) => words(arg, scopes))) &&
          rest.some((arg) => hasFixedTimeout(arg, scopes))) {
        lines.push(node.loc!.start.line);
      }
    }
    for (const child of childrenOf(node)) visit(child, scopes);
  };
  visit(program, []);
  return lines;
}

/** One message for each file that has more sites than its row, and for each row whose file has none. */
function verdict(sites: Record<string, number[]>, rows: Counts): { grown: string[]; emptied: string[] } {
  return {
    grown: Object.entries(sites).filter(([file, lines]) => lines.length > (rows[file] ?? 0))
      .map(([file, lines]) => `${file}:${lines.join(",")}: ${lines.length} fixed timeout(s) around a tsx child, baseline ${rows[file] ?? 0}`),
    emptied: Object.keys(rows).filter((file) => (sites[file]?.length ?? 0) === 0).sort(),
  };
}

/** Rows above the merge base's. A moved file keeps its old row's allowance. */
function grownRows(rows: Counts, base: Counts, renamedFrom: Record<string, string> = {}): string[] {
  return Object.keys(rows).filter((file) => rows[file]! > (base[file] ?? base[renamedFrom[file] ?? ""] ?? 0)).sort();
}

const git = (args: string[]) => spawnSync("git", args, { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 1 << 28 });
const rowsOf = (text: string): Counts => (JSON.parse(text) as { files: Counts }).files;
const baselineRows = (): Counts => rowsOf(readFileSync(join(REPO_ROOT, BASELINE), "utf8"));

function liveSites(): Record<string, number[]> {
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "test"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 1 << 28 })
    .split("\0").filter((file) => /\.(?:[cm]?ts|[cm]?js)$/.test(file));
  assert.ok(tracked.length > 500, `only ${tracked.length} test files listed, so the walk saw too little`);
  return Object.fromEntries(tracked.map((file) => [file, fixedTimeoutSpawns(readFileSync(join(REPO_ROOT, file), "utf8"))] as const)
    .filter(([, lines]) => lines.length > 0));
}

test("no test file adds a fixed timeout around a cold tsx spawn", () => {
  const { grown } = verdict(liveSites(), baselineRows());
  assert.deepEqual(grown, [], `drop the timeout, or compute it from a measured spawn; ${BASELINE} may only shrink`);
});

test("W1-T11158 criterion 2: the baseline only shrinks — no emptied row, and no row above the merge base's", (t) => {
  const rows = baselineRows();
  assert.deepEqual(verdict(liveSites(), rows).emptied, [], `remove these rows from ${BASELINE}: their files have no site`);
  const mergeBase = git(["merge-base", "HEAD", "origin/main"]);
  if (mergeBase.status !== 0) return t.skip(`origin/main is not resolvable here (${mergeBase.stderr.trim()})`);
  const base = mergeBase.stdout.trim();
  const shown = git(["show", `${base}:${BASELINE}`]);
  if (shown.status !== 0) return; // the merge base predates the census
  const moved = git(["diff", "--name-status", "--diff-filter=R", "-M", base, "--", "test"]);
  assert.equal(moved.status, 0, moved.stderr);
  const renamedFrom = Object.fromEntries(moved.stdout.split("\n").filter(Boolean).map((line) => line.split("\t"))
    .map(([, from, to]) => [to!, from!]));
  assert.deepEqual(grownRows(rows, rowsOf(shown.stdout), renamedFrom), [], `${BASELINE} may only shrink`);
});

const HEAD = 'import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";\n';
const sitesIn = (line: string): number => fixedTimeoutSpawns(HEAD + line).length;

test("each way of starting tsx under a fixed timeout is counted", () => {
  for (const line of [
    'spawnSync(process.execPath, ["--import", "tsx", "a.ts"], { timeout: 30000 });',
    'execFileSync(process.execPath, ["--import=tsx", "a.ts"], { timeout: 30_000 });',
    'spawn(process.execPath, ["--import", import.meta.resolve("tsx"), "a.ts"], { timeout: 30 * 1000 });',
    'execFile(process.execPath, ["--loader", "/r/node_modules/tsx/dist/loader.mjs"], { timeout: 1 }, () => {});',
    'spawnSync(join(root, "node_modules", ".bin", "tsx"), ["a.ts"], { timeout: 1 });',
    'spawnSync("node_modules/.bin/tsx", ["a.ts"], { timeout: 1 });',
    'spawnSync("bash", ["-c", "node --import tsx a.ts"], { timeout: 1 });',
    'const BOUND = 30_000;\nspawnSync("node", ["--import", "tsx"], { timeout: BOUND });',
    'const timeout = 5;\nspawnSync("node", ["--import", "tsx"], { timeout });',
    'const ARGS = ["--import", "tsx"];\nconst OPTS = { timeout: 5 };\nspawnSync("node", [...ARGS, "a.ts"], { ...OPTS });',
    'const run = promisify(execFile);\nrun("node", ["--import", "tsx"], { timeout: 5 });',
    'childProcess.spawnSync("node", ["--import", "tsx"], { timeout: 5 });',
  ]) assert.equal(sitesIn(line), 1, line);
});

test("W1-T11158 criterion 2: a measured timeout, no timeout, or no tsx is not counted", () => {
  for (const line of [
    'spawnSync("node", ["--import", "tsx"], { timeout: slowest * 8 });',
    'const bound = measure() * 3;\nspawnSync("node", ["--import", "tsx"], { timeout: bound });',
    'const bound = 5;\nfunction run(bound) { spawnSync("node", ["--import", "tsx"], { timeout: bound }); }',
    'const OPTS = { timeout: 5 };\nspawnSync("node", ["--import", "tsx"], { ...OPTS, timeout: measured });',
    'spawnSync("node", ["--import", "tsx"], { encoding: "utf8" });',
    'spawnSync("node", ["a.mjs", "tsx"], { timeout: 5 });',
    'spawnSync("git", ["status"], { timeout: 5 });',
    'handedIn("node", ["--import", "tsx"], { timeout: 5 });',
  ]) assert.equal(sitesIn(line), 0, line);
});

test("a count over its row names file and line, a fallen count passes, and an emptied or grown row is refused", () => {
  assert.deepEqual(verdict({ "test/a.test.ts": [4, 9] }, { "test/a.test.ts": 1 }).grown,
    ["test/a.test.ts:4,9: 2 fixed timeout(s) around a tsx child, baseline 1"]);
  assert.deepEqual(verdict({ "test/a.test.ts": [4] }, { "test/a.test.ts": 2 }), { grown: [], emptied: [] });
  assert.deepEqual(verdict({}, { "test/a.test.ts": 2 }).emptied, ["test/a.test.ts"]);
  assert.deepEqual(grownRows({ a: 2, b: 1 }, { a: 1 }), ["a", "b"]);
  assert.deepEqual(grownRows({ moved: 1 }, { a: 1 }, { moved: "a" }), []);
});

test("the census precheck asks this suite when a changed test or the baseline can move it", () => {
  type Row = { testFile: string; trigger(input: { changed: string[]; readHead(path: string): string | null }): boolean };
  const row = (precheck.PRECHECK_PATH_TRIGGERED_SUITES as Row[]).find((it) => it.testFile === SUITE);
  assert.ok(SUITE in precheck.PRECHECK_PARITY, "PRECHECK_PARITY models the census");
  const asks = (path: string, text: string): boolean | undefined =>
    row?.trigger({ changed: [path], readHead: (file) => file === path ? text : file === SUITE ? "here" : null });
  assert.equal(asks("test/a.test.ts", 'spawnSync("node", ["--import", "tsx"], { timeout: 5 })'), true);
  assert.equal(asks(BASELINE, "{}"), true);
  assert.equal(asks("test/a.test.ts", "assert.ok(true)"), false);
  assert.equal(asks("src/a.ts", "tsx timeout"), false);
});
