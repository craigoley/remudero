import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { checkProofCommand, CHECK_PROOF_EXIT } from "#src/lib/check-proof.js";
import type { GitRepo } from "#test/helpers/git-repo.js";
import { makeRuntimeFixture } from "#test/helpers/native-runtime-fixture.js";

/**
 * W1-T9276: the last line of `check-proof --base` is the one an author reads. Every case here is a real run over two
 * real commits, and pins that line together with the exit code.
 * The task record declares this file as test/check-proof-says-discriminates-only-when-head-passes.test.ts.
 */
type Files = Record<string, string>;

const PACKAGE = JSON.stringify({ private: true, type: "module", imports: { "#src/*.js": "./src/*.ts" } });

function commit(fixture: GitRepo, files: Files, message: string): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(fixture.dir, path)), { recursive: true });
    writeFileSync(join(fixture.dir, path), text);
  }
  fixture.git("add", "-f", ".");
  fixture.git("commit", "-qm", message);
}

/** Commit `base`, then `head`, and run the proof at head against the commit before it. */
function compare(t: TestContext, base: Files, head: Files, proof: string): { code: number; out: string; last: string } {
  const fixture = makeRuntimeFixture();
  t.after(() => fixture.cleanup());
  commit(fixture, { "package.json": PACKAGE, ...base }, "test: base");
  commit(fixture, head, "test: head");
  const lines: string[] = [];
  const log = t.mock.method(console, "log", (...args: unknown[]) => void lines.push(args.join(" ")));
  const cwd = t.mock.method(process, "cwd", () => fixture.dir);
  try {
    const code = checkProofCommand([proof, "--base", "HEAD~1"]);
    const out = lines.join("\n");
    return { code, out, last: out.split("\n").at(-1) ?? "" };
  } finally {
    log.mock.restore();
    cwd.mock.restore();
  }
}

const MARKER = "grep: needle in src/marker.txt";
const TITLE = "unit test: the wanted title";
const suite = (title: string, body = "") => `import { test } from "node:test";\n// the wanted title\ntest("${title}", () => {${body}});\n`;

test("check-proof: a proof failing at head and base is never called discriminating", (t) => {
  const grep = compare(t, { "src/marker.txt": "one\n" }, { "src/marker.txt": "two\n" }, MARKER);
  assert.equal(grep.code, CHECK_PROOF_EXIT.fail, grep.out);
  assert.match(grep.out, /^verdict:\s+fail$/m);
  assert.match(grep.out, /^base:\s+fail$/m);
  assert.match(grep.last, /^discrimination: none — .*FAILS at head \(verdict fail\).*at the base \(fail\)/);
  assert.doesNotMatch(grep.out, /discrimination: discriminates/);

  // A title that no test declares at either commit keeps the no-match exit.
  const unmatched = compare(t, { "test/a.test.ts": suite("another") }, { "test/a.test.ts": suite("a third") }, TITLE);
  assert.equal(unmatched.code, CHECK_PROOF_EXIT.noMatch, unmatched.out);
  assert.match(unmatched.last, /^discrimination: none — .*FAILS at head \(verdict no-match\).*at the base \(no-match\)/);
});

test("check-proof: a proof passing at base and failing at head is named as broken by this head", (t) => {
  const grep = compare(t, { "src/marker.txt": "needle\n" }, { "src/marker.txt": "gone\n" }, MARKER);
  assert.equal(grep.code, CHECK_PROOF_EXIT.fail, grep.out);
  assert.match(grep.out, /^base:\s+pass$/m);
  assert.match(grep.last, /^discrimination: none — .*passes at the base and FAILS at head \(verdict fail\).*this head breaks/);

  const renamed = compare(t, { "test/a.test.ts": suite("the wanted title") }, { "test/a.test.ts": suite("another") }, TITLE);
  assert.equal(renamed.code, CHECK_PROOF_EXIT.noMatch, renamed.out);
  assert.match(renamed.last, /^discrimination: none — .*FAILS at head \(verdict no-match\).*this head breaks/);
});

test("check-proof: pass at head with fail at base still discriminates", (t) => {
  const gained = compare(t, { "src/marker.txt": "one\n" }, { "src/marker.txt": "needle\n" }, MARKER);
  assert.equal(gained.code, CHECK_PROOF_EXIT.pass, gained.out);
  assert.equal(gained.last, "discrimination: discriminates — head and base disagree; this proof tells done from not-done.");

  const stale = compare(t, { "src/marker.txt": "needle\n" }, { "src/marker.txt": "needle\nmore\n" }, MARKER);
  assert.equal(stale.code, CHECK_PROOF_EXIT.executedStale, stale.out);
  assert.match(stale.out, /^discrimination: executed_stale — this proof matches BOTH head and base/m);
});

for (const [what, path, closing] of [
  ["a source file", "src/added.txt", "discrimination: discriminates — this proof's target did not exist at the verified base tree."],
  ["a test file", "test/added.test.ts", "discrimination: discriminates — this proof's target did not exist at the merge base."],
] as const) {
  test(`check-proof: a grep whose target is ${what} this head adds discriminates only when it matches there`, (t) => {
    const proof = `grep: needle in ${path}`;
    const hit = compare(t, {}, { [path]: "needle\n" }, proof);
    assert.equal(hit.code, CHECK_PROOF_EXIT.pass, hit.out);
    assert.equal(hit.last, closing);

    const miss = compare(t, {}, { [path]: "nothing\n" }, proof);
    assert.equal(miss.code, CHECK_PROOF_EXIT.fail, miss.out);
    assert.match(miss.out, /^base:\s+ABSENT at HEAD~1/m);
    assert.match(miss.last, /^discrimination: none — .*FAILS at head \(verdict fail\).*at the base \(target absent\)/);
  });
}

test("check-proof: a base that cannot link discriminates only when the head passes", (t) => {
  const importing = (expected: number) => ({
    "src/a.ts": "export const added = 3;\n",
    "test/link.test.ts": `import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { added } from "#src/a.js";\n` +
      `test("links", () => assert.equal(added, ${expected}));\n`,
  });
  const base = { "src/a.ts": "export const kept = 1;\n" };
  const linked = compare(t, base, importing(3), "unit test: test/link.test.ts");
  assert.equal(linked.code, CHECK_PROOF_EXIT.pass, linked.out);
  assert.match(linked.out, /^base:\s+COULD NOT LINK/m);
  assert.equal(linked.last, "discrimination: discriminates — head and base disagree; this proof tells done from not-done.");

  const failing = compare(t, base, importing(4), "unit test: test/link.test.ts");
  assert.equal(failing.code, CHECK_PROOF_EXIT.fail, failing.out);
  assert.match(failing.out, /^base:\s+COULD NOT LINK/m);
  assert.match(failing.last, /^discrimination: none — .*FAILS at head \(verdict fail\).*at the base \(could not link\)/);
});
