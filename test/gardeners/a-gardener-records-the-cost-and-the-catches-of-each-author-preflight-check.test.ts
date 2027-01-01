import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { runGarden, type GardenerDeps } from "#src/lib/gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import {
  appendPreflightCheckHistory, PREFLIGHT_CHECK_HISTORY_LIMIT, preflightCheckGardenSpec, preflightCheckHistoryPath,
  type PreflightCheckEntry,
} from "#src/lib/preflight-check-gardener.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { makeRuntimeFixture } from "#test/helpers/native-runtime-fixture.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2027, 0, 1);
const HEAD = "a".repeat(40);
const NEXT_HEAD = "b".repeat(40);

function scratch(t: TestContext) {
  const dir = makeTempDir("preflight-check-gardener");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function entry(check: string, age: number, over: Partial<PreflightCheckEntry> = {}): PreflightCheckEntry {
  return { check, at: new Date(NOW - age).toISOString(), durationMs: 100, result: "passed", head: HEAD, selection: "affected", ...over };
}

function garden(t: TestContext) {
  const root = scratch(t);
  const history = preflightCheckHistoryPath(root);
  const log: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const filed: ReturnType<typeof loadPlanFromYaml>["tasks"] = [];
  let minted = 0;
  const deps: GardenerDeps = {
    repoRoot: root, stateDir: join(root, "state"), clock: fixedClock(NOW), seed: 1,
    log: (step, fields = {}) => log.push({ step, fields }),
    mergedPlanLint: () => undefined,
    openWorkspace: () => ({
      root, branch: "task-files-landing-fixture",
      land: ({ paths }) => {
        for (const path of paths) filed.push(...loadPlanFromYaml(readFileSync(join(root, path), "utf8"), path).tasks);
        return "https://example.test/pull/1";
      },
      dispose() {},
    }),
  };
  const spec = preflightCheckGardenSpec(deps, () => `W1-T${9000 + ++minted}`, history);
  return { history, log, filed, run: () => runGarden(spec, deps), minted: () => minted };
}

test("W1-T12168 criterion 1: a native author run keeps one observation per executed check", async t => {
  // @ts-expect-error The executable .mjs module has no declaration file.
  const { main } = await import("#scripts/preflight-author.mjs");
  const repo = makeRuntimeFixture();
  t.after(() => repo.cleanup());
  const home = scratch(t);
  const path = preflightCheckHistoryPath(home);
  const step = { name: "rule-checks", ok: true, staticTiming: { durationMs: 140_000 } };
  const staticFixture = `
    import { execFileSync } from "node:child_process";
    import { writeFileSync } from "node:fs";
    const args = process.argv.slice(2);
    writeFileSync(args[args.indexOf("--summary-file") + 1], JSON.stringify({
      headSha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
      finishedAt: new Date().toISOString(),
      steps: [${JSON.stringify(step)}, { name: "skipped", ok: true, detail: "skipped: SKIPPED" }],
    }));
  `;
  writeFileSync(join(repo.dir, "src/run-task.ts"), staticFixture);
  repo.git("add", "src/run-task.ts");
  repo.git("commit", "-m", "test: publish timed static check results");
  const opts = {
    root: repo.dir, checkHistoryPath: path, testSlot: { dir: join(home, "slots") },
    host: () => ({ cores: 4, load1: 0, headroomBytes: 16 * 1024 ** 3 }),
    select: () => ({ fullRun: false, suites: ["test/a.test.ts"], reasons: ["one affected suite"] }),
  };
  assert.equal(main([], opts), 0);
  const rows: PreflightCheckEntry[] = JSON.parse(readFileSync(path, "utf8"));
  const receipt = JSON.parse(readFileSync(join(repo.dir, "coverage/preflight-author.json"), "utf8"));
  assert.deepEqual(rows.map(({ check }) => check), ["census-precheck", "rule-checks", "affected-tests"]);
  for (const row of rows) {
    assert.equal(row.head, receipt.headSha);
    assert.equal(row.selection, receipt.selection);
    assert.equal(row.result, "passed");
    assert.ok(Number.isFinite(Date.parse(row.at)));
    assert.ok(row.durationMs !== null && row.durationMs > 0);
  }
  assert.equal(rows.find(row => row.check === "rule-checks")?.durationMs, 140_000);
  const prior = readFileSync(path, "utf8");
  assert.equal(main(["--dry-run"], opts), 0);
  assert.equal(readFileSync(path, "utf8"), prior);

  // A history write failure leaves the real static and affected-test adjudication in charge.
  const badPath = join(home, "malformed.json");
  writeFileSync(badPath, "{");
  assert.equal(main([], { ...opts, checkHistoryPath: badPath }), 0);
  assert.equal(readFileSync(badPath, "utf8"), "{");
});

test("the writer keeps the newest runs separately for each check", t => {
  const path = preflightCheckHistoryPath(scratch(t));
  appendPreflightCheckHistory(path, [entry("short", 1), ...Array.from({ length: PREFLIGHT_CHECK_HISTORY_LIMIT + 2 }, (_, age) => entry("long", age))]);
  appendPreflightCheckHistory(path, [entry("long", 10_000)]);
  const kept: PreflightCheckEntry[] = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(kept.filter(row => row.check === "short").length, 1);
  const long = kept.filter(row => row.check === "long");
  assert.deepEqual(long, Array.from({ length: PREFLIGHT_CHECK_HISTORY_LIMIT }, (_, i) => entry("long", PREFLIGHT_CHECK_HISTORY_LIMIT - i - 1)));
});

test("W1-T12168 criterion 2: the next pass distinguishes a changed-head catch from a same-head failure", t => {
  const g = garden(t);
  appendPreflightCheckHistory(g.history, [
    entry("rule-checks", 1), entry("rule-checks", 6, { result: "failed", head: NEXT_HEAD }),
    entry("rule-checks", 5, { head: NEXT_HEAD }), entry("rule-checks", 4, { result: "failed", head: NEXT_HEAD }),
    entry("rule-checks", 3, { result: "failed" }), entry("other-check", 2, { head: NEXT_HEAD }),
    entry("rule-checks", 0, { result: "failed" }),
  ]);
  g.run();
  const row = g.log.find(line => line.step === "preflight-check.measurement" && line.fields.check === "rule-checks")?.fields;
  // Two same-head transitions; the consecutive failed pair and last failure remain unresolved.
  assert.equal(row?.hostFailures, 2);
  assert.equal(row?.catches, 0);
  const other = garden(t);
  appendPreflightCheckHistory(other.history, [
    entry("rule-checks", 5, { result: "failed" }), entry("rule-checks", 4, { result: "not-measured" }),
    entry("rule-checks", 3, { head: NEXT_HEAD }),
    entry("rule-checks", 1, { result: "failed" }), entry("rule-checks", 0, { head: NEXT_HEAD }),
  ]);
  other.run();
  const caught = other.log.find(line => line.step === "preflight-check.measurement")?.fields;
  assert.equal(caught?.catches, 1);
  assert.equal(caught?.hostFailures, 0);
});

test("W1-T12168 criterion 3: the pass writes one measurement row per check inside its window", t => {
  const g = garden(t);
  appendPreflightCheckHistory(g.history, [
    entry("rule-checks", 31 * DAY, { durationMs: 999_999 }),
    entry("rule-checks", 2, { result: "failed", durationMs: 200 }),
    entry("rule-checks", 1, { head: NEXT_HEAD, durationMs: 300 }),
    entry("affected-tests", 2, { result: "failed", durationMs: 400 }),
    entry("affected-tests", 1, { durationMs: 600 }),
  ]);
  g.run();
  const rows = g.log.filter(row => row.step === "preflight-check.measurement");
  assert.deepEqual(rows.map(({ fields: { check, runs, totalMs, catches, hostFailures } }) => ({ check, runs, totalMs, catches, hostFailures })), [
    { check: "affected-tests", runs: 2, totalMs: 1000, catches: 0, hostFailures: 1 },
    { check: "rule-checks", runs: 2, totalMs: 500, catches: 1, hostFailures: 0 },
  ]);
});

test("W1-T12168 criterion 4: only the costliest catch-free check with enough runs goes to a person", t => {
  const g = garden(t);
  appendPreflightCheckHistory(g.history, [entry("large but rare", 1, { durationMs: 2_000_000 })]);
  g.run();
  assert.equal(g.minted(), 0);
  assert.equal(g.filed.length, 0);
  appendPreflightCheckHistory(g.history, Array.from({ length: 10 }, (_, i) => [
    entry("caught", 10 - i, { durationMs: 10_000, result: i === 0 ? "failed" : "passed", head: i === 0 ? HEAD : NEXT_HEAD }),
    entry("rule-checks", 10 - i, { durationMs: 1000 }),
    entry("affected-tests", 10 - i),
  ]).flat());
  const pass = g.run();
  assert.deepEqual(pass.plan?.actions.map(action => action.target), ["rule-checks"]);
  assert.equal(g.minted(), 1);
  assert.equal(g.filed.length, 1);
  assert.equal(g.filed[0]?.type, "manual");
  assert.equal(g.filed[0]?.author_class, "machine");
  assert.equal(g.filed[0]?.verify, "human");
  assert.equal(g.filed[0]?.dispatch_hold, true);
  assert.equal(g.filed[0]?.origin, "preflight-check:rule-checks");
});

test("W1-T12168 criterion 5: absent, malformed, and invalid history are reported as unreadable", t => {
  for (const input of [undefined, "{", JSON.stringify([entry("valid", 1), { check: "broken" }])]) {
    const g = garden(t);
    if (input !== undefined) {
      appendPreflightCheckHistory(g.history, [entry("old", 1)]);
      writeFileSync(g.history, input);
    }
    const pass = g.run();
    assert.equal(g.minted(), 0);
    assert.equal(g.filed.length, 0);
    assert.equal(pass.scorecard?.history, "unreadable");
    assert.ok(g.log.find(line => line.step === "preflight-check.scorecard")?.fields.reason);
  }
});
