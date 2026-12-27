/**
 * W1-T19193: `rmd census-membership` PRINTED MORE THAN A WORKER CAN READ.
 *
 * It repeated the same suites under every changed path and listed every reader and candidate, thirty kilobytes for a
 * thirty-file change and as much again on stderr under `--files`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { censusMembershipCommand } from "#test/helpers/run-task-test.js";

const numbered = (stem: string, count: number) => Array.from({ length: count }, (_, i) => `${stem}-${100 + i}`);

const changedPaths = numbered("src/lib/changed", 30).map((p) => `${p}.ts`);
const censusShaped = numbered("test/census-reader", 60).map((f) => `${f}.test.ts`);
const textOnly = numbered("test/text-reader", 60).map((f) => `${f}.test.ts`);
const candidates = numbered("test/walking", 60).map((f) => `${f}.test.ts`);

function ask(...flags: string[]): { code: number; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  const { log, error } = console;
  console.log = (...parts: unknown[]) => void out.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) => void err.push(parts.map(String).join(" "));
  try {
    const code = censusMembershipCommand(flags, {
      changedPaths,
      spawn: () => ({ status: 0, stdout: candidates.join("\n"), stderr: "" }),
      readFile: () => 'const files = globSync("src/**/*.ts");',
      readers: () => [...censusShaped, ...textOnly].map((testFile) => ({
        testFile, walks: ["src/"], censusShaped: censusShaped.includes(testFile), declaresSourceSubject: true, readsNothingTracked: false,
      })),
    });
    return { code, out, err };
  } finally {
    Object.assign(console, { log, error });
  }
}

const count = (lines: string[], pattern: RegExp) => lines.filter((line) => pattern.test(line)).length;

test("W1-T19193: reproduces and resolves the recurring rmd census-membership problem (too-much-output)", () => {
  const report = ask();
  assert.equal(report.code, 0);
  assert.ok(report.out.join("\n").length < 6_000, `${report.out.join("\n").length} characters`);
  assert.equal(count(report.out, /census-reader-/), 10);
  assert.equal(count(report.out, /text-reader-/), 10);
  assert.equal(count(report.out, /\? test\/walking-/), 10);
  // Nothing is dropped silently: each cut list says how much it left out and where to read it.
  assert.equal(count(report.out, /… and 50 more \(`--full` names them\)/), 3);
  assert.ok(report.out.includes("  `--files` prints every suite to run, one path per line"));
  // The thirty paths join the same suites, so those suites are printed once.
  const suiteLines = report.out.filter((line) => /^ {4}-> [a-z-]+$/.test(line));
  assert.ok(suiteLines.length > 0);
  assert.equal(new Set(suiteLines).size, suiteLines.length);

  const files = ask("--files");
  assert.ok(files.err.join("\n").length < 4_000, `${files.err.join("\n").length} characters on stderr`);
  assert.equal(count(files.err, /^unmodelled: test\/walking-/), 10);
  assert.equal(count(files.err, /^reads-as-text: /), 10);
});

test("W1-T19193: existing successful use of rmd census-membership is preserved", () => {
  // The list a caller runs is never cut.
  const files = ask("--files");
  assert.equal(files.code, 0);
  assert.equal(count(files.out, /census-reader-/), censusShaped.length);
  for (const line of files.out) assert.match(line, /^test\/.+\.test\.ts$/);

  // Every name the report counted is still there to be asked for.
  const full = ask("--full");
  assert.equal(full.code, 0);
  const said = full.out.join("\n");
  for (const name of [...changedPaths, ...censusShaped, ...textOnly, ...candidates]) assert.ok(said.includes(name), name);
  assert.doesNotMatch(said, /… and \d+ more/);
  const wholeStderr = ask("--files", "--full").err;
  assert.equal(count(wholeStderr, /^unmodelled: test\/walking-/), candidates.length);
  assert.equal(count(wholeStderr, /^reads-as-text: /), textOnly.length);
});
