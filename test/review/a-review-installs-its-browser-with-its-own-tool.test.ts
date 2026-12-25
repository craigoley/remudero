import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  execWhitelistedProof, execWhitelistedProofAsync, judgeReviewAsync, ownBrowserInstall, parseWhitelistedProof, resetBrowserPreflightForTests,
} from "#src/lib/review.js";
import { inlineJudgedTally } from "#test/helpers/judged-pool-run.js";

const TAP = "TAP version 13\n1..1\nok 1 - browser proof\n# tests 1\n# pass 1\n# fail 0\n# duration_ms 1\n";
const PROOF = "unit test: test/browser.test.ts";

/** A folder with its own Playwright at `revision`, whose installer notes each run and the environment it had. */
function playwrightAt(root: string, revision: string): string {
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}\n');
  writeFileSync(join(root, "test", "browser.test.ts"), 'import { chromium } from "playwright"; test("browser proof", () => { void chromium; });\n');
  for (const name of ["playwright", "playwright-core"]) {
    mkdirSync(join(root, "node_modules", name), { recursive: true });
    writeFileSync(join(root, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  }
  writeFileSync(join(root, "node_modules", "playwright-core", "browsers.json"),
    JSON.stringify({ browsers: [{ name: "chromium", revision, installByDefault: true }] }));
  writeFileSync(join(root, "node_modules", "playwright", "cli.js"),
    'require("node:fs").appendFileSync(__dirname + "/runs", JSON.stringify({ args: process.argv.slice(2), env: process.env }) + "\\n");\n');
  return root;
}

const runs = (root: string): Array<{ args: string[]; env: Record<string, string> }> => {
  const file = join(root, "node_modules", "playwright", "runs");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
};

/** A review's own installation at 1234, and a checkout whose Playwright wants `wanted`. The browser cache is empty. */
function fixture(t: TestContext, wanted: string) {
  const root = mkdtempSync(join(tmpdir(), "rmd-browser-tool-"));
  const own = playwrightAt(join(root, "own"), "1234");
  const checkout = playwrightAt(join(root, "checkout"), wanted);
  const cache = join(root, "cache");
  const before = { cache: process.env.PLAYWRIGHT_BROWSERS_PATH, extra: process.env.RMD_FIXTURE_EXTRA };
  process.env.PLAYWRIGHT_BROWSERS_PATH = cache;
  process.env.RMD_FIXTURE_EXTRA = "made-up";
  t.after(() => {
    resetBrowserPreflightForTests();
    for (const [key, value] of [["PLAYWRIGHT_BROWSERS_PATH", before.cache], ["RMD_FIXTURE_EXTRA", before.extra]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  resetBrowserPreflightForTests(join(own, "package.json"));
  return { own, checkout, cache };
}

const proof = () => { const parsed = parseWhitelistedProof(PROOF); assert.ok(parsed); return parsed; };
const runSync = (cwd: string) => execWhitelistedProof(proof(), cwd, 2_000, (_command, args, at) => TAP + inlineJudgedTally(args, at));
const runAsync = (cwd: string) => execWhitelistedProofAsync(proof(), cwd, 2_000, async (_command, args, at) => TAP + inlineJudgedTally(args, at));

/** A test in a product that runs Vitest, named by its title alone, in a file that does or doesn't start a browser. */
function vitestProof(checkout: string, startsBrowser: boolean) {
  mkdirSync(join(checkout, "tests"), { recursive: true });
  mkdirSync(join(checkout, "node_modules", "vitest"), { recursive: true });
  writeFileSync(join(checkout, "node_modules", "vitest", "vitest.mjs"), "");
  writeFileSync(join(checkout, "tests", "page.test.ts"), `${startsBrowser ? 'import { chromium } from "playwright";\n' : ""}test("the page opens", () => {});\n`);
  const parsed = parseWhitelistedProof("unit test: the page opens", { owner: "craigoley", repo: "remudero-site" });
  assert.equal(parsed?.runner, "vitest");
  assert.equal(parsed?.nameFiltered, true);
  return parsed!;
}
const VITEST_TAP = "TAP version 13\n1..1\nok 1 - tests/page.test.ts # time=1ms {\n    1..1\n    ok 1 - the page opens # time=1ms\n}\n";

test("a missing browser is installed by the review's own tool with the first install's settings", async (t) => {
  for (const run of [runSync, runAsync]) {
    const { own, checkout, cache } = fixture(t, "1234");
    assert.equal(await run(checkout), "pass");
    assert.deepEqual(runs(checkout), [], "the checkout's own tool does not run");
    const [install, ...more] = runs(own);
    assert.deepEqual(more, []);
    assert.deepEqual(install!.args, ["install", "chromium"]);
    assert.equal(install!.env.PLAYWRIGHT_BROWSERS_PATH, cache);
    assert.equal(install!.env.RMD_FIXTURE_EXTRA, undefined);
  }
});

test("a browser the review's own tool does not provide is reported as not looked at", async (t) => {
  const { own, checkout } = fixture(t, "9999");
  assert.throws(() => runSync(checkout), /could not look: chromium-9999 is not installed/);
  await assert.rejects(runAsync(checkout), /could not look: chromium-9999 is not installed/);
  const titled = vitestProof(checkout, true);
  assert.throws(() => execWhitelistedProof(titled, checkout, 2_000, () => VITEST_TAP), /could not look: chromium-9999 is not installed/);
  await assert.rejects(execWhitelistedProofAsync(titled, checkout, 2_000, async () => VITEST_TAP), /could not look: chromium-9999 is not installed/);
  const verdict = await judgeReviewAsync([{ claim: "browser proof", proof: PROOF }], { diff: "", report: "browser proof", headCheckoutDir: checkout });
  assert.equal(verdict.criteria[0]?.proof_exec, "not_executable");
  assert.match(String(verdict.criteria[0]?.reason), /could not look: chromium-9999/);
  assert.deepEqual([runs(own), runs(checkout)], [[], []]);
});

test("a proof that starts no browser still runs when that browser is not available", async (t) => {
  const { own, checkout } = fixture(t, "9999");
  const unresolved = parseWhitelistedProof("unit test: a title that no file here holds");
  assert.ok(unresolved);
  rmSync(join(checkout, "test"), { recursive: true });
  for (const run of [
    () => execWhitelistedProof(unresolved, checkout, 2_000, (_command, args, at) => TAP + inlineJudgedTally(args, at)),
    () => execWhitelistedProofAsync(unresolved, checkout, 2_000, async (_command, args, at) => TAP + inlineJudgedTally(args, at)),
  ]) assert.notEqual(await run(), "fail");
  const titled = vitestProof(checkout, false);
  assert.equal(execWhitelistedProof(titled, checkout, 2_000, () => VITEST_TAP), "pass");
  assert.equal(await execWhitelistedProofAsync(titled, checkout, 2_000, async () => VITEST_TAP), "pass");
  assert.deepEqual([runs(own), runs(checkout)], [[], []]);
});

test("an installation whose own Playwright names no browser offers no install", (t) => {
  const { own } = fixture(t, "1234");
  assert.equal(ownBrowserInstall()?.cli.startsWith(join(own, "node_modules")), true, "control: a complete one offers its tool");
  rmSync(join(own, "node_modules", "playwright-core", "browsers.json"));
  assert.equal(ownBrowserInstall(), undefined);
});
