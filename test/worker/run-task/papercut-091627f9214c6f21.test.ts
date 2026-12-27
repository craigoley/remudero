/** W1-T19194: the human report listed repository-wide census candidates without explaining their relationship to the diff. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { censusMembershipCommand } from "#test/helpers/run-task-test.js";

function ask(changedPaths: readonly string[], files: readonly string[]): { code: number; said: string } {
  const lines: string[] = [];
  const { log, error } = console;
  console.log = console.error = (...parts: unknown[]) => void lines.push(parts.map(String).join(" "));
  try {
    const code = censusMembershipCommand([], {
      changedPaths,
      repoRoot: "/repo",
      spawn: () => ({ status: files.length ? 0 : 1, stdout: files.join("\n"), stderr: "" }),
      readFile: () => 'const files = globSync("src/**/*.ts");',
      readers: () => [],
    });
    return { code, said: lines.join("\n") };
  } finally {
    Object.assign(console, { log, error });
  }
}

test("W1-T19194: reproduces and resolves the recurring rmd census-membership problem (unclear-message)", () => {
  const result = ask(["README.md"], ["test/future-census.test.ts"]);
  assert.equal(result.code, 0);
  assert.match(result.said, /joins no known census/);
  assert.match(result.said, /CANDIDATE census suite\(s\)/);
  assert.match(result.said, /repository-wide discoveries, not suites this diff was matched to/);
  assert.match(result.said, /test\/future-census\.test\.ts walks src\/\*\*\/\*\.ts/);
});

test("W1-T19194: existing successful use of rmd census-membership is preserved", () => {
  const result = ask(["src/lib/changed.ts"], []);
  assert.equal(result.code, 0);
  assert.match(result.said, /src\/lib\/changed\.ts\n +-> /);
  assert.doesNotMatch(result.said, /repository-wide discoveries/);
});
