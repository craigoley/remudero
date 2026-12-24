// W1-T18474: a proof that names a test no file holds ends at once, and a title built from a variable runs its own file.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { NAMED_TITLE_RE, STRING_LITERAL_RE, TITLE_CALL_RE, TITLE_HOLE_RE, sourceCanHoldTitle } from "#src/lib/proof-test-titles.js";
import { certainHeadRefusals, execWhitelistedProof, execWhitelistedProofAsync, parseWhitelistedProof } from "#src/lib/review.js";
import { inlineJudgedTally } from "#test/helpers/judged-pool-run.js";
import { closestTestTitle, withClosestTitle } from "#scripts/lib/closest-test-title.mjs";

/** Runs `body` in a tree that holds `files` and a stand-in Vitest. */
async function inTree(files: Record<string, string>, body: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "rmd-proof-title-"));
  try {
    for (const [file, text] of Object.entries({ "package.json": "{}\n", "node_modules/vitest/vitest.mjs": "// fixture\n", ...files })) {
      mkdirSync(dirname(join(dir, file)), { recursive: true });
      writeFileSync(join(dir, file), text);
    }
    await body(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const testFilesIn = (args: readonly string[]): string[] => args.filter((arg) => /^tests?\/.*(?:\.test\.tsx?|\*)$/.test(arg));

const CORE_TREE = {
  "test/scanner.test.ts": "for (const name of [\"old\", \"new\"]) test(`the scanner loads from a package that has only ${name}`, () => {});\n",
  "test/other.test.ts": 'test("something else entirely", () => {});\n',
};
const RENDERED = "the scanner loads from a package that has only new";

test("W1-T18474 criterion 1: a title built from a variable runs only the files that can render it", async () => {
  await inTree(CORE_TREE, async (dir) => {
    const proof = parseWhitelistedProof(`unit test: ${RENDERED}`)!;
    const runs: string[][] = [];
    const tap = `ok 1 - ${RENDERED}\n# duration_ms 4\n`;
    const deps = { preflightBrowsers: () => {} };
    assert.equal(execWhitelistedProof(proof, dir, 1000, (_command, args) => { runs.push(testFilesIn(args)); return tap + inlineJudgedTally(args, dir); }, deps), "pass");
    assert.equal(await execWhitelistedProofAsync(proof, dir, 1000, async (_command, args) => { runs.push(testFilesIn(args)); return tap + inlineJudgedTally(args, dir); }, deps), "pass");
    assert.deepEqual(runs, [["test/scanner.test.ts"], ["test/scanner.test.ts"]]);
  });
});

const CONSOLE = { owner: "craigoley", repo: "remudero-console" };
const CONSOLE_TREE = {
  "tests/unit/inbox.test.tsx": 'describe("Inbox", () => { it("opens", () => {}); });\nit.each(ROWS)("the card names %s as its owner", () => {});\n',
  "tests/unit/totals.test.ts": 'it("adds up the totals of the day", () => {});\n',
  "tests/unit/sums.test.ts": 'it.each([1, 2])("adds %i", (n) => {});\n',
};

test("W1-T18474 criterion 2: a Vitest title in no file ends at once and runs nothing", async () => {
  await inTree(CONSOLE_TREE, async (dir) => {
    const proof = parseWhitelistedProof("unit test: a new test that this commit does not have yet", CONSOLE)!;
    const never = () => { throw new Error("a test run started"); };
    assert.equal(execWhitelistedProof(proof, dir, 1000, never), "no-match");
    assert.equal(await execWhitelistedProofAsync(proof, dir, 1000, async () => never()), "no-match");
    // The pull request changed one test file, as most do. On the base that file does not hold the new title either.
    proof.diffTestFiles = ["tests/unit/totals.test.ts"];
    assert.equal(execWhitelistedProof(proof, dir, 1000, never), "no-match");
    assert.equal(await execWhitelistedProofAsync(proof, dir, 1000, async () => never()), "no-match");
  });
});

test("W1-T18474 criterion 3: a Vitest title that no file holds word for word still finds its test", async () => {
  await inTree(CONSOLE_TREE, (dir) => {
    for (const [title, file] of [["Inbox opens", "tests/unit/inbox.test.tsx"], ["the card names Ada as its owner", "tests/unit/inbox.test.tsx"],
      ["adds 1", "tests/unit/sums.test.ts"]] as const) {
      let files: string[] = [];
      const outcome = execWhitelistedProof(parseWhitelistedProof(`unit test: ${title}`, CONSOLE)!, dir, 1000, (_command, args) => {
        files = testFilesIn(args);
        return `TAP version 13\n1..1\nok 1 - ${file} # time=1ms {\n    ok 1 - ${title} # time=1ms\n}\n`;
      }, { preflightBrowsers: () => {} });
      assert.equal(outcome, "pass");
      assert.deepEqual(files, [file], title);
    }
  });
});

test("W1-T18474 criterion 4: the check before a push names the closest real test", async () => {
  await inTree(CORE_TREE, (dir) => {
    const refusal = (title: string) => withClosestTitle(certainHeadRefusals([{ claim: "it works", proof: `unit test: ${title}` }], dir), dir)[0]?.why;
    assert.match(refusal("something else entirely new")!, /no file under test\/ contains .*; the closest test there is "something else entirely"$/);
    assert.match(refusal("quiet zebras cross roads")!, /no file under test\/ contains the title "quiet zebras cross roads"$/);
  });
});

test("W1-T18474: a title taken from a name keeps its file in the run, and short strings alone do not", () => {
  assert.equal(sourceCanHoldTitle("it(TITLES.first, () => {});", "any title"), true);
  assert.equal(sourceCanHoldTitle('it("opens", () => {});', "Inbox opens"), false);
  assert.equal(sourceCanHoldTitle('it("the card names " + name, () => {});', "the card names Ada"), true);
  assert.equal(sourceCanHoldTitle('it.each(rows)("%s", () => {});', "any title"), true, "a table can fill in the whole title");
  assert.equal(sourceCanHoldTitle("cn(`${size}`, open);", "any title"), false, "a string that is no title fits nothing");
  assert.equal(sourceCanHoldTitle('it("the card names its owner", () => {});', "the card names its owner twice"), false, "a shared part is no match");
  assert.equal(closestTestTitle(['it("a b c d", () => {'], "a b c x"), "a b c d");
  assert.equal(closestTestTitle(["const a = 1;"], "a b c x"), undefined);
});

test("W1-T18474: the three patterns that read a title accept what a runner fills in and refuse plain code", () => {
  assert.equal(STRING_LITERAL_RE.exec("const count = total + 1;"), null);
  assert.equal(STRING_LITERAL_RE.exec("const open = 'no end"), null);
  assert.ok(STRING_LITERAL_RE.exec("it('says it\\'s done', run)"));
  STRING_LITERAL_RE.lastIndex = 0;

  assert.equal(TITLE_HOLE_RE.test("a plain title that costs 5 $ or 10 %"), false);
  assert.equal(TITLE_HOLE_RE.test("a title for ${name}"), true);
  assert.equal(TITLE_HOLE_RE.test("a title for %s"), true);

  assert.equal(NAMED_TITLE_RE.test("it('a quoted title', run)"), false);
  assert.equal(NAMED_TITLE_RE.test("it.each(rows)('a quoted title', run)"), false);
  assert.equal(NAMED_TITLE_RE.test("it(TITLES[0], run)"), true);
  assert.equal(NAMED_TITLE_RE.test("it(titleOf(row), run)"), true);
  assert.equal(NAMED_TITLE_RE.test("if (PATTERN.test(String(value))) return;"), false);

  assert.equal(TITLE_CALL_RE.test("expect("), false);
  assert.equal(TITLE_CALL_RE.test("it.only("), true);
  assert.equal(TITLE_CALL_RE.test("it.each(rows)(\n  "), true);
});
