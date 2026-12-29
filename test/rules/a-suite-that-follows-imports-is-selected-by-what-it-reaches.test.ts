/**
 * W1-T18572: a suite that follows a file's imports by reading them is selected when any file it reaches changes. #23595 gave
 * src/lib/spawn-helper.ts a new import and its short run left out three such suites, which would have turned main red.
 *
 * @source-text-subject: source text is the selector's input, and the last case reads every suite of this repository.
 * @census-reads: test/ src/ — the suites judged by whether they say where their import walk starts, and the import graph
 *  of the real case.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { followsImportsUndeclared, selectAffectedSuites } from "#src/lib/affected-suites.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CENSUS = "test/rules/a-suite-that-follows-imports-is-selected-by-what-it-reaches.test.ts";
/** In parts, so that the fixtures below do not read as declarations of this file. */
const CLOSURE = ["@census", "closure:"].join("-");
/** Kept out of the walkers below, so that this file does not read as one of them. */
const TO_SOURCE = [String.raw`/\.js$/`, '".ts"'].join(", ");
const JOINED = `const next = join(${"dirname(file)"}, spec).replace(${TO_SOURCE});\nreadFileSync(next, "utf8");\n`;
const ASKED = `for (const spec of ${"runtimeSpecifiers"}(readFileSync(file, "utf8"))) queue.push(spec);\n`;

/** The short selection of a change to `path`. No symbol is named, so a suite is in it only by what this rule sees. */
const narrow = (path: string, files: Record<string, string>) => {
  const { narrow, reasons } = selectAffectedSuites([path], { files: new Map(Object.entries(files)), pathReaders: [], symbolSuites: [], packageRoot: REPO_ROOT });
  return { narrow, reasons };
};

const SRC = {
  "src/lib/start.ts": `import { middle } from ${JSON.stringify("./middle.js")};\n`,
  "src/lib/middle.ts": `export * from ${JSON.stringify("./end.js")};\n`,
  "src/lib/end.ts": "export const end = 1;\n",
  "src/lib/outside.ts": "export const outside = 1;\n",
};

test("W1-T18572 criterion 1: a suite that declares where its import walk starts is selected for every file the walk reaches", () => {
  const files = {
    ...SRC,
    "test/walks.test.ts": `// ${CLOSURE} src/lib/outside.ts, src/lib/start.ts — why it walks them\n${JOINED}`,
    "test/stays.test.ts": `// ${CLOSURE} none — it copies what it finds, src/lib/start.ts included\n${JOINED}`,
    "test/quotes.test.ts": `const text = "// ${CLOSURE} src/lib/start.ts";\n`,
  };
  for (const path of Object.keys(SRC)) {
    const selected = narrow(path, files);
    assert.deepEqual(selected.narrow, ["test/walks.test.ts"], path);
    assert.deepEqual(selected.reasons, [`test/walks.test.ts: follows imports to ${path}`]);
  }
});

test("W1-T18572 criterion 2: the three suites the short run left out of #23595 are selected for the file it changed", () => {
  const left = [
    "test/a-busy-primary-reaches-its-image-recycle.test.ts",
    "test/baked-supervisor-inputs.test.ts",
    "test/github/the-mac-read-broker-says-when-its-installed-copy-is-old.test.ts",
  ];
  const paths = execFileSync("git", ["-C", REPO_ROOT, "ls-files", "src/"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter((path) => path.endsWith(".ts"));
  const files = Object.fromEntries([...paths, ...left].map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  assert.deepEqual(narrow("src/lib/spawn-helper.ts", files).narrow, left);
});

test("W1-T18572 criterion 3: a suite that follows imports without saying where it starts is refused, and changing it runs this check", () => {
  for (const text of [JOINED, ASKED]) {
    assert.equal(followsImportsUndeclared(text), true, text);
    assert.equal(followsImportsUndeclared(`// ${CLOSURE} src/lib/start.ts\n${text}`), false);
    const files = { "test/new.test.ts": text, [CENSUS]: "" };
    assert.deepEqual(narrow("test/new.test.ts", files).narrow, ["test/new.test.ts", CENSUS]);
  }
  assert.equal(followsImportsUndeclared(`readFileSync(join(${"dirname(file)"}, "x.ts"), "utf8");`), false, "a fixed path follows nothing");
  assert.deepEqual(narrow("test/plain.test.ts", { "test/plain.test.ts": "", [CENSUS]: "" }).narrow, ["test/plain.test.ts"]);

  const suites = execFileSync("git", ["-C", REPO_ROOT, "ls-files", "test/"], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").filter((path) => path.endsWith(".test.ts"));
  assert.ok(suites.length > 1000, "positive control: the listing saw this repository's suites");
  assert.deepEqual(suites.filter((path) => followsImportsUndeclared(readFileSync(join(REPO_ROOT, path), "utf8"))), [],
    `each of these follows imports by reading files: name its starting files in a "// ${CLOSURE} src/lib/x.ts" line, or "none — why"`);
});
