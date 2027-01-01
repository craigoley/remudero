// The finder of census suites follows a walk through the functions that call it. It built one pattern for
// each pair of functions of a module, and that was most of the time it took on every build and repair.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import { callsHelperWalker, callsLoadedWalker } from "#scripts/diff-class.mjs";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FUNCTIONS = 80;
/** Spelled in parts, so that this file does not read as a suite that lists a directory of its own. */
const LIST = ["readdir", "Sync"].join("");
const AREAS = new Set(["src/", "src/lib/"]);

/** A module of `FUNCTIONS` functions: `step0` lists src, each other one calls the one after it in the file. */
function moduleTree(t: TestContext): string {
  const root = ownedFixtureDir(t, "census-finder").dir;
  mkdirSync(join(root, "src", "lib"), { recursive: true });
  const chain = Array.from({ length: FUNCTIONS - 1 }, (_, i) => FUNCTIONS - 1 - i)
    .map((i) => `export function step${i}(root: string) { return step${i - 1}(root); }`);
  writeFileSync(join(root, "src", "lib", "walker.ts"), [
    `import { ${LIST} } from "node:fs";`,
    ...chain,
    `export function step0(root: string) { return ${LIST}(join(root, "src")); }`,
    "export function apart(root: string) { return nested.step0(root) ?? mystep0(root); }",
  ].join("\n"));
  return root;
}

/** How many patterns `run` builds, beside its answer. */
function patternsBuilt<T>(run: () => T): { built: number; answer: T } {
  const real = globalThis.RegExp;
  let built = 0;
  globalThis.RegExp = new Proxy(real, { construct: (target, args) => ((built += 1), Reflect.construct(target, args)) });
  try {
    return { answer: run(), built };
  } finally {
    globalThis.RegExp = real;
  }
}

const suite = (name: string, argument: string) =>
  `import { ${name}, } from "#src/lib/walker.js";\ntest("x", () => { ${name}(${argument}); });\n`;

test("a walk is followed to its last caller without a pattern for each pair of functions", (t) => {
  const root = moduleTree(t);
  const { answer, built } = patternsBuilt(() => callsHelperWalker(suite(`step${FUNCTIONS - 1}`, "REPO_ROOT"), join(root, "test"), root, AREAS));
  assert.equal(answer, true);
  assert.ok(built < FUNCTIONS * 10, `${built} patterns for ${FUNCTIONS} functions`);
});

test("only a call of the walker itself on the repository itself selects a suite", (t) => {
  const root = moduleTree(t);
  const selects = (content: string) => callsHelperWalker(content, join(root, "test"), root, AREAS);
  assert.equal(selects(suite("step3", "fixture.dir")), false, "a walk of a fixture");
  assert.equal(selects(suite("apart", "REPO_ROOT")), false, "a function whose calls only end in the walker's name");
  assert.equal(selects(suite("step3", " repoRoot( ) ")), true);
  assert.equal(selects(suite("step3", "process.cwd()")), true);
  assert.equal(selects('import { step3 as walk } from "#src/lib/walker.js";\nother.walk(REPO_ROOT);\n'), false, "another object's method");
  assert.equal(selects('import { step3 as walk } from "#src/lib/walker.js";\nwalk\n  (REPO_ROOT);\n'), true);
});

test("a loaded module's walker is found by its own name and by the name of the module", (t) => {
  const root = moduleTree(t);
  const loaded = (bound: string, call: string) => callsLoadedWalker(
    `const SCRIPT = join(REPO_ROOT, "src", "lib", "walker.ts");\nconst ${bound} = await import(pathToFileURL(SCRIPT).href);\n${call};\n`, root, AREAS);
  assert.equal(loaded("walker", "walker.step3(REPO_ROOT)"), true);
  assert.equal(loaded("walker", "outer.walker.step3(REPO_ROOT)"), false);
  assert.equal(loaded("{ step3: walk }", "walk(REPO_ROOT)"), true);
  assert.equal(loaded("walker", "walker.apart(REPO_ROOT)"), false);
});
