/**
 * W1-T17963 — a full type-check runs in parts, one after another, over exactly the files of the whole program.
 *
 * On 2026-12-22 one tsc of this repo held 5.6 GiB while its admission asked the host for 3.25. These tests run the real
 * compiler on small trees with a small part size, and plan this repository's own parts.
 *
 * @not-a-rule-suite: it tests one planner and the three checks that use it; the repository is only a large input.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { typecheckStep } from "#src/lib/commit-message.js";
import { harnessTypecheck, type TypecheckSpawn } from "#src/lib/merge-probe.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { installedTypescriptVersion, partBuildInfo, refreshCanonicalSeed, type TypecheckPeakRow } from "#src/lib/typecheck-buildinfo.js";
import {
  combinedObservation, newDiagnostics, partitionRootFiles, planTypecheckParts, planTypecheckPartsAsync, TYPECHECK_PART_BYTES, type TypecheckPart,
} from "#src/lib/typecheck-parts.js";
import { prepareTypecheckPasses, runTypecheck } from "#src/lib/typecheck-run.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const TSC = join(REPO_ROOT, "node_modules", "typescript", "bin", "tsc");
const command = { file: process.execPath, args: [TSC] };
const NODENEXT = { target: "ES2022", module: "nodenext", strict: true, types: ["node"], skipLibCheck: true, noEmit: true };
/** The fixtures' own import, spelled in pieces: this file itself imports nothing by location. */
const SHARED = ["..", "..", "src", "shared.js"].join("/");
const FILES: Record<string, string> = {
  "package.json": '{"type":"module"}',
  "src/shared.ts": "export const width = (n: number): number => n * 2;\n",
  "src/types.d.ts": "declare const fromDeclarationFile: number;\n",
  "src/global.ts": "export {};\ndeclare global { interface Array<T> { rmdSecond(): T | undefined } }\n",
  ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [
    `test/folder-${i % 3}/t${i}.ts`,
    `import { width } from "${SHARED}";\nexport const t${i}: number = width(${i}) + ([1, 2].rmdSecond() ?? fromDeclarationFile);\nexport const cwd = process.cwd();\n`,
  ])),
};
const PART = 500;

function scratch(t: TestContext, kind: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}${kind}-`)));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

function tree(t: TestContext, compilerOptions: Record<string, unknown> = NODENEXT) {
  const repo = gitRepo({ kind: "typecheck-parts" });
  t.after(() => repo.cleanup());
  const dir = realpathSync(repo.dir);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  write(dir, { ...FILES, "tsconfig.json": JSON.stringify({ compilerOptions, include: ["src/**/*.ts", "test/**/*.ts"] }) });
  return { dir, addWorktree: repo.addWorktree };
}

const configFiles = (part: TypecheckPart): string[] => (JSON.parse(readFileSync(part.config, "utf8")) as { files: string[] }).files;
const errorLines = (text: string): string[] => text.split("\n").filter((line) => /error TS\d+/.test(line)).sort();
const plain = (dir: string) => spawnSync(process.execPath, [TSC, "-p", "tsconfig.json", "--noEmit"], { cwd: dir, encoding: "utf8" });
const noWait = { memoryHeadroom: () => undefined, ledger: () => {} };

/** Runs `check` while stderr is collected, so a test can read what a plan said. */
function withStderr<T>(t: TestContext, check: () => T): { value: T; stderr: string } {
  const lines: string[] = [];
  const mock = t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  try {
    return { value: check(), stderr: lines.join("") };
  } finally {
    mock.mock.restore();
  }
}

test("W1-T17963 criterion 1: the parts of this repository hold every file of the whole program, each once", (t) => {
  const dir = scratch(t, "parts-core");
  const parts = planTypecheckParts(REPO_ROOT, command, "tsconfig.json", dir, process.env);
  assert.ok(parts !== undefined && parts.length > 1, "this repository needs more than one part");
  const shown = spawnSync(process.execPath, [TSC, "-p", "tsconfig.json", "--showConfig"], { cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
  const whole = (JSON.parse(shown.stdout) as { files: string[] }).files.map((file) => join(REPO_ROOT, file)).sort();
  const held = new Map<string, number>();
  for (const file of parts.flatMap(configFiles)) held.set(file, (held.get(file) ?? 0) + 1);
  assert.deepEqual([...held.keys()].sort(), whole);
  const repeated = [...held].filter(([, count]) => count > 1);
  assert.ok(repeated.every(([file, count]) => count === parts.length && (/\.d\.ts$|\.cts$/.test(file) || /declare\s+(global|module)/.test(readFileSync(file, "utf8")))),
    `only a file with global declarations is in more than one part, and then in all of them: ${JSON.stringify(repeated)}`);
  assert.equal(parts[0]!.shared, true);
  for (const part of parts.slice(1)) {
    const bytes = configFiles(part).reduce((sum, file) => sum + statSync(file).size, 0);
    assert.ok(bytes < TYPECHECK_PART_BYTES * 1.5, `part ${part.index} holds ${bytes} bytes`);
  }
});

test("W1-T17963 criterion 1: a file in a new folder joins one part, and no other file moves", (t) => {
  const { dir } = tree(t), before = scratch(t, "parts-a"), after = scratch(t, "parts-b");
  const partOf = (parts: TypecheckPart[] | undefined) => new Map(parts!.flatMap((part) => configFiles(part).map((file) => [file, part.index] as const)));
  const old = planTypecheckParts(dir, command, "tsconfig.json", before, process.env, 700);
  write(dir, { "test/brand/new/folder/x.ts": "export const x = 1;\n" });
  const now = planTypecheckParts(dir, command, "tsconfig.json", after, process.env, 700);
  assert.equal(now!.length, old!.length, "the fixture keeps its part count");
  const added = join(dir, "test/brand/new/folder/x.ts");
  assert.equal(now!.filter((part) => configFiles(part).includes(added)).length, 1);
  const moved = partOf(now);
  moved.delete(added);
  assert.deepEqual([...moved].sort(), [...partOf(old)].sort());
});

test("W1-T17963 criterion 2: npm run typecheck runs the parts one at a time and reports what the whole program reports, once", (t) => {
  const { dir } = tree(t);
  const running: string[] = [], printed: string[] = [];
  const check = () => runTypecheck(dir, [], {
    partBytes: PART, testSlot: noWait, log: () => {},
    spawn: (file, args, cwd, env) => {
      running.push(args[1]!);
      const res = spawnSync(file, [...args], { cwd, env, encoding: "utf8" });
      printed.push(res.stdout);
      return { status: res.status, stdout: res.stdout };
    },
  });
  assert.equal(check(), 0, printed.join(""));
  assert.ok(running.length > 2, "the check ran in parts");
  const listed = spawnSync("git", ["-C", dir, "status", "--porcelain", "--ignored"], { encoding: "utf8" }).stdout;
  assert.doesNotMatch(listed, /rmd-typecheck/, "the parts' configs can never ride a diff");
  // An error in a shared file, seen by every part that imports it, and one in a single test.
  write(dir, { "src/shared.ts": 'export const width = (n: number): number => "wide";\n', "test/folder-1/t1.ts": 'export const t1: number = "one";\n' });
  const whole = plain(dir);
  assert.equal(errorLines(whole.stdout).length, 2, whole.stdout);
  const out: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  const status = check();
  const captured = runTypecheck(dir, [], { partBytes: PART, testSlot: noWait, log: () => {} });
  t.mock.restoreAll();
  assert.equal(status, whole.status);
  assert.equal(captured, whole.status, "the default runner reads each part's output too");
  const half = out.join("").split("\n").filter((line) => line.startsWith("src/") || line.startsWith("test/"));
  assert.deepEqual([...half].sort(), [...errorLines(whole.stdout), ...errorLines(whole.stdout)].sort(), "two checks, each error once per check");
});

test("W1-T17963 criterion 2: the preflight and the merge check report the same errors from their parts", async (t) => {
  const { dir } = tree(t);
  write(dir, { "test/folder-2/t2.ts": `import { width } from "${SHARED}";\nexport const t2: string = width(2);\n` });
  const expected = errorLines(plain(dir).stdout);
  assert.equal(expected.length, 1);
  const configs: string[] = [];
  const step = typecheckStep(dir, (file, args, options) => {
    configs.push(args[1]!);
    const res = spawnSync(file, [...args], { cwd: options?.cwd, encoding: "utf8" });
    return { status: res.status, stdout: res.stdout, stderr: res.stderr };
  }, noWait, undefined, PART);
  assert.ok(configs.length > 2);
  assert.equal(step.ok, false);
  assert.deepEqual(errorLines(step.detail).map((line) => line.replace(/^.*(?=test\/)/, "")), expected);

  const home = scratch(t, "parts-merge"), rows: TypecheckPeakRow[] = [];
  let alive = 0, most = 0, started = 0;
  const counting: TypecheckSpawn = (file, args, options) => {
    started += 1;
    most = Math.max(most, alive += 1);
    const child = spawn(file, [...args], options);
    child.on("close", () => { alive -= 1; });
    return child;
  };
  const canonical = { root: dir, buildInfo: join(home, "canonical.tsbuildinfo") };
  const check = harnessTypecheck(TSC, home, counting, { canonical, tsVersion: installedTypescriptVersion(dir)! },
    (row) => rows.push(row), () => 1, noWait, PART);
  const red = await check(dir, join(dir, "node_modules"));
  assert.notEqual(red.status, 0);
  assert.deepEqual(errorLines(red.output), expected);
  assert.ok(started > 2 && most === 1, `one compiler at a time: ${started} started, ${most} at once`);
  assert.equal(rows[0]!.parts, started, "the ledger row says how many parts ran");
  assert.equal(rows[0]!.warm, false);
  write(dir, { "test/folder-2/t2.ts": FILES["test/folder-2/t2.ts"]! });
  const green = await check(dir, join(dir, "node_modules"));
  assert.equal(green.status, 0, green.output);
  assert.equal(rows[1]!.warm, true, "the second check starts from the first one's parts");
  assert.ok(existsSync(partBuildInfo(canonical.buildInfo, { index: 1, count: rows[0]!.parts! })), "and each part is published as a seed");
});

test("W1-T17963 criterion 2: a part with no verdict leaves the check with none", async (t) => {
  const { dir } = tree(t), home = scratch(t, "parts-killed");
  let n = 0;
  const secondDies: TypecheckSpawn = (_file, _args, options) => spawn(process.execPath, ["-e", (n += 1) === 2 ? 'process.kill(process.pid,"SIGKILL")' : ""], options);
  const check = harnessTypecheck(TSC, home, secondDies, { tsVersion: "0" }, () => {}, () => 1, noWait, PART);
  assert.equal((await check(dir, join(dir, "node_modules"))).status, null);
  assert.equal(n, 2, "the parts after it do not run");
  let runs = 0;
  assert.equal(runTypecheck(dir, [], { partBytes: PART, testSlot: noWait, log: () => {}, spawn: () => ({ status: (runs += 1) === 2 ? null : 0 }) }), 1);
  assert.equal(runs, 2);
  const lost = typecheckStep(dir, () => ({ status: null, stdout: "", stderr: "", error: "lost" }), noWait, undefined, PART);
  assert.equal(lost.ok, false);
});

test("W1-T17963 criterion 3: each part starts warm, from its own last check or the canonical checkout's", (t) => {
  const { dir, addWorktree } = tree(t);
  const release = (root: string) => { const passes = prepareTypecheckPasses(root, undefined, PART); passes.release(); return passes; };
  assert.equal(release(dir).warm, false);
  assert.equal(runTypecheck(dir, [], { partBytes: PART, testSlot: noWait, log: () => {} }), 0);
  assert.equal(release(dir).warm, true);
  const lane = addWorktree(join(scratch(t, "parts-lane"), "lane"), "lane").dir;
  symlinkSync(join(dir, "node_modules"), join(lane, "node_modules"));
  write(lane, { ...FILES, "tsconfig.json": readFileSync(join(dir, "tsconfig.json"), "utf8") });
  const seeded = release(lane);
  assert.deepEqual([seeded.seed, seeded.warm, seeded.where], ["seeded", true, "git-dir"]);
  const inTree = prepareTypecheckPasses(lane, (at) => at === lane, PART);
  const inTreeConfig = inTree.passes[0]!.args[1]!;
  assert.ok(existsSync(inTreeConfig) && !inTreeConfig.startsWith(lane), "outside the worktree, where a commit could take it");
  inTree.release();
  assert.ok(!existsSync(inTreeConfig), "and gone once the check is over");
  assert.deepEqual([inTree.warm, inTree.where], [true, "worktree"], "a sandbox that cannot write the git dir starts warm too");
  assert.equal(prepareTypecheckPasses(lane, () => false, PART).passes.length, 1, "with nowhere to keep a buildinfo the whole program runs");
});

test("W1-T17963 criterion 3: a refreshed seed carries every part", (t) => {
  const owner = tree(t), clone = tree(t);
  assert.equal(runTypecheck(owner.dir, [], { partBytes: PART, testSlot: noWait, log: () => {} }), 0);
  const donor = prepareTypecheckPasses(owner.dir, undefined, PART), count = donor.passes.length;
  donor.release();
  rmSync(join(owner.dir, "node_modules"));
  mkdirSync(join(owner.dir, "node_modules"));
  symlinkSync(join(REPO_ROOT, "node_modules", "typescript"), join(owner.dir, "node_modules", "typescript"));
  rmSync(join(clone.dir, "node_modules"));
  symlinkSync(join(owner.dir, "node_modules"), join(clone.dir, "node_modules"));
  assert.equal(refreshCanonicalSeed(clone.dir), "published");
  assert.ok(count > 2, "the donor was checked in parts");
  for (let i = 1; i <= count; i += 1) assert.ok(existsSync(join(clone.dir, ".git", `rmd-typecheck.${i}of${count}.tsbuildinfo`)), `part ${i}`);
  assert.equal(refreshCanonicalSeed(clone.dir), "kept", "a seed as new as its donor stays");
});

test("W1-T17963 criterion 4: a global declaration is in every part, and any doubt runs the whole program", async (t) => {
  const { dir } = tree(t), out = scratch(t, "parts-doubt");
  for (const parts of [planTypecheckParts(dir, command, "tsconfig.json", out, process.env, PART), await planTypecheckPartsAsync(dir, command, "tsconfig.json", out, process.env, PART)]) {
    assert.ok(parts !== undefined && parts.length > 2);
    for (const part of parts) for (const name of ["src/types.d.ts", "src/global.ts"]) assert.ok(configFiles(part).includes(join(dir, name)), `${name} in part ${part.index}`);
  }
  assert.equal(planTypecheckParts(dir, command, "tsconfig.json", out, process.env), undefined, "a small tree is one whole program");
  const doubts: Array<[string, () => TypecheckPart[] | undefined, RegExp]> = [
    ["no compiler", () => planTypecheckParts(dir, { file: join(out, "absent"), args: [] }, "tsconfig.json", out, process.env, PART), /ENOENT/],
    ["no config", () => planTypecheckParts(dir, command, "absent.json", out, process.env, PART), /--showConfig/],
    ["no files named", () => planTypecheckParts(dir, { file: process.execPath, args: ["-e", 'console.log("{}")', "--"] }, "tsconfig.json", out, process.env, PART), /names no files/],
    ["no search", () => planTypecheckParts(dir, command, "tsconfig.json", out, { PATH: out }, PART), /search for global declarations/],
  ];
  for (const [name, plan, reason] of doubts) {
    const { value, stderr } = withStderr(t, plan);
    assert.equal(value, undefined, name);
    assert.match(stderr, /checking the whole program/, name);
    assert.match(stderr, reason, name);
  }
  const scripts = tree(t, { ...NODENEXT, module: "esnext", moduleResolution: "bundler" });
  const { value, stderr } = withStderr(t, () => planTypecheckParts(scripts.dir, command, "tsconfig.json", out, process.env, PART));
  assert.equal(value, undefined, "where a file without imports is global, the tree is checked whole");
  assert.match(stderr, /esnext/i);
  const lines: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { lines.push(String(chunk)); return true; });
  assert.equal(await planTypecheckPartsAsync(dir, { file: join(out, "absent"), args: [] }, "tsconfig.json", out, process.env, PART), undefined);
  assert.equal(await planTypecheckPartsAsync(dir, command, "absent.json", out, process.env, PART), undefined);
  t.mock.restoreAll();
  assert.equal(lines.filter((line) => line.includes("checking the whole program")).length, 2);
});

test("W1-T17963 criterion 5: the hosted check stays one whole program behind the required gate", () => {
  const ci = readFileSync(join(REPO_ROOT, ".github", "workflows", "ci.yml"), "utf8");
  const step = ci.slice(ci.indexOf("- name: Typecheck\n"));
  assert.match(step.slice(0, step.indexOf("\n      - name:", 10)), /^ {10}npx tsc -p tsconfig\.json --noEmit$/m);
});

test("W1-T17963 criterion 2: a check's peak is its highest part's, and unknown when any part has no sample", () => {
  assert.deepEqual(combinedObservation([{ peak: 5, rechecked: 1 }, { peak: 9, rechecked: 2 }, { peak: 7, rechecked: 3 }]), { peak: 9, rechecked: 6 });
  assert.deepEqual(combinedObservation([{ peak: 5 }, undefined]), {});
  const seen = new Set<string>();
  assert.equal(newDiagnostics(seen, "a.ts(1,1): error TS1: x\n  more\nb.ts(1,1): error TS2: y\n"), "a.ts(1,1): error TS1: x\n  more\nb.ts(1,1): error TS2: y\n");
  assert.equal(newDiagnostics(seen, "a.ts(1,1): error TS1: x\n  more\na.ts(1,1): error TS1: x\n  other\n"), "a.ts(1,1): error TS1: x\n  other\n");
  assert.equal(newDiagnostics(seen, ""), "");
  assert.deepEqual(partitionRootFiles(["a", "b"], 2, new Set(["a", "b"])), [["a", "b"], ["a", "b"]]);
});
