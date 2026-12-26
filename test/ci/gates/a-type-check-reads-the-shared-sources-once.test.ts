/**
 * W1-T19127 — the sources that every test imports are checked once, by the first part, and the parts of tests start
 * from its result when that leaves less to check.
 *
 * On 2026-12-26 five parts each checked all of src again: 1.8 GiB and about 115 CPU s for a usual change. These tests run
 * the real compiler on small trees and plant errors where a shared result could hide them.
 *
 * @not-a-rule-suite: it tests one planner and one choice of a saved result, on fixtures.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { typecheckStep } from "#src/lib/commit-message.js";
import { harnessTypecheck } from "#src/lib/merge-probe.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import * as buildinfo from "#src/lib/typecheck-buildinfo.js";
import * as planner from "#src/lib/typecheck-parts.js";
import { prepareTypecheckPasses, runTypecheck } from "#src/lib/typecheck-run.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const INSTALLED = join(REPO_ROOT, "node_modules");
const VERSION = buildinfo.installedTypescriptVersion(REPO_ROOT)!;
/** The fixtures' own imports, spelled in pieces: this file itself imports nothing by location. */
const from = (name: string): string => ["..", name].join("/");
const TESTS = 6, PART = 700;
/** The generated files import a neighbour by its place; spelled apart, since this file itself imports none that way. */
const HERE = "./";
const testFile = (i: number): string => `import { width } from "${from("src/shared.js")}";
import { helped } from "${from("test/helper.js")}";
import "rmd-ambient";
export const t${i}: number = width(${i}) + helped + rmdAmbient;
// ${"x".repeat(60)}
`;
const FILES: Record<string, string> = {
  "package.json": '{"type":"module"}',
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2022", module: "nodenext", strict: true, types: [], skipLibCheck: true, noEmit: true },
    include: ["src/**/*.ts", "scripts/**/*.ts", "test/**/*.ts"],
  }),
  "src/base.ts": "export const base = (n: number): number => n;\n",
  "src/shared.ts": `import { base } from "${HERE}base.js";\nexport const width = (n: number): number => base(n) * 2;\n`,
  "src/only-a-test-uses-it.ts": "export interface OnlyATest { size: number }\n",
  "scripts/tool.ts": `import { width } from "${from("src/shared.js")}";\nexport const tool: number = width(1);\n`,
  "test/helper.ts": `import type { OnlyATest } from "${from("src/only-a-test-uses-it.js")}";\nexport const helped: number = ({ size: 1 } satisfies OnlyATest).size;\n`,
  ...Object.fromEntries(Array.from({ length: TESTS }, (_, i) => [`test/t${i}.ts`, testFile(i)])),
};
const noWait = { memoryHeadroom: () => undefined, ledger: () => {} };

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

function scratch(t: TestContext): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}typecheck-shared-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tree(t: TestContext): string {
  const repo = gitRepo({ kind: "typecheck-shared" });
  t.after(() => repo.cleanup());
  const dir = realpathSync(repo.dir);
  mkdirSync(join(dir, "node_modules"));
  for (const name of [".bin", "typescript"]) symlinkSync(join(INSTALLED, name), join(dir, "node_modules", name));
  write(dir, {
    ...FILES,
    "node_modules/rmd-ambient/package.json": '{"name":"rmd-ambient","version":"1.0.0","types":"index.d.ts"}',
    "node_modules/rmd-ambient/index.d.ts": "declare const rmdAmbient: number;\n",
  });
  return dir;
}

const errorLines = (text: string): string[] => text.split("\n").filter((line) => /error TS\d+/.test(line)).map((line) => line.replace(/^.*?(?=(?:src|test|scripts)\/)/, "")).sort();
const whole = (dir: string): string[] =>
  errorLines(spawnSync(join(dir, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--noEmit"], { cwd: dir, encoding: "utf8" }).stdout);

/** `npm run typecheck` on `dir`: its errors, and the sources each part had to check again, as tsc decides it: those
 *  whose hash the part's saved result did not hold when its compiler began. */
function check(dir: string): { status: number; errors: string[]; again: number[] } {
  let output = "";
  const again: number[] = [];
  const status = runTypecheck(dir, [], {
    partBytes: PART, testSlot: noWait, log: () => {},
    spawn: (file, args, cwd, env) => {
      const saved = buildInfoOf(args)!, before = existsSync(saved) ? hashes(saved) : new Map<string, string>();
      const res = spawnSync(file, [...args], { cwd, env, encoding: "utf8" });
      output += res.stdout;
      again.push([...hashes(saved)].filter(([name, hash]) => /\/(?:src|scripts)\//.test(name) && before.get(name) !== hash).length);
      return { status: res.status, stdout: res.stdout };
    },
  });
  return { status, errors: [...new Set(errorLines(output))], again };
}

const buildInfoOf = (args: readonly string[]): string | undefined => args[args.indexOf("--tsBuildInfoFile") + 1];

/** Each file of a saved result with its hash: what tsc compares to decide what it checks again. */
function hashes(path: string): Map<string, string> {
  const info = JSON.parse(readFileSync(path, "utf8")) as { fileNames: string[]; fileInfos: Array<string | { version: string }> };
  return new Map(info.fileNames.map((name, i) => [name, typeof info.fileInfos[i] === "string" ? info.fileInfos[i] as string : (info.fileInfos[i] as { version: string }).version]));
}

test("W1-T19127 criterion 1: a check reads the shared sources in its first part, and again in a test part only where that is less", (t) => {
  const dir = tree(t), cold = check(dir);
  assert.deepEqual([cold.status, cold.errors], [0, []]);
  assert.ok(cold.again.length > 2, "the check ran in parts");
  assert.deepEqual(cold.again, [4, ...cold.again.slice(1).map(() => 0)], "every file that is no test, once");
  write(dir, { "src/base.ts": "export const base = (n: number, by = 1): number => n * by;\n" });
  const next = check(dir);
  assert.deepEqual([next.status, next.errors], [0, []]);
  assert.deepEqual(next.again, [1, ...next.again.slice(1).map(() => 0)], "and one that declares something new once");
  write(dir, { "src/base.ts": "export const base = (n: number, by = 1): number => by * n;\n" });
  const body = check(dir);
  assert.deepEqual([body.status, body.errors], [0, []]);
  assert.equal(body.again[0], 1);
  assert.ok(body.again.every((files) => files <= 1),
    "one that declares what it did before: a part that keeps its own result checks that file alone, and no other source");
});

const settled = (t: TestContext): string => {
  const dir = tree(t);
  // The second check gives the shared part the packages' global names that the first one found.
  for (let i = 0; i < 2; i += 1) assert.equal(check(dir).status, 0);
  return dir;
};
/** Changes what a file that every test imports declares. As long as the tests of a part, so each part has more to gain
 *  from the shared result. */
const LONG = `// ${"x".repeat(PART)}\n`;
const RESHAPED = { "src/base.ts": `export const base = (n: number, by = 1): number => n * by;\n${LONG}` };

const PLANTED: Array<[string, Record<string, string>]> = [
  ["a source file", { "src/shared.ts": 'export const width = (n: number): number => "wide";\n' }],
  ["a type of a source file that every test uses", { "src/base.ts": `export const base = (n: number): string => String(n);\n${LONG}` }],
  ["a script", { "scripts/tool.ts": 'export const tool: number = "one";\n' }],
  ["one test", { "test/t3.ts": testFile(3).replace(": number", ": string") }],
  ["a type that only a test uses", { "src/only-a-test-uses-it.ts": "export interface OnlyATest { size: string }\n" }],
  ["a new test", { "test/t9.ts": 'export const t9: number = "nine";\n' }],
  ["a package's global name", { "node_modules/rmd-ambient/index.d.ts": "declare const rmdAmbient: { nested: true };\n" }],
];

test("W1-T19127 criterion 2: an error planted in a source, a test or a type that only a test uses is found from the shared result", (t) => {
  const dir = settled(t);
  for (const [where, files] of PLANTED) {
    // With a reshaped source beside it, the test parts start from the shared result, where an error could hide.
    write(dir, { ...RESHAPED, ...files });
    const expected = whole(dir);
    assert.ok(expected.length > 0, where);
    const found = check(dir);
    assert.notEqual(found.status, 0, where);
    assert.deepEqual(found.errors, expected, where);
    assert.ok(found.again[0]! > 0 && found.again.slice(1).every((files) => files === 0), `${where}: the test parts began at the shared result: ${JSON.stringify(found.again)}`);
    assert.deepEqual(check(dir).errors, expected, `${where}, checked again`);
    write(dir, { ...FILES, "node_modules/rmd-ambient/index.d.ts": "declare const rmdAmbient: number;\n" });
    rmSync(join(dir, "test/t9.ts"), { force: true });
    assert.deepEqual([check(dir).status, whole(dir)], [0, []], `${where}, repaired`);
  }
});

/** The state just before a test part's compiler: the shared part's new result, and the test part's own last one. */
function choice(t: TestContext) {
  const dir = settled(t), prepared = prepareTypecheckPasses(dir, undefined, PART);
  prepared.release();
  const [shared, own] = prepared.passes.map((pass) => pass.buildInfo!);
  const sharedAfter = (files: Record<string, string>): void => {
    write(dir, files);
    const pass = prepared.passes[0]!;
    spawnSync(join(dir, "node_modules", ".bin", "tsc"), pass.args, { cwd: dir });
  };
  const start = (at = shared!, version: string | undefined = VERSION) => buildinfo.startFromShared(dir, at, own!, version);
  return { dir, shared: shared!, own: own!, sharedAfter, start };
}

test("W1-T19127 criterion 3: a test part starts from whichever result leaves less to check", (t) => {
  const { own, shared, sharedAfter, start } = choice(t);
  const before = readFileSync(own, "utf8");
  assert.equal(start(), "own", "nothing changed");
  sharedAfter({ "scripts/tool.ts": "export const tool = 2;\n" });
  assert.equal(start(), "own", "a file that this part does not load changed");
  assert.equal(readFileSync(own, "utf8"), before);
  sharedAfter({ ...RESHAPED, "src/only-a-test-uses-it.ts": `export interface OnlyATest { size: number }\n// ${"x".repeat(5000)}\n` });
  assert.equal(start(), "shared", "more of the sources changed than this part has tests");
  assert.deepEqual([...hashes(own)].sort(), [...hashes(shared)].sort());
  rmSync(own);
  assert.equal(start(), "shared", "a part with no result of its own");
});

test("W1-T19127 criterion 3: a result that is missing, damaged, stale or another compiler's never hides an error", (t) => {
  const { dir, own, shared, sharedAfter, start } = choice(t), home = scratch(t);
  let said = "";
  t.mock.method(process.stderr, "write", (chunk: string) => { said += chunk; return true; });
  assert.equal(start(join(home, "absent")), "own");
  writeFileSync(join(home, "damaged"), "{");
  assert.equal(start(join(home, "damaged")), "own");
  assert.equal(start(shared, "0.0.1-fixture"), "own");
  assert.equal(buildinfo.startFromShared(dir, shared, own, undefined), "own");
  assert.match(said, /no shared result to start from: .*ENOENT[^]*no shared result to start from: .*JSON[^]*another compiler/);
  // A shared result of an older tree: tsc compares each file with the hash the result holds for it.
  const stale = join(home, "stale.tsbuildinfo");
  copyFileSync(shared, stale);
  sharedAfter({ "src/base.ts": "export const base = (n: number): string => String(n);\n" });
  copyFileSync(stale, shared);
  rmSync(own);
  assert.equal(start(), "shared");
  const pass = prepareTypecheckPasses(dir, undefined, PART).passes[1]!;
  const res = spawnSync(join(dir, "node_modules", ".bin", "tsc"), pass.args, { cwd: dir, encoding: "utf8" });
  assert.ok(errorLines(res.stdout).some((line) => line.startsWith("src/shared.ts")), res.stdout);
});

/** The tests as they are once none of them loads the package. */
const WITHOUT_PACKAGE = Object.fromEntries(Array.from({ length: TESTS }, (_, i) => [
  `test/t${i}.ts`, testFile(i).replace('import "rmd-ambient";', "//".padEnd(21)).replace(" + rmdAmbient", "".padEnd(13)),
]));

test("W1-T19127 criterion 4: the first part loads the packages' global names the tests loaded, and leaves them out once no test does", (t) => {
  const dir = settled(t), linked = join(scratch(t), "worktree");
  const git = (...args: string[]): void => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: dir }).status, 0);
  git("add", "src", "scripts", "test", "package.json", "tsconfig.json");
  git("commit", "-qm", "the fixture");
  git("worktree", "add", "-q", "--detach", linked);
  symlinkSync(join(dir, "node_modules"), join(linked, "node_modules"));
  const site = (root: string): string => prepareTypecheckPasses(root, undefined, PART).passes[0]!.buildInfo!;
  /** What the compiler read for the first part, by its own saved result. */
  const firstPartLoads = (root: string): boolean => [...hashes(site(root)).keys()].some((name) => name.endsWith("rmd-ambient/index.d.ts"));
  assert.equal(firstPartLoads(dir), true);
  assert.equal(check(linked).status, 0);
  assert.equal(firstPartLoads(linked), true, "a tree with no check of its own takes the names from the main checkout");

  write(linked, WITHOUT_PACKAGE);
  assert.equal(check(linked).status, 0);
  assert.equal(check(linked).status, 0);
  assert.equal(firstPartLoads(linked), false, "gone with the check after the one that saw the tests drop it");
  assert.equal(firstPartLoads(dir), true, "the main checkout still uses it, and says nothing for a tree that was checked");
});

test("W1-T19127 criterion 4: the names come from this tree's own packages, and an unreadable result gives none", (t) => {
  const first = settled(t), second = tree(t), site = prepareTypecheckPasses(first, undefined, PART).passes[0]!.buildInfo!;
  const stem = join(dirname(site), "rmd-typecheck.tsbuildinfo");
  const at = (root: string): string[] => [join(root, "node_modules/rmd-ambient/index.d.ts")];
  assert.deepEqual(buildinfo.globalPackageFiles(stem, VERSION, first), at(first));
  assert.deepEqual(buildinfo.globalPackageFiles(stem, VERSION, second), at(second), "never another tree's copy, whose names would clash");
  rmSync(join(second, "node_modules/rmd-ambient"), { recursive: true });
  assert.deepEqual(buildinfo.globalPackageFiles(stem, VERSION, second), []);
  const absent = join(first, "absent", "x.tsbuildinfo"), unchecked = join(first, "x.tsbuildinfo");
  for (const [saved, version] of [[undefined, VERSION], [stem, undefined], [absent, VERSION], [unchecked, VERSION]] as const) {
    assert.equal(buildinfo.globalPackageFiles(saved, version, first), undefined, "no check, which is not a check that found none");
  }
  // Once no test loads the package, the shared part's own result must not keep it for ever.
  write(first, WITHOUT_PACKAGE);
  assert.equal(check(first).status, 0);
  assert.deepEqual(buildinfo.globalPackageFiles(stem, VERSION, first), []);
  let said = "";
  t.mock.method(process.stderr, "write", (chunk: string) => { said += chunk; return true; });
  const last = readdirSync(dirname(site)).filter((name) => /\d+of\d+\.tsbuildinfo$/.test(name)).sort().at(-1)!;
  writeFileSync(join(dirname(site), last), "{");
  assert.deepEqual(buildinfo.globalPackageFiles(stem, VERSION, first), []);
  assert.match(said, /no hint from/);
});

test("W1-T19127 criterion 5: the preflight and the merge check start their test parts from the shared result too", async (t) => {
  const dir = settled(t), home = scratch(t);
  write(dir, RESHAPED);
  const sources = (saved: string): string[] => [...hashes(saved)].filter(([name]) => name.includes("/src/")).map(([, hash]) => hash).sort();
  const seen: string[][] = [];
  const step = typecheckStep(dir, (file, args, options) => {
    seen.push(sources(buildInfoOf(args)!));
    const res = spawnSync(file, [...args], { cwd: options?.cwd, encoding: "utf8" });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }, noWait, undefined, PART);
  assert.equal(step.ok, true, step.detail);
  const now = sources(prepareTypecheckPasses(dir, undefined, PART).passes[0]!.buildInfo!);
  assert.ok(seen.length > 2);
  for (const start of seen.slice(1)) assert.deepEqual(start, now, "the new sources were done before the compiler of a test part began");

  const merged: string[][] = [];
  const merge = harnessTypecheck(join(INSTALLED, "typescript", "bin", "tsc"), home, (file, args, options) => {
    const saved = buildInfoOf(args)!;
    merged.push(existsSync(saved) ? sources(saved) : []);
    return spawn(file, [...args], options);
  }, { tsVersion: VERSION }, () => {}, () => 1, noWait, PART);
  const res = await merge(dir, join(dir, "node_modules"));
  assert.equal(res.status, 0, res.output);
  assert.deepEqual(merged[0], [], "nothing to start from");
  for (const start of merged.slice(1)) assert.deepEqual(start, now);
});

test("W1-T19127 criterion 1: the first part is every file that is no test, and a tree of one kind is split by size", () => {
  const sizeOf = (): number => 10, plan = (files: string[], everywhere: string[] = []) => planner.planPartFiles(files, sizeOf, 20, new Set(everywhere));
  const sources = ["src/a.ts", "scripts/b.mts", "src/testing.ts", "types.d.ts"];
  const tests = ["test/x.ts", "tests/y.ts", "src/__tests__/z.ts", "src/a.test.ts", "src/b.spec.tsx", "test/helpers/h.ts"];
  const { shared, parts } = plan([...sources, ...tests], ["types.d.ts"]);
  assert.equal(shared, true);
  assert.deepEqual(parts[0], sources);
  assert.equal(parts.length, 4);
  assert.deepEqual(parts.slice(1).flat().filter((file) => file !== "types.d.ts").sort(), [...tests].sort());
  assert.ok(parts.every((part) => part.includes("types.d.ts")));
  for (const files of [sources, tests, [...tests, "types.d.ts"]]) assert.equal(plan(files, ["types.d.ts"]).shared, false);
});
