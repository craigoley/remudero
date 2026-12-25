/**
 * W1-T18969: a saved board is resumed after a deploy that did not change the board. esbuild numbers the names that
 * collide across a bundle's modules, so another module's new name changed this file's bundled text and nothing else.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { withoutBundleNumbers } from "#src/lib/board-projection.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T18969 criterion 1: a saved board's code is the same in two bundles that differ in another module's names", async () => {
  const fromHere = createRequire(join(REPO_ROOT, "package.json"));
  const { build } = createRequire(fromHere.resolve("tsx"))("esbuild") as { build: (options: object) => Promise<{ outputFiles: Array<{ text: string }> }> };
  // Each module keeps its own address, as the real build's plugin gives it.
  const ownUrls = { name: "own-urls", setup: (b: { onLoad(on: { filter: RegExp }, load: (file: { path: string }) => object): void }) => b.onLoad({ filter: /\/(src|scripts)\/.*\.(ts|mjs)$/ }, ({ path }) =>
    ({ loader: "ts", contents: `const ownUrl = ${JSON.stringify(pathToFileURL(path).href)}; ${readFileSync(path, "utf8").replace(/^#!.*/, "").replaceAll("import.meta.url", "ownUrl")}` })) };
  const codeIn = async (others: string): Promise<{ code: string; text: string }> => {
    const contents = `import { boardFoldCode, createBoardProjection } from ${JSON.stringify(join(REPO_ROOT, "src", "lib", "board-projection.ts"))};\n${others}
      console.log(JSON.stringify({ code: boardFoldCode(), text: String(createBoardProjection) }));`;
    const { outputFiles } = await build({ stdin: { contents, resolveDir: REPO_ROOT, loader: "ts" }, bundle: true, write: false, platform: "node", format: "esm", packages: "external", keepNames: true, logLevel: "silent",
      plugins: [ownUrls] });
    // Read from standard input, so the bundle's own packages are found from the repository's folder.
    return JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-"], { cwd: REPO_ROOT, input: outputFiles[0]!.text, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })) as { code: string; text: string };
  };
  const before = await codeIn("");
  const after = await codeIn("function digest() { return 1; }\nfunction bucket() { return 2; }\nglobalThis.other = [digest, bucket];");
  assert.notEqual(after.text, before.text, "control: the other names changed the board's bundled text");
  assert.equal(after.code, before.code);
});

test("W1-T18969 criterion 2: a real change of the board's code still changes it", () => {
  const same = (a: string, b: string): boolean => withoutBundleNumbers(a) === withoutBundleNumbers(b);
  assert.equal(same("const digest6 = taskDigest2(id2);", "const digest7 = taskDigest(id2);"), true, "control: only numbers of names differ");
  assert.equal(same("return n > 6;", "return n > 7;"), false, "a number");
  assert.equal(same("return row.part1;", "return row.part2;"), false, "a property that ends in a number");
  assert.equal(same("return 0x1f2 + a;", "return 0x1f3 + a;"), false, "a number with letters");
  assert.equal(same("const digest6 = 1;", "const digests6 = 1;"), false, "another name");
  assert.equal(same("const keep = /^[a-f0-9]{40}$/;", "const keep = /^[a-f1-9]{40}$/;"), false, "a pattern");
  assert.equal(same("take(sha1(id));", "take(sha2(id));"), false, "a name whose number is the source's own");
  assert.equal(same("take(sha13(id));", "take(sha14(id));"), true, "control: such a name with a bundle's number after it");
  assert.equal(same("return `${text}\\u2026`;", "return `${text}\\u2013`;"), false, "an escaped character");
});
