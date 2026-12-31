import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { failingTestTitles, probeAnswers, probeCacheFromLedger, probeCacheKey, probesFor, type BaseProbeFile } from "#src/lib/base-reproduction.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const FILE = "test/example.test.ts";
const MAIN = "b".repeat(40);
/** What CI's log holds for a failed test: node's TAP, its title escaped, below the log's own timestamp. */
const red = (title: string, file = FILE) => [`not ok 7 - ${title.replace(/[\\#]/g, "\\$&")}`, "  ---", "  duration_ms: 4.2",
  `  location: '/home/runner/work/remudero/remudero/${file}:12:1'`, "  ..."].map((line) => `2026-12-31T08:40:00.0000000Z ${line}`).join("\n");
const failure = (...logs: string[]) => [{ name: "ci-shard (2/8)", logTail: logs.join("\n") }];
const pull = (headSha: string, ...logs: string[]) => ({ prNumber: 1, headSha, ciFailures: failure(...logs) }) as OpenPrView;

type Deps = NonNullable<Parameters<typeof buildBaseReproductionProbe>[4]>;
type Execute = NonNullable<Deps["execute"]>;

function fakeProbe(t: TestContext, answers: ReadonlyArray<"pass" | "fail" | Error>, deps: Deps = {}) {
  const root = ownedFixtureDir(t, "probe-named").dir;
  const runs: string[][] = [];
  const execute: Execute = async (proof) => {
    const answer = answers[runs.push(proof.args.filter((arg) => arg.startsWith("--test-name-pattern="))) - 1]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const probe = buildBaseReproductionProbe({ root } as Config, join(root, "repo"), join(root, "ledger.ndjson"), () => {}, {
    git: async () => {}, treeGit: async () => {}, link: () => "linked", readFile: async () => "contents", readLedger: () => [],
    execute, timeout: () => 60_000, clock: fixedClock(0), ...deps });
  return { probe, runs };
}

test("W1-T20370 the failing tests are read from CI's own log, and a file whose failures are not all named is run whole", () => {
  const named = (...logs: string[]) => [...failingTestTitles(failure(...logs))];
  assert.deepEqual(named(red("b # two \\ slashes"), red("a"), red("a")), [[FILE, ["a", "b # two \\ slashes"]]]);
  assert.deepEqual(named(red("a"), red("c", "test/other.test.ts")), [[FILE, ["a"]], ["test/other.test.ts", ["c"]]]);
  assert.deepEqual(named(red("a"), red(FILE)), [], "the file itself did not load");
  assert.deepEqual(named(red("a"), `not ok 8 - another\n  ---\n  stack: ${FILE}:9:1\n  ...`), [], "a failure without a location");
  assert.deepEqual(named("FLAKE-RETRY-FILES: retrying 1 failed file(s) — test/example.test.ts"), []);
});

test("W1-T20370 main runs the failing tests by name and one failure still runs a second time", async (t) => {
  const h = fakeProbe(t, ["fail", "pass"]);
  const [probe] = await h.probe(pull("1".repeat(40), red("adds (1+1)")), [FILE], MAIN);
  const pattern = ["--test-name-pattern=^adds \\(1\\+1\\)$"];
  assert.deepEqual(h.runs, [pattern, pattern]);
  assert.deepEqual([probe!.outcome, probe!.tests], ["passes", ["adds (1+1)"]]);

  const whole = fakeProbe(t, ["pass"]);
  const [untitled] = await whole.probe({ prNumber: 1, headSha: "2".repeat(40) } as OpenPrView, [FILE], MAIN);
  assert.deepEqual([whole.runs, untitled!.tests], [[[]], undefined], "no title is known, so the file runs whole");

  const merge = fakeProbe(t, ["pass"], { merge: true });
  await merge.probe(pull("3".repeat(40), red("a")), [FILE], MAIN);
  const revert = fakeProbe(t, ["pass"], { fresh: true });
  await revert.probe(pull("4".repeat(40), red("a")), [FILE], MAIN);
  assert.deepEqual([merge.runs, revert.runs], [[[]], [[]]], "a trial merge and a revert proof judge the whole file");
});

test("W1-T20370 a pass by name answers only for the tests it ran, and a failure answers for every pull request", async (t) => {
  const h = fakeProbe(t, ["pass", "pass", "fail", "fail"]);
  const main = "c".repeat(40);
  const ask = async (title: string) => (await h.probe(pull("5".repeat(40), red(title)), [FILE], main))[0]!;
  assert.equal((await ask("a")).cached, false);
  assert.equal((await ask("a")).cached, true);
  assert.equal((await ask("b")).cached, false, "another test of the file is asked about on its own");
  assert.equal((await ask("c")).outcome, "fails");
  assert.deepEqual([(await ask("d")).outcome, h.runs.length], ["fails", 4], "main is red on the file");

  const row = (probe: Partial<BaseProbeFile>) => ({ step: "sweep.base_reproduction", main_sha: MAIN,
    files: [{ file: FILE, duration_ms: 1, cached: false, outcome: "passes", ...probe }] });
  const read = (rows: ReturnType<typeof row>[], ...logs: string[]) =>
    probesFor(probeCacheFromLedger(rows), failure(...logs)).get(probeCacheKey(MAIN, FILE))?.outcome;
  assert.equal(read([row({ tests: ["a", "b"] })], red("a")), "passes");
  assert.equal(read([row({ tests: ["a"] })], red("a"), red("b")), undefined);
  assert.equal(read([row({ tests: ["a"] })]), undefined, "a reader that names no test is not answered by a pass of some");
  assert.equal(read([row({ tests: ["a"], outcome: "fails" })], red("b")), "fails");
  assert.equal(read([row({}), row({ tests: ["a"] })], red("b")), "passes", "a whole-file pass is not replaced");
  assert.equal(read([row({ tests: ["a"] }), row({ tests: ["b"] })], red("a"), red("b")), "passes", "two passes at one main answer together");
  assert.equal(read([row({ tests: ["a"], outcome: "fails" }), row({ tests: ["b"] })], red("b")), "fails", "a pass of another test clears no failure");
  assert.equal(read([row({ outcome: "unrunnable" }), row({ tests: ["b"] })], red("b")), "passes", "a pass replaces no answer");
  assert.equal(probeAnswers({ file: FILE, outcome: "passes", duration_ms: 1, cached: false }, new Map()), true);
});

test("W1-T20370 a repair pass asks main about each pull request's own failing tests", async () => {
  const now = Date.now();
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
  const ts = ago(120);
  const view = (prNumber: number, title: string): OpenPrView => ({ prNumber, prUrl: `https://github.com/o/r/pull/${prNumber}`, taskId: `W1-T${prNumber}`,
    reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0, createdAt: ago(90), lastActivityAt: ago(1),
    headSha: String(prNumber).repeat(10), headRefName: `run-W1-T${prNumber}-1`, autoMergeArmed: false, ciFailures: failure(red(title)) });
  const sweep = async (prs: OpenPrView[], history: Record<string, unknown>[] = []) => {
    const rows = [...["fix.base_refreshed", "sweep.base_red.refresh", "sweep.base_fixed.refresh", "refresh.clearance"]
      .map((step) => ({ step, ts, pr_number: 1, outcome: "skipped" })),
      { step: "main.health.observed", ts, sha: MAIN, state: "green", failing_checks: [], decided_by_sha: "0".repeat(40) }, ...history];
    const asked: string[] = [];
    const dispatched: number[] = [];
    const deps: SweepDeps = { arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {},
      dispatchFix: (pr) => { dispatched.push(pr.prNumber); }, ledgerPath: "/dev/null/w1-t20370.ndjson", runId: "W1-T20370-test", now: () => now,
      readLedger: () => [...rows], appendLine: (_path, row) => { rows.push(row); }, readMainTip: () => MAIN,
      reproduceFailingTestsOnMain: async (pr, files) => files.map((file): BaseProbeFile => {
        const tests = failingTestTitles(pr.ciFailures ?? []).get(file)!;
        asked.push(tests.join());
        return { file, outcome: tests.includes("red on main") ? "fails" : "passes", duration_ms: 1, cached: false, tests };
      }) };
    await runSweep([...prs, { ...view(6000, "none"), checksState: "green", reviewState: "success", ciFailures: [] }], deps, DEFAULT_SWEEP_POLICY);
    return { asked: asked.sort(), dispatched: dispatched.sort() };
  };
  assert.deepEqual(await sweep([view(7001, "a"), view(7002, "b"), view(7003, "a")]), { asked: ["a", "b"], dispatched: [7001, 7002, 7003] });
  assert.deepEqual(await sweep([view(7001, "red on main")]), { asked: ["red on main"], dispatched: [] });

  // An answer at an earlier main stands for this head while its red names no other test.
  const earlier = (...tests: string[]) => [{ step: "sweep.base_reproduction", ts, pr_number: 7001, head_sha: view(7001, "a").headSha,
    main_sha: "d".repeat(40), verdict: "clear", files: [{ file: FILE, outcome: "passes", duration_ms: 1, cached: false, tests }] }];
  assert.deepEqual(await sweep([view(7001, "a")], earlier("a", "b")), { asked: [], dispatched: [7001] });
  assert.deepEqual(await sweep([view(7001, "a")], earlier("b")), { asked: ["a"], dispatched: [7001] });
});

test("W1-T20370 the real runner skips the slow tests nobody asked about and runs the file whole when main lacks the test", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "probe-named-real");
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "probe-named-real" });
  mkdirSync(join(repo.dir, "test", "setup"), { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) writeFileSync(join(repo.dir, file), readFileSync(join(REPO_ROOT, file)));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  writeFileSync(join(repo.dir, "test/setup/tmp-hygiene.ts"), "export {};\n");
  writeFileSync(join(repo.dir, FILE), `import test from "node:test"; import assert from "node:assert/strict";
test("good # one (a)", () => {});\ntest("good # one (a) and more", () => { assert.fail("not asked about"); });\ntest("bad", () => { assert.fail("red on main"); });\n`);
  repo.git("add", "package.json", "package-lock.json", "test");
  repo.git("commit", "-m", "fixture");
  const sha = repo.git("rev-parse", "HEAD").trim();
  const probe = buildBaseReproductionProbe({ root } as Config, repo.dir, join(root, "ledger.ndjson"), () => {});
  const ask = async (title: string) => {
    const [result] = await probe(pull("6".repeat(40), red(title)), [FILE], sha);
    return [result!.outcome, result!.tests];
  };
  assert.deepEqual(await ask("good # one (a)"), ["passes", ["good # one (a)"]]);
  assert.deepEqual(await ask("only the pull request has this one"), ["fails", undefined]);
});
