/**
 * W1-T19055 — a new worktree's type check starts from the canonical checkout's saved result, and tsc keeps it.
 *
 * From 2026-12-22 every part named the tree in its settings and its packages at the wrong place, so tsc kept nothing:
 * 136 checks a day said `warm` and took the memory of a cold one. These tests run the real compiler over small parts.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { typecheckStep } from "#src/lib/commit-message.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { harnessTypecheck } from "#src/lib/merge-probe.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { installedTypescriptVersion, recordTypecheckPeak, watchTypecheckReuse, type TypecheckPeakRow } from "#src/lib/typecheck-buildinfo.js";
import { combinedObservation } from "#src/lib/typecheck-parts.js";
import { prepareTypecheckPasses, runTypecheck } from "#src/lib/typecheck-run.js";
import { readRelayedTypecheckPeaks } from "#src/lib/worker-provider.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const INSTALLED = join(REPO_ROOT, "node_modules");
const OPTIONS = { target: "ES2022", module: "nodenext", strict: true, types: ["rmd-globals"], skipLibCheck: true, noEmit: true };
/** The fixtures' own imports, spelled in pieces: this file itself imports nothing by location. */
const SHARED = ["..", "src", "shared.js"].join("/");
const SCANNER = ["..", "node_modules", "typescript", "dist", "ast", "index.js"].join("/");
const testFile = (i: number): string => `import { width } from "${SHARED}";
import { SyntaxKind } from "typescript/ast";
import { depth } from "rmd-lib";
const spare = 1;
export const t${i}: number = width(${i}) + rmdGlobal + depth;
export const kind: SyntaxKind = SyntaxKind.Unknown;
`;
const FILES: Record<string, string> = {
  "package.json": '{"type":"module"}',
  "tsconfig.json": JSON.stringify({ compilerOptions: OPTIONS, include: ["src/**/*.ts", "test/**/*.ts"] }),
  "src/shared.ts": "export const width = (n: number): number => n * 2;\n",
  // As src/lib/typescript-scanner.ts does: tsc then names the package's files through the tree.
  "src/scanner.ts": `export { SyntaxKind } from "${SCANNER}";\n`,
  ...Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`test/t${i}.ts`, testFile(i)])),
};
const PART = 700;
const noWait = { memoryHeadroom: () => undefined, ledger: () => {} };

function write(root: string, files: Record<string, string>): void {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), text);
  }
}

/** An install with two small packages of its own, beside the real compiler. */
function install(modules: string): void {
  mkdirSync(modules);
  for (const name of [".bin", "typescript"]) symlinkSync(join(INSTALLED, name), join(modules, name));
  write(modules, {
    "@types/rmd-globals/package.json": '{"name":"@types/rmd-globals","version":"1.0.0","types":"index.d.ts"}',
    "@types/rmd-globals/index.d.ts": "declare const rmdGlobal: number;\n",
    "rmd-lib/package.json": '{"name":"rmd-lib","version":"1.0.0","type":"module","exports":{".":{"types":"./index.d.ts"}}}',
    "rmd-lib/index.d.ts": "export declare const depth: number;\n",
  });
}

/**
 * The canonical checkout, already checked in parts, and a new worktree of it deeper in the file system.
 * `place`: whether the worktree's path sorts after the canonical one or before it, which {@link saved} depends on.
 */
function layout(t: TestContext, modules: "linked" | "own" = "linked", place: "after" | "before" = "after") {
  const repo = gitRepo({ kind: "typecheck-reuse" });
  t.after(() => repo.cleanup());
  const canonical = realpathSync(repo.dir);
  install(join(canonical, "node_modules"));
  write(canonical, FILES);
  // Twice, as a checkout in use: the first check finds the packages' global files that the shared part then loads too.
  for (let i = 0; i < 2; i += 1) assert.equal(check(t, canonical).status, 0);
  const home = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}typecheck-${place === "after" ? "worktree" : "lane"}-`)));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "worktrees"));
  const lane = repo.addWorktree(join(home, "worktrees", "lane"), "lane").dir;
  if (modules === "own") install(join(lane, "node_modules"));
  else symlinkSync(join(canonical, "node_modules"), join(lane, "node_modules"));
  write(lane, FILES);
  return { canonical, lane, home };
}

const errorLines = (text: string): string[] => text.split("\n").filter((line) => /error TS\d+/.test(line)).map((line) => line.replace(/^.*(?=(?:src|test)\/)/, "")).sort();
const whole = (dir: string): string[] =>
  errorLines(spawnSync(join(dir, "node_modules", ".bin", "tsc"), ["-p", "tsconfig.json", "--noEmit"], { cwd: dir, encoding: "utf8" }).stdout);

/**
 * What tsc reuses of a saved result: its files, hashes, settings and diagnostics.
 *
 * Without the order of its package.json lists: tsc sorts them by path, so it writes the result again, unchanged
 * otherwise, for a worktree whose path sorts before the canonical one. Without `root`, the files the part was started
 * with: tsc brings that list up to date only when it writes, so the seed may still hold the one of the check before.
 */
function saved(buildInfo: string): string {
  const info = JSON.parse(readFileSync(buildInfo, "utf8")) as { packageJsons?: string[]; missingPackageJsons?: string[]; root?: unknown };
  delete info.root;
  info.packageJsons?.sort();
  info.missingPackageJsons?.sort();
  return JSON.stringify(info);
}

/** `npm run typecheck` on `dir`: its exit, its errors and its ledger row. */
function check(t: TestContext, dir: string) {
  const out: string[] = [];
  const mock = t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { out.push(String(chunk)); return true; });
  let status: number;
  try {
    status = runTypecheck(dir, [], { partBytes: PART, testSlot: noWait, log: () => {} });
  } finally {
    mock.mock.restore();
  }
  const owner = realpathSync(spawnSync("git", ["-C", dir, "rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).stdout.trim());
  const rows = readFileSync(ledgerPathFor({ root: dirname(owner) }), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as TypecheckPeakRow).filter((row) => row.step === "typecheck.peak");
  return { status, errors: errorLines(out.join("")), row: rows.at(-1)! };
}

for (const [modules, place] of [["linked", "after"], ["linked", "before"], ["own", "after"]] as const) {
  const where = place === "after" ? "" : ", also where its path sorts before the canonical checkout's";
  test(`W1-T19055 criterion 1: a new worktree with ${modules} dependencies keeps every part of the saved result${where}`, (t) => {
    const { lane } = layout(t, modules, place);
    const prepared = prepareTypecheckPasses(lane, undefined, PART);
    prepared.release();
    assert.deepEqual([prepared.seed, prepared.warm], ["seeded", true]);
    assert.ok(prepared.passes.length > 2);
    const seeds = prepared.passes.map(({ buildInfo }) => saved(buildInfo!));
    const { status, row } = check(t, lane);
    assert.equal(status, 0);
    prepared.passes.forEach(({ buildInfo }, i) => {
      assert.ok(saved(buildInfo!) === seeds[i], `part ${i + 1}: tsc had no file, hash or setting of the seed to correct`);
    });
    assert.deepEqual([row.warm, row.changed_files, row.reuse_lost], [true, 0, undefined]);
  });
}

test("W1-T19055 criterion 2: an error in a test that depends on a type changed in source is found, as the whole check finds it", (t) => {
  const { lane } = layout(t);
  write(lane, { "src/shared.ts": "export const width = (n: number): string => String(n);\n" });
  const { status, errors, row } = check(t, lane);
  assert.notEqual(status, 0);
  assert.equal(errors.length, 6, "every test, and none of them was edited");
  assert.deepEqual(errors, whole(lane));
  assert.deepEqual([row.warm, row.changed_files, row.reuse_lost], [true, 1, undefined], "a changed source is not a lost result");
});

test("W1-T19055 criterion 3: other types or another version of a package are checked in full, and the row names the package", (t) => {
  const { lane } = layout(t, "own");
  write(lane, { "node_modules/@types/rmd-globals/index.d.ts": "declare const rmdGlobal: { nested: true };\n" });
  const globals = check(t, lane);
  assert.equal(globals.errors.length, 6);
  assert.deepEqual(globals.errors, whole(lane));
  assert.deepEqual([globals.row.warm, globals.row.reuse_lost], [true, "globals:@types/rmd-globals"]);
  install(join(lane, "fresh"));
  cpSync(join(lane, "fresh", "@types"), join(lane, "node_modules", "@types"), { recursive: true });
  assert.equal(check(t, lane).status, 0);
  write(lane, { "node_modules/rmd-lib/index.d.ts": "export declare const depth: { nested: true };\n" });
  const imported = check(t, lane);
  assert.equal(imported.errors.length, 6);
  assert.deepEqual(imported.errors, whole(lane));
  assert.equal(imported.row.reuse_lost, "packages:rmd-lib");
});

test("W1-T19055 criterion 5: a package that moved its declarations is named, and one that a changed source dropped is not", (t) => {
  const { lane } = layout(t, "own");
  rmSync(join(lane, "node_modules/rmd-lib/index.d.ts"));
  write(lane, {
    "node_modules/rmd-lib/package.json": '{"name":"rmd-lib","version":"2.0.0","type":"module","exports":{".":{"types":"./types/main.d.ts"}}}',
    "node_modules/rmd-lib/types/main.d.ts": "export declare const depth: number;\n",
  });
  const moved = check(t, lane);
  assert.deepEqual([moved.status, moved.row.changed_files, moved.row.reuse_lost], [0, 0, "packages:rmd-lib"]);
  // As long as before, so the tree keeps its part count.
  write(lane, Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`test/t${i}.ts`, testFile(i).replace(/^import .*rmd-lib.*$/m, (line) => "const depth = 1;".padEnd(line.length))])));
  const dropped = check(t, lane);
  assert.deepEqual([dropped.status, dropped.row.reuse_lost], [0, undefined]);
  assert.equal(dropped.row.warm, true);
  assert.ok(dropped.row.changed_files! > 0);
});

test("W1-T19055 criterion 3: another TypeScript version starts from nothing", (t) => {
  const { lane } = layout(t, "own"), own = join(lane, "node_modules", "typescript");
  rmSync(own);
  mkdirSync(own);
  for (const name of readdirSync(join(INSTALLED, "typescript"))) if (name !== "package.json") symlinkSync(join(INSTALLED, "typescript", name), join(own, name));
  const manifest = JSON.parse(readFileSync(join(INSTALLED, "typescript", "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(own, "package.json"), JSON.stringify({ ...manifest, version: "0.0.1-fixture" }));
  const { status, row } = check(t, lane);
  assert.equal(status, 0);
  assert.deepEqual([row.warm, row.changed_files, row.reuse_lost], [false, undefined, undefined]);
});

test("W1-T19055 criterion 3: a real change to the compiler settings is checked in full, and the row names the setting", (t) => {
  const { lane } = layout(t);
  write(lane, { "tsconfig.json": FILES["tsconfig.json"]!.replace('"strict":true', '"strict":true,"noUnusedLocals":true') });
  const { errors, row } = check(t, lane);
  assert.equal(errors.length, 6, "the setting is broken by files that nobody edited");
  assert.deepEqual(errors, whole(lane));
  assert.deepEqual([row.warm, row.reuse_lost], [true, "settings:noUnusedLocals"]);
});

test("W1-T19055 criterion 4: a missing or damaged saved result is never trusted", (t) => {
  const { canonical, lane } = layout(t);
  const files = readdirSync(join(canonical, ".git")).filter((name) => name.endsWith(".tsbuildinfo"));
  assert.ok(files.length > 2);
  rmSync(join(canonical, ".git", files[0]!));
  for (const name of files.slice(1)) writeFileSync(join(canonical, ".git", name), '{"version":');
  write(lane, { "test/t3.ts": testFile(3).replace(": number", ": string") });
  const { errors, row } = check(t, lane);
  assert.equal(errors.length, 1);
  assert.deepEqual(errors, whole(lane));
  assert.equal(row.warm, false);
});

test("W1-T19055 criterion 5: the preflight and the merge check record what was reused, and why it was not", async (t) => {
  const { canonical, lane, home } = layout(t);
  const rows = () => readFileSync(ledgerPathFor({ root: canonical }), "utf8").trim().split("\n").map((line) => JSON.parse(line) as TypecheckPeakRow);
  write(lane, { "tsconfig.json": FILES["tsconfig.json"]!.replace('"strict":true', '"strict":true,"noImplicitReturns":true') });
  assert.equal(typecheckStep(lane, undefined, noWait, undefined, PART).ok, true);
  assert.deepEqual([rows().at(-1)!.entry, rows().at(-1)!.reuse_lost], ["preflight", "settings:noImplicitReturns"]);

  const merged: TypecheckPeakRow[] = [];
  const merge = harnessTypecheck(join(INSTALLED, "typescript", "bin", "tsc"), home, (file, args, options) => spawn(file, [...args], options),
    { canonical: { root: canonical, buildInfo: join(home, "saved.tsbuildinfo") }, tsVersion: installedTypescriptVersion(canonical)! },
    (row) => merged.push(row), () => 1, noWait, PART);
  await merge(canonical, join(canonical, "node_modules"));
  write(canonical, { "src/shared.ts": "export const width = (n: number): number => n * 3;\n" });
  assert.equal((await merge(canonical, join(canonical, "node_modules"))).status, 0);
  assert.deepEqual(merged.map((row) => [row.warm, row.changed_files, row.reuse_lost]), [[false, undefined, undefined], [true, 1, undefined]]);
});

test("W1-T19055 criterion 5: a relayed row keeps the reason, and only in its known form", (t) => {
  let relayed = "";
  t.mock.method(process.stderr, "write", (chunk: string) => { relayed += chunk; return true; });
  const parts = combinedObservation([{ peak: 1, reuse: { changed: 2 } }, { peak: 3, reuse: { changed: 1, lost: "globals:@types/node" } }]);
  recordTypecheckPeak(() => { throw Object.assign(new Error("EROFS"), { code: "EROFS" }); }, "npm", true, parts, "", 5, 2);
  const [row] = readRelayedTypecheckPeaks(relayed);
  assert.deepEqual([row!.changed_files, row!.reuse_lost], [2, "globals:@types/node"]);
  const [odd] = readRelayedTypecheckPeaks(relayed.replace("globals:@types/node", "free text here"));
  assert.deepEqual([odd!.warm, odd!.reuse_lost], [true, undefined]);
});

test("W1-T19055 criterion 5: an unreadable saved result is said once and measured as nothing", (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}typecheck-reuse-`)));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let said = "";
  t.mock.method(process.stderr, "write", (chunk: string) => { said += chunk; return true; });
  assert.equal(watchTypecheckReuse(join(home, "absent"))(), undefined);
  assert.equal(watchTypecheckReuse(undefined)(), undefined);
  assert.equal(said, "");
  writeFileSync(join(home, "damaged"), "{");
  assert.equal(watchTypecheckReuse(join(home, "damaged"))(), undefined);
  assert.match(said, /reuse not measured/);
  assert.ok(existsSync(join(home, "damaged")));
});
