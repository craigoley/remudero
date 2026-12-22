// W1-T17903: Node's stack formatter parses the bundled daemon's 14 MB source map at the first formatted stack and keeps
// every mapping, about 255 MiB of heap, until the daemon exits. src/lib/bundle-stack-map.ts keeps an index instead.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { appendFileSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { daemonCommand } from "#src/cli/commands/daemon.js";
import { installBundleStackMap, installOwnBundleStackMap, readsOwnSourceMap, SourceMapIndex } from "#src/lib/bundle-stack-map.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "rmd-t17903-")));
after(() => rmSync(dir, { recursive: true, force: true }));
const src = (path: string): string => JSON.stringify(join(REPO_ROOT, "src", "lib", path));

// Every frame shape Node writes: a plain call, a method, a constructor, an async frame, a frame inside a Node builtin,
// a function the bundler renamed, and an error whose first line Node writes with its code.
writeFileSync(join(dir, "shapes.ts"), `
export interface Padding { readonly unused: string }
const spawn = (): string => new Error("renamed").stack ?? "";
export const renamed = (): string => spawn();
export class Thing {
  text: string;
  constructor() { this.text = new Error("constructed").stack ?? ""; }
  method(): string { return new TypeError("method").stack ?? ""; }
}
export async function inner(): Promise<string> { await null; return new Error("async").stack ?? ""; }
export async function outer(): Promise<string> { return await inner(); }
export const mapped = (): string => [1].map(() => new Error("inside a builtin").stack ?? "")[0]!;
export function coded(): string { try { Buffer.alloc("1" as never); } catch (error) { return (error as Error).stack ?? ""; } return ""; }
export const empty = (): string => { const limit = Error.stackTraceLimit; Error.stackTraceLimit = 0; try { return new Error("no frames").stack ?? ""; } finally { Error.stackTraceLimit = limit; } };
`);
writeFileSync(join(dir, "main.ts"), `
import { SourceMap } from "node:module";
import { queryObjects } from "node:v8";
import { spawn } from "node:child_process";
import { installOwnBundleStackMap } from ${src("bundle-stack-map.ts")};
import { installSourceMapCount, sourceMapsParsed } from ${src("source-map-count.ts")};
import { coded, empty, mapped, outer, renamed, Thing } from ${JSON.stringify(join(dir, "shapes.ts"))};
const installed = process.argv[2] === "index" && installOwnBundleStackMap(true);
installSourceMapCount();
async function run(): Promise<void> {
  const stacks = [renamed(), new Thing().text, new Thing().method(), await outer(), mapped(), coded(), empty()];
  console.log(JSON.stringify({ installed, parses: queryObjects(SourceMap, { format: "count" }), counted: sourceMapsParsed(), stacks, spawn: typeof spawn }));
}
await run();
`);

interface Esbuild { buildSync(options: Record<string, unknown>): unknown }
/** The bundle, as scripts/build-child-entries.mjs builds the daemon's: a linked map without the sources' text. */
function bundle(name: string): string {
  const outfile = join(dir, name);
  (createRequire(import.meta.url)("esbuild") as Esbuild).buildSync({ entryPoints: [join(dir, "main.ts")], outfile, bundle: true, platform: "node", format: "esm",
    keepNames: true, sourcemap: "linked", sourcesContent: false, logLevel: "silent" });
  return outfile;
}

/** `parses` counts the parsed maps alive at the end: Node keeps every map it parses, so none alive is none parsed. */
interface Ran { installed: boolean; parses: number; counted: { parsed?: number; basis: string }; stacks: string[] }
function run(file: string, how: "index" | "node"): Ran {
  // W1-T2732: blank the coverage session var: enrolled, the child's coverage names fixture files gone by report time.
  const env = { ...process.env };
  env.NODE_V8_COVERAGE = undefined;
  const out = childProcess.execFileSync(process.execPath, ["--enable-source-maps", file, how], { cwd: dir, encoding: "utf8", env });
  return JSON.parse(out.trim().split("\n").pop() ?? "{}") as Ran;
}

test("W1-T17903 criterion 1: every shape of stack reads as Node writes it, and the bundle's source map is never parsed", () => {
  const file = bundle("same.mjs");
  const node = run(file, "node");
  const index = run(file, "index");
  assert.equal(node.parses, 1, "control: Node's own formatter parses the bundle's map");
  assert.match(node.stacks[3]!, /async outer \(.*shapes\.ts:11:\d+\)/, "control: an async frame is mapped to its .ts line");
  assert.match(node.stacks[5]!, /^TypeError \[ERR_INVALID_ARG_TYPE\]: /, "control: Node writes an error's code");
  assert.equal(index.installed, true);
  assert.deepEqual(index.stacks, node.stacks);
  assert.equal(index.parses, 0);
  assert.deepEqual(index.counted, { parsed: 0, basis: "formatted-frames" }, "the daemon's memory row says so too, and asking does not parse it");
});

/** A bundle frame as V8 would hand it to the formatter, at one position of the bundle. */
const frame = (file: string, line: number, column: number, over: Partial<Record<keyof NodeJS.CallSite, unknown>> = {}): NodeJS.CallSite => {
  const site: Record<string, unknown> = { toString: () => `raw (${file}:${line}:${column})`, getFileName: () => file, getLineNumber: () => line, getColumnNumber: () => column,
    getEnclosingLineNumber: () => line, getEnclosingColumnNumber: () => column, isAsync: () => false, isConstructor: () => false, getTypeName: () => null,
    getFunctionName: () => null, getMethodName: () => null };
  for (const [name, value] of Object.entries(over)) site[name] = () => value;
  return site as unknown as NodeJS.CallSite;
};
/** A formatter standing in for Node's: the message, then each frame as it is. */
const plain = (error: Error, trace: NodeJS.CallSite[]): string => String(error) + trace.map((site) => `\n    at ${String(site)}`).join("");
type Target = { prepareStackTrace: (error: Error, trace: NodeJS.CallSite[]) => unknown };

/** Bundles afresh and installs the reader on a stand-in target. */
function installOn(name: string): { file: string; map: string; target: Target; lines: string[] } {
  const map = `${bundle(name)}.map`;
  const file = pathToFileURL(join(dir, name)).href;
  const target: Target = { prepareStackTrace: plain };
  assert.equal(installBundleStackMap(file, target), true);
  return { file, map, target, lines: readFileSync(join(dir, name), "utf8").split("\n") };
}
const lineOf = (lines: string[], text: string): number => lines.findIndex((line) => line.includes(text)) + 1;

test("W1-T17903 criterion 2: every position answers as Node's parsed map does, and a stack formed again reads no file", () => {
  const { file, map, target, lines } = installOn("positions.mjs");
  const index = SourceMapIndex.read(openSync(map, "r"), pathToFileURL(map).href);
  const payload = JSON.parse(readFileSync(map, "utf8")) as ConstructorParameters<typeof SourceMap>[0];
  const node = new SourceMap(payload);
  let named = 0;
  for (let line = 0; line < lines.length + 1; line++) {
    for (let column = 0; column <= lines[line === lines.length ? 0 : line]!.length; column += 3) {
      const want = node.findEntry(line, column) as { originalSource?: string; originalLine: number; originalColumn: number; name?: string };
      const got = index.find(line, column);
      if (want.originalSource === undefined) { assert.equal(got, undefined); continue; }
      if (want.name !== undefined) named += 1;
      assert.deepEqual([got?.source, got?.line, got?.column, got?.name],
        [fileURLToPath(new URL(want.originalSource, pathToFileURL(map))), want.originalLine, want.originalColumn, want.name]);
    }
  }
  assert.ok(named > 0, "control: some positions carry a name the bundler changed");

  const at = frame(file, lineOf(lines, 'new Error("constructed")'), 10, { isConstructor: true, getTypeName: "Thing", getFunctionName: "Thing" });
  const other = frame("node:internal/main", 1, 1);
  const first = target.prepareStackTrace(new Error("x"), [other, at, other]);
  assert.match(String(first), /^Error: x\n {4}at raw \(node:internal\/main:1:1\)\n {4}at new Thing\.\w+ \(.*shapes\.ts:7:\d+\)\n {4}at raw \(node:/);
  // The map changed on disk, so any further read would leave the bundle's own position in the stack.
  appendFileSync(map, " ");
  assert.equal(target.prepareStackTrace(new Error("x"), [other, at, other]), first, "the same frames again, from what the first stack kept");
});

test("W1-T17903 criterion 3: a map that is missing, broken or changed on disk leaves the bundle's own position, and nothing throws", () => {
  const raw = (file: string, line: number): string => `Error: x\n    at raw (${file}:${line}:9)`;
  const changed = installOn("changed.mjs");
  const line = lineOf(changed.lines, 'new Error("constructed")');
  assert.match(String(changed.target.prepareStackTrace(new Error("x"), [frame(changed.file, line, 9)])), /shapes\.ts:7:/, "control: the map reads");
  appendFileSync(changed.map, " ");
  assert.equal(changed.target.prepareStackTrace(new Error("x"), [frame(changed.file, line + 1, 9)]), raw(changed.file, line + 1));
  assert.equal(changed.target.prepareStackTrace(new Error("x"), [frame(changed.file, line, 9)]), raw(changed.file, line), "a map given up is not tried again");

  const replaced = installOn("replaced.mjs");
  writeFileSync(`${replaced.map}.new`, "{}");
  renameSync(`${replaced.map}.new`, replaced.map);
  assert.match(String(replaced.target.prepareStackTrace(new Error("x"), [frame(replaced.file, line, 9)])), /shapes\.ts:7:/,
    "a rebuild that puts a new file in place leaves this process its own");

  for (const [name, text] of [["empty.mjs", ""], ["no-mappings.mjs", "{}"], ["cut.mjs", '{"sources":[],"mappings":"AAAA']] as const) {
    const broken = installOn(name);
    writeFileSync(broken.map, text);
    assert.equal(broken.target.prepareStackTrace(new Error("x"), [frame(broken.file, line, 9)]), raw(broken.file, line), name);
  }

  const none = pathToFileURL(join(dir, "none.mjs")).href;
  const target: Target = { prepareStackTrace: plain };
  assert.equal(installBundleStackMap(none, target), false, "a bundle with no map keeps Node's formatter");
  assert.equal(target.prepareStackTrace, plain);
  assert.equal(readsOwnSourceMap(none), false);
  assert.equal(installBundleStackMap(changed.file, target), false, "one reader for one bundle");
  assert.equal(installBundleStackMap("node:fs", target), false);
  assert.equal(installBundleStackMap(none, {}), false);
  assert.throws(() => installBundleStackMap(`file://${dir}/${"n".repeat(300)}.mjs`, target), /ENAMETOOLONG/, "any other failure is not read as a missing map");
  assert.equal(installOwnBundleStackMap(false), false, "under tsx nothing changes");
  assert.equal(installOwnBundleStackMap(true), false, "a module that runs from its own source has no linked map");
});

test("W1-T17903 criterion 4: the daemon installs it before anything else, and so before its first stack", async () => {
  const calls: boolean[] = [];
  const stop = new Error("nothing after the install runs");
  await assert.rejects(async () => daemonCommand([], { installStackMap: (bundled) => { calls.push(bundled); throw stop; } },
    {} as Parameters<typeof daemonCommand>[2]), stop);
  assert.deepEqual(calls, [false]);
});
