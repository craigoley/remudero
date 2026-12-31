/**
 * THE AUTHOR'S RULE SUITES RUN IN FIVE BOUNDED TIERS UNDER ONE ISOLATED OWNER — W1-T10948.
 *
 * The tiers run real `node --test` children over a small fixture tree. Only a suite that never started is deferred.
 * A failed, stopped, cancelled, silent or missing suite keeps that result, and the author preflight ends no such run
 * as passed. The credential values below are made up; no case reads the host's home or a real token.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

// @ts-ignore the executable .mjs module has no declaration file.
import { main as phaseMain, runStaticTiers } from "#scripts/author-static-phase.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as owners from "#scripts/lib/author-rule-owner.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { AUTHOR_STEP_RUNTIME_MS } from "#scripts/lib/author-step-capture.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { censusDeferredLines } from "#scripts/lib/census-parent-budget.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { authorTiersAnswer } from "#scripts/list-rule-suites.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as author from "#scripts/preflight-author.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Row = { suite: string; outcome: string; reason?: string; tier: number; ms: number | null };
type Receipt = { format: string; head: string; outcome: string; reason?: string; population: string[]; results: Row[];
  deferred: { suite: string; tier: number; needMs: number; remainingMs: number }[]; owner: { state: string; dir?: string; reason?: string } };

const HEAD = "a".repeat(40);
const suite = (body: string) => `import { test } from "node:test";\ntest("first", () => {});\n${body}\n`;
const PASS = suite("");
const FAIL = suite('test("second", () => { throw new Error("a real failure"); });');

/** A tree the real suite command runs in: its setup import, its duration manifest and this checkout's dependencies. */
function tree(t: TestContext, suites: Record<string, string>, durations: Record<string, number> = {}, dir = ownedFixtureDir(t, "w1-t10948-tiers").dir) {
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  };
  for (const [path, text] of Object.entries(suites)) write(path, text);
  const manifest = { files: { ...Object.fromEntries(Object.keys(suites).map((path) => [path, 500])), ...durations } };
  write("scripts/test-tier-manifest.json", JSON.stringify(manifest));
  write("test/setup/tmp-hygiene.ts", "export {};\n");
  write("package.json", JSON.stringify({ type: "module" }));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  return { dir, manifest };
}

function quiet<T>(t: TestContext, run: (lines: string[]) => T): T {
  const lines: string[] = [];
  const mocks = (["log", "error"] as const).map((name) => t.mock.method(console, name, (...a: unknown[]) => void lines.push(a.join(" "))));
  const restore = () => { for (const mock of mocks) mock.mock.restore(); };
  let result: T;
  try { result = run(lines); } catch (error) { restore(); throw error; }
  if (result instanceof Promise) return result.finally(restore) as T;
  restore();
  return result;
}

async function tiers(t: TestContext, suites: Record<string, string>, options: { durations?: Record<string, number>; population?: string[]; [key: string]: unknown } = {}) {
  const { durations, population, ...rest } = options;
  const { dir, manifest } = tree(t, suites, durations);
  const scratch = ownedFixtureDir(t, "w1-t10948-owner").dir;
  const logs: string[] = [];
  const receipt = await runStaticTiers({ root: dir, head: HEAD, suites: population ?? Object.keys(suites), manifest, log: (line: string) => logs.push(line),
    acquire: () => owners.acquireRuleOwner({ parent: scratch }), ...rest }) as Receipt;
  return { receipt, logs, scratch, dir, by: Object.fromEntries(receipt.results.map((row) => [row.suite, row])) };
}

const finished = (receipt: Receipt) => ({ status: owners.RULE_TIERS_EXIT[receipt.outcome] as number });
const verdictOf = (receipt: Receipt) => owners.ruleTiersVerdict(finished(receipt), receipt, HEAD) as { ok: boolean; notMeasured?: string; deferred?: string[]; reason?: string; failedCheck?: string };

test("W1-T10948: static tiers defer only unstarted work while failed and incomplete native results cannot become PASS", async (t) => {
  await t.test("every suite passing is the only full pass", async (t) => {
    const { receipt, scratch } = await tiers(t, { "test/a.test.ts": PASS, "test/b.test.ts": PASS });
    assert.equal(receipt.outcome, "passed", JSON.stringify(receipt));
    assert.deepEqual(verdictOf(receipt), { ok: true });
    assert.deepEqual(readdirSync(scratch), [], "the owner's private directory is gone");
  });

  await t.test("a suite that cannot fit is deferred by name, never started, and is not a pass", async (t) => {
    const { receipt, dir } = await tiers(t, { "test/a.test.ts": PASS, "test/long.test.ts": suite('import("node:fs").then((fs) => fs.writeFileSync("started", ""));') },
      { durations: { "test/long.test.ts": 119_000 } });
    assert.equal(receipt.outcome, "over-capacity");
    assert.deepEqual(receipt.results.map((row) => [row.suite, row.outcome]), [["test/a.test.ts", "passed"]]);
    assert.deepEqual(receipt.deferred.map((row) => row.suite), ["test/long.test.ts"]);
    assert.equal(existsSync(join(dir, "started")), false);
    assert.deepEqual(verdictOf(receipt), { ok: true, notMeasured: "over-capacity", deferred: ["test/long.test.ts"] });
  });

  await t.test("each failed or incomplete native result keeps its own name beside a deferred suite", async (t) => {
    const { receipt, by, logs } = await tiers(t, {
      "test/early.test.ts": suite('test("second", () => process.exit(0));\ntest("third", () => { throw new Error("unreached"); });'),
      "test/cancelled.test.ts": suite('test("second", { timeout: 200 }, () => new Promise((resolve) => setTimeout(resolve, 2_000)));'),
      "test/fails.test.ts": FAIL,
      "test/killed.test.ts": suite('test("second", () => process.kill(process.pid, "SIGKILL"));'),
      "test/deferred.test.ts": PASS,
    }, { durations: { "test/deferred.test.ts": 119_000 }, population: ["test/early.test.ts", "test/cancelled.test.ts", "test/fails.test.ts",
      "test/killed.test.ts", "test/ghost.test.ts", "test/deferred.test.ts"] });
    const outcome = (name: string) => by[`test/${name}.test.ts`]?.outcome;
    assert.equal(outcome("fails"), "failed");
    assert.equal(outcome("killed"), "failed", "a suite process that died is node's own failed file");
    assert.equal(outcome("early"), "unmeasured", "exit 0 before its summary");
    assert.equal(outcome("cancelled"), "unmeasured", "a test that timed out never finished");
    assert.equal(outcome("ghost"), "unmeasured", "node --test passes a path that is not there");
    assert.equal(by["test/ghost.test.ts"]!.reason, "no such test file");
    assert.deepEqual(receipt.deferred.map((row) => row.suite), ["test/deferred.test.ts"]);
    assert.equal(receipt.outcome, "failed");
    assert.equal(receipt.results.length, 5, "each ran once: nothing is tried again");
    assert.ok(logs.some((line) => line.includes("a real failure")), "the failing suite's own output is kept");
    assert.equal(verdictOf(receipt).ok, false);
    const tiersRun = receipt.results.map((row) => row.tier);
    assert.deepEqual(tiersRun, [...tiersRun].sort((a, b) => a - b), "the tiers run one after another");
  });

  await t.test("a suite stopped at its tier's end is not measured, and the suites behind it are deferred", async (t) => {
    const { receipt, by } = await tiers(t, { "test/hangs.test.ts": suite('test("second", () => new Promise((resolve) => setTimeout(resolve, 60_000)));'), "test/z.test.ts": PASS },
      { durations: { "test/hangs.test.ts": 600 }, tierCount: 1, tierMs: 9_000 });
    assert.equal(by["test/hangs.test.ts"]!.outcome, "unmeasured", JSON.stringify(receipt));
    assert.match(by["test/hangs.test.ts"]!.reason!, /native step exceeded \d+ ms/);
    assert.deepEqual(receipt.deferred.map((row) => row.suite), ["test/z.test.ts"]);
    assert.equal(receipt.outcome, "unmeasured");
    assert.equal(verdictOf(receipt).ok, false);
  });

  await t.test("the author stops on each of those and ends a deferral over capacity, never passed", (t) => {
    const base: Receipt = { format: owners.RULE_TIERS_FORMAT, head: HEAD, outcome: "passed", population: ["test/a.test.ts", "test/b.test.ts"],
      results: [{ suite: "test/a.test.ts", outcome: "passed", tier: 1, ms: 5 }], deferred: [], owner: { state: "released" } };
    const b = { suite: "test/b.test.ts", tier: 2, needMs: 9, remainingMs: 1, ms: 5 };
    const passed = runAuthor(t, { ...base, results: [...base.results, { ...b, outcome: "passed" }] });
    assert.equal(passed.receipt.verdict, "passed", passed.out);
    assert.equal(passed.rulesAnswer, `${HEAD}:ok`);
    assert.equal(passed.exit, 0);

    const partial = runAuthor(t, { ...base, outcome: "over-capacity", deferred: [b] });
    assert.equal(partial.receipt.verdict, "over-capacity", partial.out);
    assert.equal(partial.exit, author.OVER_CAPACITY_EXIT);
    assert.equal(partial.receipt.pushEligible, false);
    assert.match(partial.receipt.pushEligibleReason, /^static-rule-tiers was not measured \(over-capacity\)/);
    assert.deepEqual(partial.receipt.deferredWork, [{ step: "static-rule-tiers", suites: ["test/b.test.ts"], checkedBy: "CI" }]);
    assert.equal(partial.rulesAnswer, `${HEAD}:over-capacity`);
    assert.equal(partial.testsRan, true, "work that fits still runs");
    assert.deepEqual([partial.row.first_step, partial.row.refusal_class], ["static-rule-tiers", "static-preflight"]);

    const failed = runAuthor(t, { ...base, outcome: "failed", reason: "test/b.test.ts: # fail 1", results: [...base.results, { ...b, outcome: "failed", reason: "# fail 1" }] });
    assert.equal(failed.receipt.verdict, "failed", failed.out);
    assert.equal(failed.exit, 1);
    assert.equal(failed.rulesAnswer, undefined, "the static stage did not start");
    assert.equal(failed.testsRan, false);
    assert.equal(failed.receipt.steps.find((step: { name: string }) => step.name === "static-rule-tiers").failedCheck, "test/b.test.ts");
    assert.match(failed.receipt.affectedTestsNotRunReason, /^static-rule-tiers did not succeed/);

    assert.equal(runAuthor(t, undefined).receipt.verdict, "failed", "an exit 0 with no receipt is not a pass");

    // The same receipt rules hold for the census step's deferral: named, over capacity, and never answered as ok.
    const lines = censusDeferredLines([{ file: "test/late-census.test.ts", needMs: 120_000, remainingMs: 5 }], 90_000) as { json: string; sentence: string };
    const all = { ...base, results: [...base.results, { ...b, outcome: "passed" }] };
    const census = runAuthor(t, all, { status: 2, stdout: lines.json, stderr: `census-precheck: ${lines.sentence}` });
    assert.equal(census.receipt.verdict, "over-capacity", census.out);
    assert.deepEqual(census.receipt.deferredWork, [{ step: "census-precheck", suites: ["test/late-census.test.ts"], checkedBy: "CI" }]);
    assert.equal(census.receipt.pushEligible, false);
    assert.equal(census.censusAnswer, `${HEAD}:time-bound`);
    assert.deepEqual([census.row.first_step, census.row.refusal_class], ["census-precheck", "census-precheck"]);
    assert.equal(census.censusArgs.at(-2), "--parent-budget-ms");
    assert.equal(census.censusArgs.at(-1), String(AUTHOR_STEP_RUNTIME_MS), "the budget is the bound this step is stopped at");
    const lost = runAuthor(t, all, { status: 2, stdout: lines.json, stderr: `census-precheck: census suites NOT MEASURED - lost\ncensus-precheck: ${lines.sentence}` });
    assert.equal(lost.receipt.verdict, "refused", "a deferral does not excuse a suite that was not measured");
  });

  await t.test("a second author run reuses tiers that passed and runs again those that were partial", (t) => {
    const results = [{ suite: "test/a.test.ts", outcome: "passed", tier: 1, ms: 5 }];
    const base: Receipt = { format: owners.RULE_TIERS_FORMAT, head: HEAD, outcome: "passed", population: ["test/a.test.ts"], results, deferred: [], owner: { state: "released" } };
    const first = runAuthor(t, base);
    const again = runAuthor(t, base, undefined, first.root);
    assert.deepEqual([first.tiersRan, again.tiersRan, again.receipt.verdict], [true, false, "passed"], again.out);
    const partial: Receipt = { ...base, outcome: "over-capacity", results: [], deferred: [{ suite: "test/a.test.ts", tier: 1, needMs: 2, remainingMs: 1 }] };
    const other = runAuthor(t, partial);
    assert.equal(runAuthor(t, partial, undefined, other.root).tiersRan, true);
  });
});

test("W1-T10948: a receipt that disagrees with its exit, its head or its population is refused", () => {
  const base: Receipt = { format: owners.RULE_TIERS_FORMAT, head: HEAD, outcome: "passed", population: ["test/a.test.ts"],
    results: [{ suite: "test/a.test.ts", outcome: "passed", tier: 1, ms: 5 }], deferred: [], owner: { state: "released" } };
  const deferred = [{ suite: "test/a.test.ts", tier: 1, needMs: 2, remainingMs: 1 }];
  const ok = (receipt: unknown, result: object = { status: 0 }) => (owners.ruleTiersVerdict(result, receipt, HEAD) as { ok: boolean }).ok;
  assert.equal(ok(base), true, "control");
  for (const [why, receipt, result] of [
    ["no receipt", undefined], ["another head", { ...base, head: "b".repeat(40) }], ["another format", { ...base, format: "x" }],
    ["the exit differs", base, { status: 3 }], ["a signal", base, { status: 0, signal: "SIGTERM" }], ["an error", base, { status: 0, error: new Error("lost") }],
    ["cut output", base, { status: 0, outputComplete: false }], ["an empty population", { ...base, population: [], results: [] }],
    ["a suite left out", { ...base, population: ["test/a.test.ts", "test/b.test.ts"] }], ["a suite counted twice", { ...base, deferred }],
    ["a kept directory", { ...base, owner: { state: "retained", reason: "group" } }],
    ["a pass with a suite that did not pass", { ...base, results: [{ ...base.results[0], outcome: "unmeasured" }] }],
    ["over capacity with nothing deferred", { ...base, outcome: "over-capacity" }, { status: 3 }],
    ["a pass with a deferred suite", { ...base, results: [], deferred }],
  ] as [string, unknown, object?][]) assert.equal(ok(receipt, result), false, why);
});

test("W1-T10948: only a closed, complete, green run is a pass", () => {
  const native = { status: 0, signal: null, error: null, outputComplete: true, processGroup: { closed: true } };
  const verdict = { complete: true, failed: 0, problems: [] as string[] };
  const outcome = (n: object, v: object = {}) => (owners.judgeRuleSuite({ ...native, ...n }, { ...verdict, ...v }) as { outcome: string }).outcome;
  assert.equal(outcome({}), "passed");
  assert.equal(outcome({ processGroup: { closed: false } }), "unmeasured");
  assert.equal(outcome({ processGroup: undefined }), "unmeasured");
  assert.equal(outcome({ signal: "SIGKILL" }), "unmeasured");
  assert.equal(outcome({ outputComplete: false }), "unmeasured");
  assert.equal(outcome({ status: 1 }), "unmeasured", "a red exit with no failing test explains nothing");
  assert.equal(outcome({ status: 1 }, { complete: false, failed: 2, problems: ["# fail 2"] }), "failed");
});

test("W1-T10948: a rule suite sees a private HOME and TMPDIR and no credential", async (t) => {
  const ambient = { PATH: process.env.PATH, HOME: "/host/home", TMPDIR: "/host/tmp", LANG: "C.UTF-8", GH_TOKEN: "made-up-gh", ANTHROPIC_API_KEY: "made-up-key",
    SSH_AUTH_SOCK: "/host/agent", RMD_ROOT: "/host/fleet", GIT_DIR: "/host/.git", NODE_OPTIONS: "--no-warnings", SOME_NEW_SECRET: "made-up" };
  const scratch = ownedFixtureDir(t, "w1-t10948-env").dir;
  const seen = join(scratch, "seen.json");
  const { receipt } = await tiers(t, { "test/env.test.ts": suite(`import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.env)));`) },
    { acquire: () => owners.acquireRuleOwner({ parent: scratch, env: ambient }) });
  assert.equal(receipt.outcome, "passed", JSON.stringify(receipt));
  const env = JSON.parse(readFileSync(seen, "utf8")) as Record<string, string>;
  for (const name of ["GH_TOKEN", "ANTHROPIC_API_KEY", "SSH_AUTH_SOCK", "RMD_ROOT", "GIT_DIR", "NODE_OPTIONS", "SOME_NEW_SECRET"]) assert.equal(env[name], undefined, name);
  assert.equal(env.LANG, "C.UTF-8");
  for (const name of ["HOME", "TMPDIR", "XDG_CONFIG_HOME", "XDG_CACHE_HOME"]) assert.match(env[name]!, /\/rmd-rules-[^/]+\/[ht]/, name);
  assert.deepEqual(readdirSync(scratch), ["seen.json"], "and the private directory is removed after it");
});

test("W1-T10948: an owner keeps its directory when a group is not proven closed or the directory is not its own", async (t) => {
  const parent = ownedFixtureDir(t, "w1-t10948-release").dir;
  const { dir: root } = tree(t, { "test/a.test.ts": PASS });
  const owner = owners.acquireRuleOwner({ parent });
  // A program that cannot start leaves no group, so nothing is left open.
  const lost = await owner.run({ suite: "test/a.test.ts", root, timeoutMs: 20_000,
    command: () => ({ file: join(root, "no-such-program"), args: [] }) }) as { outcome: string; reason: string };
  assert.equal(lost.outcome, "unmeasured");
  assert.match(lost.reason, /ENOENT/);
  assert.deepEqual(owner.release(), { state: "released" });
  assert.match((owner.release() as { reason: string }).reason, /ENOENT/, "a second release reports the missing directory");

  // The capture helper refuses this bound and leaves no receipt: how its group ended is unknown.
  const silent = owners.acquireRuleOwner({ parent });
  const cut = await silent.run({ suite: "test/a.test.ts", root, timeoutMs: 0, command: () => ({ file: process.execPath, args: ["-e", ""] }) }) as { outcome: string };
  assert.equal(cut.outcome, "unmeasured");
  const kept = silent.release() as { state: string; dir: string; reason: string };
  assert.equal(kept.state, "retained");
  assert.match(kept.reason, /process group not proven closed: test\/a\.test\.ts/);
  assert.equal(existsSync(kept.dir), true);
  const receipt = await runStaticTiers({ root, head: HEAD, suites: ["test/a.test.ts"], manifest: { files: {} }, log: () => {},
    acquire: () => ({ run: async ({ suite }: { suite: string }) => ({ suite, outcome: "passed", output: "", ms: 1 }), release: () => kept }) }) as Receipt;
  assert.equal(receipt.outcome, "unmeasured", "green suites under an owner that did not close are not a pass");

  await assert.rejects(tiers(t, { "test/a.test.ts": PASS }, { tierCount: 33 }), /exceed 32 phases/);
  await assert.rejects(tiers(t, { "test/a.test.ts": PASS }, { tierMs: 120_001 }), /120000 ms each/);
  await assert.rejects(tiers(t, { "test/a.test.ts": PASS }, { budgetMs: 3_600_001 }), /3600000 ms in all/);
  await assert.rejects(tiers(t, {}, { population: [] }), /no rule suite to run/);
});

test("W1-T10948: a cancelled run stops its suite, starts no other, frees its owner and is not measured", async (t) => {
  const repo = gitRepo({ kind: "w1-t10948-phase", scope: t });
  const scratch = ownedFixtureDir(t, "w1-t10948-cancel").dir;
  const pidFile = join(scratch, "pid");
  const { manifest } = tree(t, {
    "test/running.test.ts": suite(`import("node:fs").then((fs) => fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)));\ntest("second", () => new Promise((resolve) => setTimeout(resolve, 60_000)));`),
    "test/waiting.test.ts": PASS,
  }, { "test/running.test.ts": 5_000 }, repo.dir);
  const head = repo.git("rev-parse", "HEAD");
  const signals = new EventEmitter();
  const receiptPath = join(scratch, "receipt.json");
  const owned = join(scratch, "owner");
  mkdirSync(owned);
  const status = await quiet(t, async () => {
    const run = phaseMain(["--head", head, "--receipt", receiptPath], { root: repo.dir, manifest, signals, suites: ["test/running.test.ts", "test/waiting.test.ts"],
      acquire: () => owners.acquireRuleOwner({ parent: owned }) }) as Promise<number>;
    for (let tries = 0; tries < 2_400 && !(existsSync(pidFile) && readFileSync(pidFile, "utf8")); tries++) await new Promise((resolve) => setTimeout(resolve, 25));
    signals.emit("SIGTERM");
    return run;
  });
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as Receipt;
  assert.equal(status, 2, JSON.stringify(receipt));
  assert.equal(receipt.outcome, "unmeasured");
  assert.deepEqual(receipt.results.map((row) => [row.suite, row.outcome]), [["test/running.test.ts", "unmeasured"]]);
  assert.match(receipt.reason!, /the run was cancelled/);
  assert.deepEqual(receipt.deferred.map((row) => row.suite), ["test/waiting.test.ts"]);
  assert.deepEqual(readdirSync(owned), []);
  assert.throws(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), { code: "ESRCH" }, "the suite's process is gone");
  assert.equal(signals.listenerCount("SIGTERM") + signals.listenerCount("SIGINT"), 0);
});

test("W1-T10948: the tiers' command writes one receipt for the tree's head and refuses anything else", async (t) => {
  const repo = gitRepo({ kind: "w1-t10948-phase", scope: t });
  const scratch = ownedFixtureDir(t, "w1-t10948-cli").dir;
  tree(t, { "test/a.test.ts": PASS }, {}, repo.dir);
  const head = repo.git("rev-parse", "HEAD");
  const out = join(scratch, "receipt.json");
  await quiet(t, async (lines) => {
    const run = (argv: string[], deps: object = {}) => phaseMain(argv, { root: repo.dir, suites: ["test/a.test.ts"], ...deps }) as Promise<number>;
    assert.equal(await run(["--help"]), 0);
    assert.equal(await run([]), 2);
    assert.equal(await run(["--unknown"]), 2);
    assert.equal(await run(["--head", head, "--receipt", out, "--budget-ms", "0"]), 2);
    assert.equal(await run(["--head", HEAD, "--receipt", out]), 2);
    assert.match(lines.at(-1)!, /the tree is not at a{40}/);
    assert.equal(await run(["--head", head, "--receipt", out], { suites: undefined }), 2, "the default population is this tree's own rule suites");
    assert.match(lines.at(-1)!, /could not run - /);
    assert.equal(existsSync(out), false, "a refused run leaves no receipt");
    assert.equal(await run(["--head", head, "--receipt", join(scratch, "small.json"), "--budget-ms", "1"]), 3);
    assert.equal(await run(["--head", head, "--receipt", out]), 0, lines.join("\n"));
    assert.equal(await run(["--head", head, "--receipt", out]), 2, "a receipt is never written over");
  });
  assert.equal((owners.ruleTiersVerdict({ status: 0 }, JSON.parse(readFileSync(out, "utf8")), head) as { ok: boolean }).ok, true);
});

test("W1-T10948: rule-checks takes the tiers' answer for this head only, and a partial one says it is no pass", (t) => {
  const repo = gitRepo({ kind: "w1-t10948-answer", scope: t });
  const head = repo.git("rev-parse", "HEAD");
  const answer = (value: string | undefined, argv = ["--run"]) => authorTiersAnswer(argv, { env: { [owners.AUTHOR_RULES_ANSWERED_ENV]: value }, repoRoot: repo.dir }) as string | undefined;
  assert.match(answer(`${head}:ok`)!, new RegExp(`answered by the author preflight's static-rule-tiers step at ${head} \\(ok\\); not run again$`));
  assert.match(answer(`${head}:over-capacity`)!, /NOT a pass: the suites that step did not start are left to CI$/);
  for (const value of [undefined, "", `${HEAD}:ok`, `${head}:failed`]) assert.equal(answer(value), undefined, String(value));
  assert.equal(answer(`${head}:ok`, ["--list"]), undefined);
  assert.equal(answer(`${head}:ok`, ["--run", "--shard", "all"]), undefined, "CI's sharded run is never answered");
});

/** preflight-author's main() over a tree with no readable ci.yml, so rule-checks stays on the author path. Each child
 *  is scripted; the tiers' child writes `tiersReceipt` and exits as that receipt says. */
function authorRoot(t: TestContext): string {
  const root = ownedFixtureDir(t, "w1-t10948-author").dir;
  mkdirSync(join(root, "test"));
  mkdirSync(join(root, "scripts"));
  writeFileSync(join(root, ".nvmrc"), `${process.versions.node}\n`);
  writeFileSync(join(root, "scripts/author-static-phase.mjs"), "// present: the scripted child stands in for it\n");
  writeFileSync(join(root, "test/leaf.test.ts"), PASS);
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  copyFileSync(join(REPO_ROOT, "package-lock.json"), join(root, "package-lock.json"));
  return root;
}

function runAuthor(t: TestContext, tiersReceipt: Receipt | undefined, census: { status: number; stdout?: string; stderr?: string } = { status: 0 }, root = authorRoot(t)) {
  let rulesAnswer: string | undefined;
  let censusAnswer: string | undefined;
  let censusArgs: string[] = [];
  let tiersRan = false;
  let testsRan = false;
  const ok = (stdout = "") => ({ status: 0, signal: null, stdout, stderr: "" });
  const git: Record<string, string> = { "rev-parse --is-inside-work-tree": "true\n", "rev-parse HEAD": `${HEAD}\n`, "rev-parse origin/main": `${"b".repeat(40)}\n`,
    "rev-parse --is-shallow-repository": "false\n" };
  const spawn = (file: string, args: string[], opts: { env?: Record<string, string | undefined> } = {}) => {
    if (file === "git") {
      const call = args.join(" ");
      if (call.startsWith("config --local")) return { status: 1, signal: null, stdout: "", stderr: "" };
      return ok(git[call] ?? (call.startsWith("diff --name-only") ? "src/leaf.ts\0" : ""));
    }
    if (args.some((arg) => arg.endsWith("census-precheck.mjs"))) {
      censusArgs = args;
      return { ...ok(), ...census };
    }
    if (args.some((arg) => arg.endsWith("author-static-phase.mjs"))) {
      tiersRan = true;
      assert.equal(args[args.indexOf("--head") + 1], HEAD);
      assert.equal(args[args.indexOf("--budget-ms") + 1], "600000", "five tiers of 120 s");
      if (tiersReceipt === undefined) return ok();
      writeFileSync(args[args.indexOf("--receipt") + 1]!, JSON.stringify(tiersReceipt));
      return { ...ok(), status: owners.RULE_TIERS_EXIT[tiersReceipt.outcome] as number };
    }
    if (args.some((arg) => arg.endsWith("src/run-task.ts"))) {
      rulesAnswer = opts.env?.[owners.AUTHOR_RULES_ANSWERED_ENV];
      censusAnswer = opts.env?.RMD_AUTHOR_CENSUS_ANSWERED;
    }
    if (args.includes("test/leaf.test.ts")) {
      testsRan = true;
      const tally = args.find((arg) => arg.startsWith("--test-reporter-destination=") && arg.endsWith("tally.json"))!.split("=")[1]!;
      writeFileSync(tally, JSON.stringify({ version: 1, summary: { tests: 1, passed: 1, failed: 0, cancelled: 0 }, fileSummaries: [join(root, "test/leaf.test.ts")] }));
      return ok("# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n");
    }
    return ok();
  };
  return quiet(t, (lines) => {
    const exit = author.main([], { root, spawn, select: () => ({ fullRun: false, suites: ["test/leaf.test.ts"], reasons: ["fixture"] }),
      host: () => ({ cores: 8, load1: 0, headroomBytes: 8 * 1024 ** 3 }),
      testSlot: { dir: ownedFixtureDir(t, "w1-t10948-slots").dir, memoryHeadroom: () => 64 * 1024 ** 3, log: () => {} },
      enqueueTestSlot: () => ({ ticketed: true, position: 1, note: "fixture ticket", setPrice() {}, cancel() {},
        admit: () => ({ refresh() {}, release() {}, outcome: "acquired", concurrency: 1, executionAllowed: true, waitedMs: 0, note: "fixture slot" }) }),
      verdictLedger: { ledger: () => ({ reason: "the fixture keeps no ledger" }) } }) as number;
    const receipt = JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8"));
    return { root, exit, receipt, rulesAnswer, censusAnswer, censusArgs, tiersRan, testsRan, out: lines.join("\n"), row: author.authorVerdictRow(receipt, { exitCode: exit }) as { first_step: string; refusal_class: string } };
  });
}
