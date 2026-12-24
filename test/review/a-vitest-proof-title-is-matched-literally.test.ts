/**
 * W1-T18772 — Vitest reads its `-t` value as a regular expression, so a title proof with brackets in it matched no test.
 * OBSERVED 2026-12-24: a finished product build was refused because "(seed 1)" in a proof's title was read as a group.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { execWhitelistedProof, execWhitelistedProofAsync, parseWhitelistedProof, type WhitelistedProof } from "#src/lib/review.js";
import { targetProfiles, type TargetProfile } from "#src/lib/target-profiles.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FILE = "tests/fight.test.ts";

/** Stands in for the pinned Vitest: like the real one, it runs the tests whose name matches `new RegExp(<-t value>)`. */
const FAKE_VITEST = [
  'import { readFileSync } from "node:fs";',
  "const args = process.argv.slice(2);",
  'const pattern = new RegExp(args[args.indexOf("-t") + 1]);',
  `const names = [...readFileSync("${FILE}", "utf8").matchAll(/^test\\("(.*)", \\(\\) => \\{(.*)\\}\\);$/gm)];`,
  "let failed = false;",
  `console.log("TAP version 13\\n1..1\\nok 1 - ${FILE} # time=1ms {\\n    1.." + names.length);`,
  "names.forEach(([, name, body], i) => {",
  "  const runs = pattern.test(name), ok = !runs || !body.includes('BROKEN');",
  "  failed ||= !ok;",
  '  console.log(`    ${ok ? "ok" : "not ok"} ${i + 1} - ${name}${runs ? " # time=1ms" : " # SKIP"}`);',
  "});",
  'console.log("}");',
  "process.exit(failed ? 1 : 0);",
].join("\n");

function proofFor(t: TestContext, title: string): WhitelistedProof {
  const rows = targetProfiles() as TargetProfile[];
  const row: TargetProfile = { owner: "craigoley", repo: "literal-titles", suiteRoots: [{ root: "tests/", runner: "vitest" }] };
  rows.push(row);
  t.after(() => { rows.splice(rows.indexOf(row), 1); });
  const proof = parseWhitelistedProof(`unit test: ${title}`, { owner: row.owner, repo: row.repo });
  assert.ok(proof, `a title proof must resolve: ${title}`);
  return proof;
}

function checkout(t: TestContext, text: string): string {
  const { dir } = ownedFixtureDir(t, "literal-title");
  for (const [path, body] of Object.entries({ "node_modules/vitest/vitest.mjs": FAKE_VITEST, [FILE]: text })) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }
  return dir;
}

const deps = { preflightBrowsers: () => {} };

test("W1-T18772 criterion 1: a Vitest title proof finds its test when the title has brackets or other pattern characters", async (t) => {
  for (const title of ["a fight is decided inside the limit (seed 1)", "a price of $5 + tax is shown", "is the list [a, b] empty?", "a | b * c ^ d {2} \\\\ e"]) {
    const proof = proofFor(t, title);
    const dir = checkout(t, `test("${title}", () => {});\ntest("another behaviour", () => { BROKEN });\n`);
    assert.equal(execWhitelistedProof(proof, dir, 10_000, undefined, deps), "pass", title);
    assert.equal(await execWhitelistedProofAsync(proof, dir, 10_000, undefined, deps), "pass", title);
    const broken = checkout(t, `test("${title}", () => { BROKEN });\n`);
    assert.equal(execWhitelistedProof(proofFor(t, title), broken, 10_000, undefined, deps), "fail", `a failing test still fails: ${title}`);
    assert.equal(proof.label, title, "the proof is still named by its title");
  }
});

test("W1-T18772 criterion 2: invariant: a title that no test has is no match, also when it would match as a pattern", (t) => {
  const dir = checkout(t, 'test("a fight (seed 1) ends", () => {});\n');
  assert.equal(execWhitelistedProof(proofFor(t, "a fight (seed 2) ends"), dir, 10_000, undefined, deps), "no-match");
});
