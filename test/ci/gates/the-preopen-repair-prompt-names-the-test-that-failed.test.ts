/**
 * The rule suites of the pre-open gate print TAP, which reports a failed test where it ran. The gate kept the last 2 KB of
 * that, so a failure with passing tests after it reached the build's worker as a list of tests that passed.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { shellOut } from "#src/lib/ci-parity.js";
import { GATE_DETAIL_MAX_BYTES, gateDetailTail, readGateSummary, renderPreopenGatePrompt, runPreopenGate } from "#src/lib/preopen-gate.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const STEP = "catch-erasure-census";
const passing = (count: number, name: string): string => Array.from({ length: count }, (_, i) => `test("${name} ${i} holds", () => {});`).join("\n");

/** What the fast gate records for a rule suite with this body: node's own TAP run, through the gate's own leaf. */
function recorded(t: TestContext, body: string): string {
  const file = join(ownedFixtureDir(t, "rmd-gate-tap-").dir, "suite.test.mjs");
  writeFileSync(file, `import assert from "node:assert/strict";\nimport { test } from "node:test";\n${body}\n`);
  const { NODE_TEST_CONTEXT: _context, ...env } = process.env;
  const run = (command: string, args: string[]) => {
    const { status, stdout, stderr } = spawnSync(command, args, { encoding: "utf8", env });
    return { status, stdout, stderr };
  };
  const leaf = shellOut(run, `npm run census:${STEP}`, process.execPath, ["--test", "--test-reporter=tap", file]);
  assert.equal(leaf.ok, false, "the fixture suite fails");
  assert.ok(Buffer.byteLength(leaf.detail) > GATE_DETAIL_MAX_BYTES, "control: the output is longer than the gate keeps");
  return leaf.detail;
}

/** What the worker is told about that step, read back through the gate's own summary reader. */
async function prompted(t: TestContext, detail: string): Promise<string> {
  const file = join(ownedFixtureDir(t, "rmd-gate-tap-summary-").dir, "preflight-summary.json");
  writeFileSync(file, JSON.stringify({ finishedAt: new Date(Date.now() + 1000).toISOString(), steps: [{ name: STEP, ok: false, detail }] }));
  const gate = await runPreopenGate("/nowhere", {
    runGate: async () => ({ exitCode: 1, containment: "sandboxed", summary: readGateSummary(file, 0) }),
    runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    scanProcfsWrites: () => [],
  });
  assert.ok(gate.kind === "fail", `the gate fails: ${JSON.stringify(gate)}`);
  assert.ok(Buffer.byteLength(gate.failedDetail![STEP]!) <= GATE_DETAIL_MAX_BYTES, "the kept detail stays within its bound");
  return renderPreopenGatePrompt(gate.failedSteps, true, gate.failedDetail);
}

test("the repair prompt names the test that failed when passing tests follow it", async (t) => {
  const prompt = await prompted(t, recorded(t, [
    passing(30, "before"),
    'test("no file exceeds its baseline", () => assert.deepEqual([{ file: "src/a.ts", actual: 5 }], [], "src/a.ts: 5 bare catches > baseline 4"));',
    passing(30, "after"),
  ].join("\n")));
  assert.match(prompt, /^not ok 31 - no file exceeds its baseline$/m);
  assert.match(prompt, /src\/a\.ts: 5 bare catches > baseline 4/);
  assert.match(prompt, /^  location: '.*suite\.test\.mjs:/m);
  assert.doesNotMatch(prompt, /failureType|duration_ms/, "lines that do not say why are left out");
  assert.doesNotMatch(prompt, /(?:before|after) \d+ holds/, "a test that passed is not evidence of the failure");
});

test("every failed test is named, however long the first one's error is", async (t) => {
  const prompt = await prompted(t, recorded(t, [
    `test("the long one", () => assert.fail("L".repeat(${2 * GATE_DETAIL_MAX_BYTES})));`,
    'test("the group", async (t) => { await t.test("the inner one", () => assert.fail("inner broke")); });',
    'test("the last one", () => assert.fail("last broke"));',
    'test("known and accepted", { todo: true }, () => assert.fail("not a failure"));',
    passing(30, "after"),
  ].join("\n")));
  for (const said of ["the long one", "the inner one", "inner broke", "the last one", "last broke"]) assert.ok(prompt.includes(said), said);
  assert.doesNotMatch(prompt, /known and accepted|after \d+ holds/);
  assert.doesNotMatch(prompt, /subtests? failed/, "a group that failed only through its own test adds nothing");
});

test("a file that breaks outside a test keeps what it printed before it broke", async (t) => {
  const prompt = await prompted(t, recorded(t, [
    passing(30, "before"),
    `process.on("exit", () => { console.error("progress\\n".repeat(400)); throw new Error("12 files broke the rule: " + Array.from({ length: 12 }, (_, i) => "src/offender-" + i + ".ts").join(" ")); });`,
  ].join("\n")));
  assert.match(prompt, /12 files broke the rule: .*src\/offender-0\.ts .*src\/offender-11\.ts/);
  assert.doesNotMatch(prompt, /before \d+ holds/);
});

test("each of a dozen failed tests keeps the start of its message", async (t) => {
  const title = (i: number): string => `rule ${i} ${"n".repeat(80)}`;
  const prompt = await prompted(t, recorded(t, Array.from({ length: 12 }, (_, i) => `test("${title(i)}", () => assert.fail("why${i}: ${"x".repeat(200)}"));`).join("\n")));
  for (let i = 0; i < 12; i++) assert.ok(prompt.includes(title(i)) && prompt.includes(`why${i}: x`), `test ${i}`);
});

test("more failed tests than fit are still named from the first one", () => {
  const block = (i: number): string => `not ok ${i} - ${"n".repeat(90)} ${i}\n  ---\n  error: 'broke ${i}'\n  ...`;
  const kept = gateDetailTail(Array.from({ length: 60 }, (_, i) => block(i + 1)).join("\n"));
  assert.ok(Buffer.byteLength(kept) <= GATE_DETAIL_MAX_BYTES);
  assert.match(kept, /^not ok 1 - /);
  assert.ok(kept.split("\n").length > 15, "as many names as fit");
});

test("output that names no failed test in TAP keeps its last lines", () => {
  const lines = Array.from({ length: 300 }, (_, i) => `line ${i}`);
  assert.ok(gateDetailTail(lines.join("\n")).endsWith("line 298\nline 299"));
  const mention = [...lines, "not ok 7 - a line some tool printed, with no result block under it", ...lines].join("\n");
  assert.ok(gateDetailTail(mention).endsWith("line 298\nline 299"), "only a TAP result block is a failed test");
  const short = "ok 1 - a\n  ---\n  ...\nnot ok 2 - b\n  ---\n  error: 'x'\n  ...\n1..2";
  assert.equal(gateDetailTail(short), short, "output that fits is kept whole");
});
