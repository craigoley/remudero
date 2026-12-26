/** W1-T18679 — a product's title proof hands Vitest the title as plain text, and still looks for that text in its files. */
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { execWhitelistedProof, parseWhitelistedProof, type WhitelistedProof } from "#src/lib/review.js";
import { targetProfiles, type TargetProfile } from "#src/lib/target-profiles.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** Stands in for the pinned Vitest: records its argv and passes the one test if `new RegExp(<-t value>)` matches it. */
const RECORDING_VITEST = [
  'import { readFileSync, writeFileSync } from "node:fs";',
  "const args = process.argv.slice(2);",
  'writeFileSync("argv.json", JSON.stringify(args));',
  'const file = args.at(-1), name = /test\\("(.*)",/.exec(readFileSync(file, "utf8"))[1];',
  'const runs = new RegExp(args[args.indexOf("-t") + 1]).test(name);',
  'console.log(`TAP version 13\\n1..1\\nok 1 - ${file} # time=1ms {\\n    1..1\\n    ok 1 - ${name}${runs ? " # time=1ms" : " # SKIP"}\\n}`);',
].join("\n");

function productProof(t: TestContext, title: string): WhitelistedProof {
  const rows = targetProfiles() as TargetProfile[];
  const row: TargetProfile = { owner: "craigoley", repo: "plain-text-titles", suiteRoots: [{ root: "tests/", runner: "vitest" }] };
  rows.push(row);
  t.after(() => { rows.splice(rows.indexOf(row), 1); });
  const proof = parseWhitelistedProof(`unit test: ${title}`, { owner: row.owner, repo: row.repo });
  assert.ok(proof, `a title proof must resolve: ${title}`);
  return proof;
}

test("W1-T18679: a title with parentheses is escaped for Vitest and still finds its file", (t) => {
  const title = "a fight is decided (seed 1)";
  const proof = productProof(t, title);
  assert.equal(proof.args[proof.args.indexOf("-t") + 1], "a fight is decided \\(seed 1\\)");
  assert.equal(proof.label, title);

  const { dir } = ownedFixtureDir(t, "plain-text-title");
  const files = {
    "node_modules/vitest/vitest.mjs": RECORDING_VITEST,
    "tests/fight.test.ts": `test("${title}", () => {});\n`,
    "tests/other.test.ts": 'test("a fight is decided seed 1", () => {});\n',
  };
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), body);
  }

  assert.equal(execWhitelistedProof(proof, dir, 10_000, undefined, { preflightBrowsers: () => {} }), "pass");
  const ran = JSON.parse(readFileSync(join(dir, "argv.json"), "utf8")) as string[];
  assert.deepEqual(ran.filter((arg) => arg.startsWith("tests/")), ["tests/fight.test.ts"]);
});

test("W1-T18679: a title with no special character keeps its argv", (t) => {
  const title = "a fight is decided inside the limit";
  const proof = productProof(t, title);
  assert.deepEqual(proof.args.slice(1), ["run", "--reporter=tap", "-t", title, "tests/"]);
  assert.equal(proof.label, title);
});
