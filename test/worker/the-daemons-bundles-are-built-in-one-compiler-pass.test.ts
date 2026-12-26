// W1-T19058: the daemon's programs share most of their modules, so the build gives the compiler all of them at once. These
// tests count the compiler's passes and hold every bundle to the bytes that program has when it is built alone.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

interface Entry { name: string; source: string }
interface Built { bundle: string; bytes: number; sha256: string }
interface BuildModule {
  WORKER_ENTRIES: readonly string[];
  CHILD_ENTRIES: readonly Entry[];
  buildChildEntries(opts: { root?: string; entries?: Entry[]; workers?: readonly string[]; outDir?: string; layoutDir?: string }): Promise<{ entries: Built[]; workers: Built[] }>;
}
interface Pass { programs: number; memoryTarget: string | undefined }

const require = createRequire(import.meta.url);
// Required, not imported, so this process holds one instance of the script, as src/lib/child-entry-argv.ts does.
const script = require("#scripts/build-child-entries.mjs") as BuildModule;

/** Counts the compiler passes the build script asks for, and what the environment said at each. */
function countPasses(t: TestContext): Pass[] {
  const real = require("esbuild") as { build(options: { entryPoints: unknown[] }): Promise<unknown> };
  const cached = require.cache[require.resolve("esbuild")]!;
  const passes: Pass[] = [];
  cached.exports = {
    ...real,
    build: (options: { entryPoints: unknown[] }) => {
      passes.push({ programs: options.entryPoints.length, memoryTarget: process.env.GOMEMLIMIT });
      return real.build(options);
    },
  };
  t.after(() => { cached.exports = real; });
  return passes;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-bundle-passes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Two programs and two workers over one shared module. */
function makeTree(t: TestContext): string {
  const root = tempDir(t);
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{ "name": "fixture", "type": "module" }\n');
  writeFileSync(join(root, "src", "lib", "shared.ts"), 'export const where: string = import.meta.url;\nexport const run = (name: string): void => console.log(name, where);\n');
  for (const name of ["one", "two", "lib/first-worker", "lib/second-worker"]) {
    writeFileSync(join(root, "src", `${name}.ts`), `import { run } from "${name.startsWith("lib/") ? "." : "./lib"}/shared.ts";\nrun(${JSON.stringify(name)});\n`);
  }
  return root;
}
const ENTRIES = [{ name: "one", source: "src/one.ts" }, { name: "two", source: "src/two.ts" }];
const WORKERS = ["src/lib/first-worker.ts", "src/lib/second-worker.ts"];

test("W1-T19058 criterion 1: one compiler pass builds every program and one more every worker", async (t) => {
  const inherited = process.env.GOMEMLIMIT;
  t.after(() => { if (inherited === undefined) delete process.env.GOMEMLIMIT; else process.env.GOMEMLIMIT = inherited; });
  delete process.env.GOMEMLIMIT;
  const root = makeTree(t);
  const passes = countPasses(t);
  const { entries, workers } = await script.buildChildEntries({ root, entries: ENTRIES, workers: WORKERS });
  assert.deepEqual([entries.length, workers.length], [2, 2]);
  assert.deepEqual(passes, [{ programs: 2, memoryTarget: "1100MiB" }, { programs: 2, memoryTarget: "1100MiB" }]);
  assert.equal(process.env.GOMEMLIMIT, undefined, "the target is for the compiler, not for what this process starts later");

  process.env.GOMEMLIMIT = "700MiB";
  passes.length = 0;
  await script.buildChildEntries({ root, entries: ENTRIES.slice(0, 1), workers: [] });
  assert.deepEqual(passes, [{ programs: 1, memoryTarget: "700MiB" }], "a target the caller set stays, and no worker means no worker pass");
  assert.equal(process.env.GOMEMLIMIT, "700MiB");
});

/** The real programs of this checkout, which the script builds when it is given no root. */
test("W1-T19058 criterion 2: built together, every declared program and its source map keep the bytes they have when built alone", async (t) => {
  const passes = countPasses(t);
  const [together, alone] = [tempDir(t), tempDir(t)];
  const layoutDir = "dist/child-entries";
  await script.buildChildEntries({ outDir: together, layoutDir });
  assert.equal(passes.length, 2);
  for (const entry of script.CHILD_ENTRIES) await script.buildChildEntries({ entries: [entry], workers: [], outDir: alone, layoutDir });
  for (const worker of script.WORKER_ENTRIES) await script.buildChildEntries({ entries: [], workers: [worker], outDir: alone, layoutDir });
  const names = readdirSync(alone).filter((name) => name !== "manifest.json").sort();
  assert.equal(names.length, 2 * (script.CHILD_ENTRIES.length + script.WORKER_ENTRIES.length), "each program has a bundle and a source map");
  assert.deepEqual(readdirSync(together).filter((name) => name !== "manifest.json").sort(), names);
  assert.deepEqual(names.filter((name) => !readFileSync(join(together, name)).equals(readFileSync(join(alone, name)))), []);
});

test("a program that does not compile fails the build under its own name, and nothing vouches for the others", async (t) => {
  const root = makeTree(t);
  writeFileSync(join(root, "src", "two.ts"), "export const broken = ;\n");
  await assert.rejects(script.buildChildEntries({ root, entries: ENTRIES, workers: WORKERS }), /src\/two\.ts:1:\d+: ERROR/);
  assert.throws(() => readFileSync(join(root, "dist", "child-entries", "manifest.json")), { code: "ENOENT" });
  await assert.rejects(script.buildChildEntries({ root, entries: [ENTRIES[0]!, { name: "three", source: "src/three.ts" }], workers: [] }),
    /child entry three: source src\/three\.ts does not exist/);
});
