/**
 * The counts-only precheck, which the light pre-open gate and every fix round run, counts the ring of source files that
 * import each other. Until then a new module that joined it read "counts OK" and was refused by CI some ten minutes later.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { importRing, measureReach, REACH_CODE_RE } from "#scripts/affected-reach-count.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as census from "#scripts/census-precheck.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";

type Tree = Record<string, string | null>;
type Verdict = { violations: string[]; unmeasured: string | null };

const BASELINE = "scripts/affected-reach-baseline.json";
const NEW = "src/lib/new.ts";
// The import rule reads this file as text, so the fixtures' relative paths are put together here.
const HERE = "./", UP = "../";
const record = (largestScc: number) => JSON.stringify({ importerCount: 9, largestScc, medianReachPercent: 100, importers: [] });
const wired = `export { a } from "${HERE}lib/a.js";\nexport { made } from "${HERE}lib/new.js";\n`;

/** A main whose top and `a` import each other, at its recorded ceiling of two; `leaf` is outside the ring. */
const MAIN: Tree = {
  "package.json": JSON.stringify({ name: "fixture", type: "module", imports: { "#src/*": "./src/*", "#scripts/*": "./scripts/*", "#test/*": "./test/*" } }),
  "src/lib/rule-suites.ts": "export const CENSUS_POPULATION = [];\nexport const RETAINED_RULE_SUITES = [];\n" +
    'export const RULE_SUITE_NAME_RE = /census|ratchet|baseline/;\nexport const RULE_SUITE_DIR = "test/rules/";\n',
  "src/lib/leaf.ts": "export const leaf = 1;\n",
  "src/lib/a.ts": `import type { Top } from "${UP}top.js";\nexport const a = (top: Top) => top;\n`,
  "src/top.ts": `export { a } from "${HERE}lib/a.js";\nexport type Top = string;\n`,
  "test/leaf.test.ts": 'import { leaf } from "#src/lib/leaf.js";\nvoid leaf;\n',
  [BASELINE]: record(2),
};

/** `MAIN` on origin/main and a branch with `change` committed; a null text deletes the file. */
function branch(t: TestContext, change: Tree) {
  const repo = gitRepo({ scope: t, kind: "import-ring", seedCommit: false });
  const commit = (tree: Tree) => {
    for (const [path, text] of Object.entries(tree)) {
      if (text === null) repo.git("rm", "-q", "--", path);
      else {
        mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
        writeFileSync(join(repo.dir, path), text);
        repo.git("add", "--", path);
      }
    }
    repo.git("commit", "-q", "-m", "files");
  };
  commit(MAIN);
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  commit(change);
  return repo;
}

/** The counts-only pass over `root` in this process, with every seam that starts a suite set to throw. */
function counts(t: TestContext, root: string) {
  const neverStarted = () => { throw new Error("a suite must not start"); };
  const out = t.mock.method(console, "log", () => {});
  const err = t.mock.method(console, "error", () => {});
  const status = census.main(["--base", "origin/main", "--counts-only", "--root", root],
    { measure: neverStarted, admitted: neverStarted, runSuites: neverStarted } as never) as number;
  const said = [out, err].flatMap((m) => m.mock.calls.map((c) => (c.arguments as unknown[]).join(" "))).join("\n");
  out.mock.restore();
  err.mock.restore();
  return { status, said };
}

/** What the ratchet itself counts on the tree checked out in `repo`. */
function ratchet(repo: ReturnType<typeof gitRepo>): number {
  const paths = repo.git("ls-files").split("\n").filter((p) => REACH_CODE_RE.test(p));
  return (measureReach(new Map(paths.map((p) => [p, readFileSync(join(repo.dir, p), "utf8")])), { root: repo.dir }) as { largestScc: number }).largestScc;
}

test("the quick count refuses a source file that joins the import ring, and names the file and the imports that did it", (t) => {
  const change: Tree = { [NEW]: `import type { Top } from "${UP}top.js";\nexport const made: Top = "";\n`, "src/top.ts": `${wired}export type Top = string;\n` };
  const repo = branch(t, change);
  const joined = counts(t, repo.dir);
  assert.equal(joined.status, 1, joined.said);
  assert.match(joined.said, /^ {2}affected-reach: largestScc 3 > ceiling 2: this branch takes src\/lib\/new\.ts into the ring of files that import each other, through src\/lib\/new\.ts -> src\/top\.ts, src\/top\.ts -> src\/lib\/new\.ts — a type import counts too, /m);

  // A fix round asks from its snapshot, without git, and reads the same.
  const texts: Tree = { ...MAIN, ...change };
  const round = census.importRingGrowth({ root: repo.dir, changed: Object.keys(change), snapshot: { root: repo.dir, headPaths: Object.keys(texts) },
    readHead: (p: string) => texts[p] ?? null, readBase: (p: string) => MAIN[p] ?? null }) as Verdict;
  assert.equal(round.violations.length, 1, String(round.unmeasured));
  assert.ok(joined.said.includes(`  ${round.violations[0]}`), round.violations[0]);

  // The repair it names: the same file, handed what it needs by its caller.
  const repaired = counts(t, branch(t, { [NEW]: "export const made = <T>(top: T): T => top;\n", "src/top.ts": `${wired}export type Top = string;\n` }).dir);
  assert.equal(repaired.status, 0, repaired.said);
  assert.match(repaired.said, /counts OK — 2 changed file\(s\)/);
});

test("the quick count refuses a grown ring exactly when the reach ratchet's own counter puts it over the ceiling", (t) => {
  const top = `${wired}export type Top = string;\n`;
  const forms: Record<string, [Tree, "over" | "within"]> = {
    "an alias": [{ [NEW]: 'import type { Top } from "#src/top.js";\nexport const made: Top = "";\n', "src/top.ts": top }, "over"],
    "a late import": [{ [NEW]: `export const made = () => import("${UP}top.js");\n`, "src/top.ts": top }, "over"],
    "an old file that joins": [{ "src/lib/leaf.ts": `export type { Top } from "${UP}top.js";\nexport const leaf = 1;\n`, "src/top.ts": `export { leaf } from "${HERE}lib/leaf.js";\n${MAIN["src/top.ts"]}` }, "over"],
    "a ceiling the branch raised": [{ [NEW]: `import type { Top } from "${UP}top.js";\nexport const made: Top = "";\n`, "src/top.ts": top, [BASELINE]: record(3) }, "over"],
    "a second, smaller ring": [{ [NEW]: `export * from "${HERE}newer.js";\n`, "src/lib/newer.ts": `export * from "${HERE}new.js";\n` }, "within"],
    "one joins as another leaves": [{ [NEW]: `import type { Top } from "${UP}top.js";\nexport const made: Top = "";\n`, "src/lib/a.ts": "export const a = 1;\n", "src/top.ts": top }, "within"],
    "an import of a package": [{ "src/lib/leaf.ts": 'import "node:fs";\nexport const leaf = 1;\n' }, "within"],
  };
  for (const [what, [change, expected]] of Object.entries(forms)) {
    const repo = branch(t, change);
    assert.equal(ratchet(repo) > 2 ? "over" : "within", expected, `${what}: the ratchet counts ${ratchet(repo)}`);
    const read = counts(t, repo.dir);
    assert.equal(read.status, expected === "over" ? 1 : 0, `${what}: ${read.said}`);
    assert.equal(/largestScc \d+ > ceiling 2/.test(read.said), expected === "over", `${what}: ${read.said}`);
  }
  // A main with room under its ceiling takes the new member.
  const files = new Map([["src/x.ts", `export * from "${HERE}y.js";\n`], ["src/y.ts", `export * from "${HERE}x.js";\nexport * from "${HERE}z.js";\n`], ["src/z.ts", ""]]);
  assert.deepEqual(importRing(files, {}), { "src/x.ts": ["src/y.ts"], "src/y.ts": ["src/x.ts"] });
});

/** The count alone over `head` in a real checkout, with `answers` standing in for what its child prints, one per start. */
function growth(t: TestContext, head: Tree, answers: unknown[], extra: Record<string, unknown> = {}) {
  const asked: { trees: { paths: string[]; texts: Tree }[] }[] = [];
  const texts: Tree = { ...MAIN, ...head };
  const verdict = census.importRingGrowth({ root: branch(t, head).dir, changed: Object.keys(head), readHead: (p: string) => texts[p] ?? null, readBase: (p: string) => MAIN[p] ?? null,
    run: (_bin: string, _args: string[], options: { input: string }) => {
      asked.push(JSON.parse(options.input));
      const answer = answers[asked.length - 1];
      return answer instanceof Error ? { error: answer } : { status: 0, stdout: JSON.stringify(answer) };
    }, ...extra }) as Verdict;
  return { verdict, asked };
}
const ring = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`src/m${i}.ts`, []]));
const JOINS: Tree = { [NEW]: `export type { Top as made } from "${UP}top.js";\n` };

test("the quick count reads no tree without a new import, and the whole tree only once the ring has grown", (t) => {
  const quietly: Tree[] = [{ "src/lib/leaf.ts": "export const leaf = 2;\n" }, { "src/lib/a.ts": `${MAIN["src/lib/a.ts"]}// edited\n` },
    { "test/new.test.ts": 'import { leaf } from "#src/lib/leaf.js";\n' }, { "src/lib/leaf.ts": 'import "node:fs";\n' }];
  for (const quiet of quietly) {
    const { verdict, asked } = growth(t, quiet, []);
    assert.deepEqual([verdict, asked.length], [{ violations: [], unmeasured: null }, 0], JSON.stringify(quiet));
  }
  assert.deepEqual(growth(t, JOINS, [], { readHead: (p: string) => JOINS[p] ?? null, readBase: () => null }).verdict, { violations: [], unmeasured: null }, "no recorded ceiling, no such ratchet");

  const same = growth(t, JOINS, [[ring(2), ring(2)]]);
  assert.deepEqual([same.verdict.violations, same.asked.length], [[], 1]);
  assert.ok(same.asked[0]!.trees.every((tree) => tree.paths.includes("src/top.ts") && !tree.paths.some((p) => p.startsWith("test/"))));
  assert.deepEqual(same.asked[0]!.trees.map((tree) => tree.texts), [{}, { [NEW]: null }], "the second tree is this one as the base had it");

  const roomy = growth(t, JOINS, [[ring(2), ring(1)], [ring(2)]]);
  assert.deepEqual([roomy.verdict, roomy.asked.length], [{ violations: [], unmeasured: null }, 2], "a ring that grew under its ceiling");
  assert.ok(roomy.asked[1]!.trees[0]!.paths.includes("test/leaf.test.ts"));

  const many = growth(t, JOINS, [[ring(9), ring(2)], [ring(9)]]);
  assert.match(many.verdict.violations[0]!, /largestScc 9 > ceiling 2: this branch takes src\/m2\.ts, .*src\/m6\.ts and 2 more into the ring/);
});

test("a ring that cannot be counted is reported as not measured, never as a pass", (t) => {
  assert.match(growth(t, JOINS, [new Error("spawnSync node ETIMEDOUT")]).verdict.unmeasured!, /could not run to completion: spawnSync node ETIMEDOUT/);
  assert.match(growth(t, JOINS, [[ring(3)]]).verdict.unmeasured!, /not one ring per tree/);
  assert.match(growth(t, JOINS, [[null, ring(1)]]).verdict.unmeasured!, /not one ring per tree/);
  const unrecorded = counts(t, branch(t, { ...JOINS, "src/top.ts": wired, [BASELINE]: "{}" }).dir);
  assert.equal(unrecorded.status, 2, unrecorded.said);
  assert.match(unrecorded.said, /affected-reach count NOT MEASURED - .*records no largestScc on this branch/);
  assert.doesNotMatch(unrecorded.said, /counts OK/);
});
