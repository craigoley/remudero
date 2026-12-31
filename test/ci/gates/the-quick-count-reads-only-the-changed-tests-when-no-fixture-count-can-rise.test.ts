// The quick census count runs in every commit, build and repair. For any changed test file it put every test file in the
// repository through the TypeScript scanner, twice, although only a changed file can move a count.
import assert from "node:assert/strict";
import { test } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import { evaluateCensusPrecheck } from "#scripts/census-precheck.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { FIXTURE_COPY_SIGNATURES, countFixtureCopiesInTexts, fixtureCopyScans } from "#scripts/fixture-copy-census.mjs";

type Tree = Record<string, string>;
const BASELINE = "scripts/fixture-copy-baseline.json";
const builder = (name: string): string => `function ${name}(dir: string) { return dir; }\n`;

/** The precheck's fixture-copy refusals of `head` against `base`, and how many texts it scanned for them. */
function check(head: Tree, base: Tree): { refused: string[]; scans: number } {
  const changed = [...new Set([...Object.keys(head), ...Object.keys(base)])].filter((p) => head[p] !== base[p]);
  const before = fixtureCopyScans();
  const refused = (evaluateCensusPrecheck({
    changed,
    readHead: (p: string) => head[p] ?? null,
    readBase: (p: string) => base[p] ?? null,
    measuredFiles: [],
    testFiles: Object.keys(head).filter((p) => p.startsWith("test/")).map((p) => p.slice("test/".length)),
  }) as string[]).filter((line) => line.startsWith("fixture-copy: ")).map((line) => line.split(" — ")[0]!);
  return { refused, scans: fixtureCopyScans() - before };
}

/** What a full count of both trees refuses: the rule as it stood. */
function fullCount(head: Tree, base: Tree): string[] {
  const count = (tree: Tree) => countFixtureCopiesInTexts(Object.entries(tree).filter(([p]) => p.startsWith("test/"))) as Record<string, number>;
  const ceiling = (tree: Tree) => JSON.parse(tree[BASELINE]!) as Record<string, number>;
  const [h, b, hc, bc] = [count(head), count(base), ceiling(head), ceiling(base)];
  return (FIXTURE_COPY_SIGNATURES as string[]).filter((s) => h[s]! > (hc[s] ?? 0) && (b[s]! <= (bc[s] ?? 0) || h[s]! > b[s]!))
    .map((s) => `fixture-copy: ${s} ${h[s]} > baseline ${hc[s] ?? 0}`);
}

const rest: Tree = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`test/rest-${i}.test.ts`, builder(`seedRepo${"abcdefghijklmnopqrst"[i]}`)]));
const baseTree: Tree = { ...rest, [BASELINE]: JSON.stringify({ repoBuilderFunctionNames: 21 }), "test/own.test.ts": `${builder("makeRepo")}// one\n` };

test("the quick count reads only the changed test files when none of them adds to a fixture count", () => {
  const { refused, scans } = check({ ...baseTree, "test/own.test.ts": `${builder("makeRepo")}// two\n`, "test/new.test.ts": "const plain = 1;\n" }, baseTree);
  assert.deepEqual(refused, []);
  assert.equal(scans, 2, "the changed file's two texts, and none of the twenty others");
});

test("the quick count reads each test file once when a changed file adds a fixture helper", () => {
  const { refused, scans } = check({ ...baseTree, "test/new.test.ts": builder("cloneRepo") }, baseTree);
  assert.deepEqual(refused, ["fixture-copy: repoBuilderFunctionNames 22 > baseline 21"]);
  assert.equal(scans, 22, "the twenty others, the unchanged own file and the new file, once each");
});

test("the quick count refuses exactly what a full count of both trees refuses", () => {
  // Joined from parts, so that this file is no git init site and no gh shim itself.
  const init = ['git(["in', 'it"]);\n'].join("");
  const shim = ['writeFileSync(join(bin, "g', 'h"), body); env.PATH = bin;\n'].join("");
  const edits: Record<string, Tree> = {
    "a name another file also declares": { ...baseTree, "test/new.test.ts": builder("seedRepoa") },
    "a renamed helper whose old name is gone": { ...baseTree, "test/own.test.ts": builder("otherRepo") },
    "a renamed helper whose old name lives on elsewhere": { ...baseTree, "test/rest-0.test.ts": builder("otherRepo"), "test/new.test.ts": builder("seedRepoa") },
    "a git init site moved between files": { ...baseTree, "test/new.test.ts": init },
    "a gh shim": { ...baseTree, "test/new.test.ts": shim },
    "a GitHub fake and a ledger helper": { ...baseTree, "test/new.test.ts": builder("fakeGitHub") + builder("writeLedger") },
    "a removed file": Object.fromEntries(Object.entries(baseTree).filter(([p]) => p !== "test/own.test.ts")),
    "a lowered ceiling with no other change": { ...baseTree, [BASELINE]: JSON.stringify({ repoBuilderFunctionNames: 20 }) },
    "a lowered ceiling beside a harmless edit": { ...baseTree, [BASELINE]: JSON.stringify({ repoBuilderFunctionNames: 20 }), "test/new.test.ts": "const plain = 1;\n" },
    "a raised ceiling with the helper it covers": { ...baseTree, [BASELINE]: JSON.stringify({ repoBuilderFunctionNames: 22 }), "test/new.test.ts": builder("cloneRepo") },
  };
  const verdicts = Object.entries(edits).map(([name, head]) => {
    assert.deepEqual(check(head, baseTree).refused, fullCount(head, baseTree), name);
    return fullCount(head, baseTree).length > 0;
  });
  assert.ok(verdicts.includes(true) && verdicts.includes(false), "control: the edits hold both verdicts");
  // The base is already past its ceiling: only a branch that adds more is refused.
  const over: Tree = { ...baseTree, [BASELINE]: JSON.stringify({ repoBuilderFunctionNames: 5 }) };
  assert.deepEqual(check({ ...over, "test/new.test.ts": "const plain = 1;\n" }, over).refused, []);
  const grown: Tree = { ...over, "test/new.test.ts": builder("cloneRepo") };
  assert.deepEqual(check(grown, over).refused, fullCount(grown, over));
  assert.equal(fullCount(grown, over).length, 1);
});
