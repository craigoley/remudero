/**
 * W1-T18663. A product may keep its tests in several folders, such as `src/game/__tests__/` and `src/state/__tests__/`.
 * A proof that named a test by its title was refused for such a product, because the dialect took exactly one folder.
 */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { resolveVitestLeafCandidates } from "#src/lib/check-proof.js";
import { execWhitelistedProof, execWhitelistedProofAsync, parseWhitelistedProof, pinnedVitestCli, type WhitelistedProof } from "#src/lib/review.js";
import { targetProfiles, type TargetProfile } from "#src/lib/target-profiles.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TITLE = "the journal keeps a caught animal";
const GAME = "src/game/__tests__/";
const STATE = "src/state/__tests__/";

/** Stands in for the pinned Vitest: it notes its argv and passes a file that holds the title unless it says BROKEN. */
const FAKE_VITEST = [
  'import { appendFileSync, readFileSync } from "node:fs";',
  "const args = process.argv.slice(2);",
  'const at = args.indexOf("-t");',
  "const title = args[at + 1];",
  'const files = args.slice(at + 2).filter((arg) => !arg.startsWith("--"));',
  'appendFileSync("vitest-calls", JSON.stringify(files) + "\\n");',
  "console.log(`TAP version 13\\n1..${files.length}`);",
  "let failed = false;",
  "files.forEach((file, i) => {",
  '  const text = readFileSync(file, "utf8");',
  '  const ok = !text.includes("BROKEN");',
  "  failed ||= !ok;",
  '  console.log(`${ok ? "ok" : "not ok"} ${i + 1} - ${file} # time=1ms {\\n    1..1`);',
  '  console.log(`    ${ok ? "ok" : "not ok"} 1 - ${title}${text.includes(title) ? " # time=1ms" : " # SKIP"}\\n}`);',
  "});",
  "process.exit(failed ? 1 : 0);",
].join("\n");

/** Registers a product for one test, in the list that core reads from its own data file. */
function register(t: TestContext, suiteRoots: TargetProfile["suiteRoots"], repo = "several-folders"): { owner: string; repo: string } {
  const rows = targetProfiles() as TargetProfile[];
  const row = { owner: "craigoley", repo, suiteRoots };
  rows.push(row);
  t.after(() => { rows.splice(rows.indexOf(row), 1); });
  return { owner: row.owner, repo: row.repo };
}

const vitest = (...roots: string[]): TargetProfile["suiteRoots"] => roots.map((root) => ({ root, runner: "vitest" as const }));

function checkout(t: TestContext, files: Record<string, string>): string {
  const { dir } = ownedFixtureDir(t, "several-test-folders");
  for (const [path, text] of Object.entries({ "node_modules/vitest/vitest.mjs": FAKE_VITEST, ...files })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

const calls = (dir: string): string[][] =>
  readFileSync(join(dir, "vitest-calls"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as string[]);

function proofFor(t: TestContext): WhitelistedProof {
  const proof = parseWhitelistedProof(`unit test: ${TITLE}`, register(t, vitest(GAME, STATE)));
  assert.ok(proof, "a title proof must resolve for a product with two Vitest folders");
  return proof;
}

const holds = `test("${TITLE}", () => {});\n`;
const other = 'test("another behaviour", () => {});\n';

test("W1-T18663: a title proof finds its test in any registered folder of the product", async (t) => {
  const proof = proofFor(t);
  assert.deepEqual(proof.args.slice(1), ["run", "--reporter=tap", "-t", TITLE, GAME, STATE]);
  const dir = checkout(t, { [`${GAME}a.test.ts`]: other, [`${STATE}b.test.ts`]: holds });
  assert.deepEqual(resolveVitestLeafCandidates(dir, proof)?.files, [`${STATE}b.test.ts`]);
  assert.equal(execWhitelistedProof(proof, dir, 10_000, undefined, { preflightBrowsers: () => {} }), "pass");
  assert.equal(await execWhitelistedProofAsync(proof, dir, 10_000, undefined, { preflightBrowsers: () => {} }), "pass");
  assert.deepEqual(calls(dir), [[`${STATE}b.test.ts`], [`${STATE}b.test.ts`]], "only the file that holds the title runs");
});

test("W1-T18663: a title that two folders hold runs in both, and one failure fails the proof", async (t) => {
  const [game, state] = [`${GAME}a.test.ts`, `${STATE}b.test.ts`];
  const deps = { preflightBrowsers: () => {} };
  for (const broken of [game, state, undefined]) {
    // The review names the test files of the change. A passing file it names must not hide the failing one in the other folder.
    for (const changed of [undefined, [game], [state], [game, state]]) {
      const proof: WhitelistedProof = { ...proofFor(t), ...(changed ? { diffTestFiles: changed } : {}) };
      const text = (file: string) => (file === broken ? `${holds}// BROKEN\n` : holds);
      const dir = checkout(t, { [game]: text(game), [state]: text(state) });
      const expected = broken ? "fail" : "pass";
      const label = `broken: ${broken ?? "none"}, changed: ${changed?.join(" and ") ?? "none"}`;
      assert.equal(execWhitelistedProof(proof, dir, 10_000, undefined, deps), expected, label);
      assert.equal(await execWhitelistedProofAsync(proof, dir, 10_000, undefined, deps), expected, label);
      assert.deepEqual(calls(dir), [[game, state], [game, state]], label);
    }
  }
});

test("W1-T18663: a folder that the checkout does not have yet is passed over, and no folder at all is an error", (t) => {
  const proof = proofFor(t);
  const dir = checkout(t, { [`${STATE}b.test.ts`]: other });
  const run = () => execWhitelistedProof(proof, dir, 10_000, undefined, { preflightBrowsers: () => {} });
  assert.equal(run(), "no-match", "a title in no file is never a pass");
  rmSync(join(dir, "src"), { recursive: true });
  assert.throws(run, /cannot inspect Vitest test root/);
  assert.equal(resolveVitestLeafCandidates(dir, proof), undefined);
  writeFileSync(join(dir, "src"), "a file where the folders belong");
  assert.throws(run, /cannot inspect Vitest test root src\/game/, "only an absent folder is passed over");
});

test("W1-T18663: folders under different runners or configs still refuse a title", (t) => {
  const mixed: TargetProfile["suiteRoots"][] = [
    [{ root: GAME, runner: "vitest" }, { root: STATE, runner: "node" }],
    [{ root: GAME, runner: "vitest" }, { root: STATE, runner: "vitest", configPath: "vitest.state.config.ts" }],
  ];
  for (const [i, roots] of mixed.entries()) {
    assert.equal(parseWhitelistedProof(`unit test: ${TITLE}`, register(t, roots, `mixed-${i}`)), null);
  }
});

test("W1-T18663: a product with one test folder keeps the argv it had", (t) => {
  const proof = parseWhitelistedProof(`unit test: ${TITLE}`, register(t, vitest("tests/")));
  assert.deepEqual(proof, {
    kind: "test", command: "node", label: TITLE, runner: "vitest", nameFiltered: true,
    args: [pinnedVitestCli(process.cwd()), "run", "--reporter=tap", "-t", TITLE, "tests/"],
  });
});
