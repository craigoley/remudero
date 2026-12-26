import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { renderCommentCompressionShard } from "#src/lib/gate-gardener.js";
import { pinsThatFailOnceLanded } from "#test/helpers/compression-pin.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// #16082 (operator ruling 2026-11-01) moved the comment-compression pins to a base-relative shape, because a
// pin that froze its module's whole token stream failed every later feature edit to the module. Eleven pins
// merged while it was open and still froze a digest, and src/lib/risk-judge.ts's pin then failed the first
// feature edit to that module. 48 queued compression shards will mint more pins. Every pin must read its base through compressionPinBase (or the sweep pin's own merge-base read) and
// carry no frozen 64-hex digest, and the shard the gardener mints must say so.

const FROZEN_DIGEST = /["'`][0-9a-f]{64}["'`]/;
const BASE_RELATIVE = /compressionPinBase\(|"merge-base"/;

// W1-T11342: a failing assert.deepEqual over two whole-module token arrays builds a diff in roughly
// quadratic memory (10,000 tokens: 9.2 GiB), so the module comparison must use assertSameTokens. A
// small fixture's deepEqual (an argument bound to a literal) stays allowed.
const WHOLE_TOKEN_DEEP_EQUAL = /assert\.deepEqual\(\s*executableTokens\(\s*(\w+)\s*\)\s*,\s*executableTokens\(\s*(\w+)\s*\)/g;

function deepEqualsWholeTokenArrays(text: string): boolean {
  const modules = new Set([...text.matchAll(/\b(?:const|let)\s+(\w+)\s*=\s*(?:compressionPinBase|readFileSync)\(/g)].map((m) => m[1]));
  return [...text.matchAll(WHOLE_TOKEN_DEEP_EQUAL)].some((m) => modules.has(m[1]!) || modules.has(m[2]!));
}

function compressionPins(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) found.push(...compressionPins(path));
    else if (/^compress-src-.*\.test\.ts$/.test(entry.name)) found.push(relative(REPO_ROOT, path));
  }
  return found;
}

test("PR-pins: every comment-compression pin compares against its PR base and freezes no digest", () => {
  const pins = compressionPins(join(REPO_ROOT, "test"));
  // Positive control: the census sees the population it governs.
  assert.ok(pins.length >= 30, `expected the 30+ compression pins on main, found ${pins.length}`);
  assert.ok(pins.includes("test/review/compress-src-lib-risk-judge-ts.test.ts"));
  const frozen = pins.filter((pin) => {
    const text = readFileSync(join(REPO_ROOT, pin), "utf8");
    return FROZEN_DIGEST.test(text) || !BASE_RELATIVE.test(text);
  });
  assert.deepEqual(frozen, [], "a compression pin froze its module; use compressionPinBase from #test/helpers/compression-pin.js");

  // The detector's own controls: a frozen pin is caught, a base-relative one passes.
  assert.ok(FROZEN_DIGEST.test('assert.equal(actual.tokenDigest, "d38b7cb74e533ff3b75bf855332b77871ba243b7f5b73d1becb9a490aac2defb");'));
  assert.ok(!FROZEN_DIGEST.test('const before = compressionPinBase("src/lib/x.ts", import.meta.url);'));
  assert.ok(BASE_RELATIVE.test('const before = compressionPinBase("src/lib/x.ts", import.meta.url);'));
});

test("PR-pins: no compression pin deepEquals two whole executableTokens( arrays; it uses assertSameTokens", () => {
  const pins = compressionPins(join(REPO_ROOT, "test"));
  // Positive control: the census reads the five pins that compare whole token streams (W1-T11342).
  assert.ok(pins.includes("test/worker/spawn/compress-src-lib-worker-ts.test.ts"));
  const texts = pins.map((pin) => readFileSync(join(REPO_ROOT, pin), "utf8"));
  assert.ok(texts.filter((text) => text.includes("assertSameTokens(executableTokens(source), executableTokens(before),")).length >= 5);
  const unbounded = pins.filter((pin) => deepEqualsWholeTokenArrays(readFileSync(join(REPO_ROOT, pin), "utf8")));
  assert.deepEqual(unbounded, [],
    "compare a pin's module token streams with assertSameTokens from #test/helpers/compression-pin.js, never assert.deepEqual");

  // The detector's own controls: the whole-module deepEqual is caught; assertSameTokens and a fixture's deepEqual pass.
  const pin = (compare: string) => [
    'const source = readFileSync(modulePath, "utf8");',
    'const before = compressionPinBase("src/lib/x.ts", import.meta.url);',
    'const control = "return value;";',
    compare,
  ].join("\n");
  assert.ok(deepEqualsWholeTokenArrays(pin("assert.deepEqual(executableTokens(source), executableTokens(before),\n  \"unchanged\");")));
  assert.ok(!deepEqualsWholeTokenArrays(pin("assertSameTokens(executableTokens(source), executableTokens(before),\n  \"unchanged\");")));
  assert.ok(!deepEqualsWholeTokenArrays(pin("assert.deepEqual(executableTokens(control), executableTokens(`/* explanation */ ${control}`));")));
});

// Operator policy 2026-10-24 (docs/comment-standard.md): comment volume never blocks a pull request. A pin proves that ONE
// edit removed comments. A fixed limit from before that edit, asserted on every later pull request, is a standing ceiling:
// src/lib/worker-provider.ts was 179 bytes under its own on 2026-12-22, after 10 pull requests had failed on it.
const FIXED_COMMENT_LIMIT = /(?:\bcomments|[cC]omment(?:Lines|Bytes)|\bcommentLines\([^()]*\))\s*<=?\s*(?:\d|BEFORE)/g;

/** The fixed comment limits a pin asserts outside the branch only the pull request adding the pin takes. */
function standingCommentLimits(text: string): string[] {
  return [...text.matchAll(FIXED_COMMENT_LIMIT)].filter(({ index }) => {
    const sinceFunctionStart = text.slice(text.lastIndexOf("\n}", index) + 1, index);
    return !/if \(before === undefined\) return;/.test(sinceFunctionStart);
  }).map(([limit]) => limit);
}

test("W1-T11436: every compression pin compares comment volume only on the pull request that adds it", () => {
  const pins = compressionPins(join(REPO_ROOT, "test"));
  assert.ok(pins.includes("test/worker/spawn/compress-src-lib-worker-provider-ts.test.ts"), "positive control: the pin that paged is read");
  const standing = pins.flatMap((pin) => standingCommentLimits(readFileSync(join(REPO_ROOT, pin), "utf8")).map((limit) => `${pin}: ${limit}`));
  assert.deepEqual(standing, [], "comment volume never blocks a later pull request; compare with the PR base inside the compressionPinBase branch");

  // The detector's own controls: each form a pin used is caught, and a base-relative or guarded comparison passes.
  for (const limit of ["actual.commentBytes < 104858", "actual.commentLines > 0 && actual.commentLines < 385", "comments < BEFORE_COMMENT_LINES",
    "comments < BEFORE.comments", "commentLines(source) < 645"]) {
    assert.equal(standingCommentLimits(`test("pin", () => {\n  assert.ok(${limit});\n});\n`).length, 1, limit);
  }
  assert.deepEqual(standingCommentLimits("  assert.ok(actual.commentLines < base.commentLines);\n  assert.ok(comments < commentLines(before));"), []);
  const guarded = "  if (before === undefined) return;\n  assert.ok(comments < BEFORE_COMMENTS);";
  assert.deepEqual(standingCommentLimits(guarded), []);
  assert.equal(standingCommentLimits(`function a() {\n${guarded}\n}\nfunction b() {\n  assert.ok(comments < BEFORE_COMMENTS);\n}`).length, 1,
    "a guard in one function does not cover the next");
});

test("PR-pins: the compression shard the gardener mints names compressionPinBase", () => {
  const rendered = renderCommentCompressionShard({ file: "src/subject.ts", comments: 900 }, "W1-T999903");
  assert.equal(rendered.refused, undefined);
  assert.match(rendered.text, /compressionPinBase from #test\/helpers\/compression-pin\.js, never a frozen digest/);
  assert.match(rendered.text, /assertSameTokens from #test\/helpers\/compression-pin\.js, never assert\.deepEqual/);
});

test("PR-pins: historical compression evidence stays separate from live serve and worker pins", () => {
  for (const [pin, historicalPath] of [
    ["test/console-api/serve/compress-src-lib-serve-ts.test.ts", "test/console-api/historical-src-lib-serve-ts.test.ts"],
    ["test/worker/spawn/compress-src-lib-worker-provider-ts.test.ts", "test/infra/historical-src-lib-worker-provider-ts.test.ts"],
    ["test/worker/spawn/compress-src-lib-worker-ts.test.ts", "test/worker/spawn/historical-src-lib-worker-ts.test.ts"],
  ]) {
    const live = readFileSync(join(REPO_ROOT, pin), "utf8");
    assert.ok(BASE_RELATIVE.test(live), `${pin} must compare current code against its PR base`);
    assert.ok(!FROZEN_DIGEST.test(live), `${pin} must not freeze the live module`);
    const historical = readFileSync(join(REPO_ROOT, historicalPath), "utf8");
    assert.ok(FROZEN_DIGEST.test(historical), `${historicalPath} must retain the reviewed fingerprints`);
    assert.ok(historical.includes("gunzipSync(Buffer.from("), "historical proofs must read embedded fixtures");
    assert.ok(!historical.includes("readFileSync("), "historical fingerprints must not pin current source");
  }
});

test("W1-T19119 criterion 1: every compression pin this branch adds or changes still passes once main holds it", () => {
  const failing = pinsThatFailOnceLanded();
  assert.deepEqual(failing.map(({ pin }) => pin), [],
    `these pins would turn main red after the merge; return when compressionPinBase answers undefined\n${failing.map(({ said }) => said.slice(0, 2_000)).join("\n")}`);
});

test("W1-T19119 criterion 2: a pin that demands its base is named, one that rests is not, and an unchanged pin is not run", (t) => {
  const pin = (body: string) => `import assert from "node:assert/strict";\nimport { test } from "node:test";\n` +
    `import { compressionPinBase } from "#test/helpers/compression-pin.js";\ntest("pin", () => {\n  const before = compressionPinBase("src/lib/x.ts", import.meta.url);\n  ${body}\n});\n`;
  const demands = pin('assert.ok(before, "the pin must compare");'), rests = pin("if (before === undefined) return;\n  assert.ok(before.length > 0);");
  const repo = gitRepo({ kind: "landed-pin", scope: t });
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(repo.dir, path, ".."), { recursive: true });
      writeFileSync(join(repo.dir, path), text);
      repo.git("add", "--", path);
    }
    repo.git("commit", "-q", "-m", message);
    return repo.git("rev-parse", "HEAD").trim();
  };
  const helpers = Object.fromEntries(["test/helpers/compression-pin.ts", "test/helpers/repo-root.ts"].map((path) => [path, readFileSync(join(REPO_ROOT, path), "utf8")]));
  const base = commit({ ...helpers, ".gitignore": "node_modules\n", "package.json": `${JSON.stringify({ name: "remudero", type: "module", imports: { "#test/*.js": "./test/*.ts" } })}\n`,
    "src/lib/x.ts": "// One long comment.\n// Another one.\nexport {};\n", "test/lib/compress-src-lib-old-ts.test.ts": demands }, "base");
  repo.git("update-ref", "refs/remotes/origin/main", base);
  symlinkSync(realpathSync(join(REPO_ROOT, "node_modules")), join(repo.dir, "node_modules"), "dir");
  assert.deepEqual(pinsThatFailOnceLanded(repo.dir), [], "nothing changed, nothing run");
  commit({ "src/lib/x.ts": "// One comment.\nexport {};\n", "test/lib/compress-src-lib-x-ts.test.ts": demands, "test/lib/compress-src-lib-y-ts.test.ts": rests }, "compress");
  const failing = pinsThatFailOnceLanded(repo.dir);
  assert.deepEqual(failing.map(({ pin }) => pin), ["test/lib/compress-src-lib-x-ts.test.ts"], failing.map(({ said }) => said).join("\n"));
  assert.match(failing[0]!.said, /the pin must compare/);
  assert.equal(repo.git("rev-parse", "refs/remotes/origin/main").trim(), base, "the checkout's own origin/main is untouched");
});

test("W1-T19119 criterion 3: the compression shard the gardener mints says what a pin does once main holds it", () => {
  const rendered = renderCommentCompressionShard({ file: "src/subject.ts", comments: 900 }, "W1-T999903");
  assert.match(rendered.text, /Return from the test when compressionPinBase answers undefined/);
});

test("W1-T19119 criterion 4: invariant:the-checkout-is-untouched — running the pins as main will hold them changes no ref and no file of the checkout", (t) => {
  const repo = gitRepo({ kind: "landed-pin-refs", scope: t });
  const base = repo.git("commit", "-q", "--allow-empty", "-m", "base") + repo.git("rev-parse", "HEAD").trim();
  repo.git("update-ref", "refs/remotes/origin/main", base);
  mkdirSync(join(repo.dir, "test"));
  writeFileSync(join(repo.dir, "test/compress-x.test.ts"), "throw new Error(\"this pin always fails\");\n");
  repo.git("add", "--", "test/compress-x.test.ts");
  repo.git("commit", "-q", "-m", "a pin");
  const state = (): string[] => [repo.git("show-ref"), repo.git("rev-parse", "HEAD"), repo.git("status", "--porcelain"), repo.git("worktree", "list")];
  const before = state();
  assert.deepEqual(pinsThatFailOnceLanded(repo.dir).map(({ pin }) => pin), ["test/compress-x.test.ts"], "the pin was run");
  assert.deepEqual(state(), before);
});
