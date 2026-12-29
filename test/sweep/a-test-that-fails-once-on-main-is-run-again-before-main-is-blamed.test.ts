import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { assessRefreshClearance, BASE_PROBE_FAILED_ONCE, decideBaseReproduction, standingClearProbe } from "#src/lib/base-reproduction.js";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { buildBaseReproductionProbe } from "#test/helpers/run-task-test.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

// 2026-12-28: one shard of a pull request failed once on a test main passes. The daemon ran that file at every new main for
// 38 minutes, each run failed under load and blamed main, and the pull request waited until a person re-ran the job.
const MAIN = "b".repeat(40);
const HEAD = "a".repeat(40);
const FILE = "test/example.test.ts";
const PR = { prNumber: 25063, headSha: HEAD } as OpenPrView;
type Execute = NonNullable<NonNullable<Parameters<typeof buildBaseReproductionProbe>[4]>["execute"]>;

function probeWith(t: TestContext, answers: ReadonlyArray<"pass" | "fail" | "no-match" | Error>, merge = false) {
  const root = ownedFixtureDir(t, "probe-twice").dir;
  let runs = 0;
  const execute: Execute = async () => {
    const answer = answers[runs++]!;
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const probe = buildBaseReproductionProbe({ root } as Config, join(root, "repo"), join(root, "ledger.ndjson"), () => {}, {
    git: async () => {}, treeGit: async () => {}, link: () => "linked", readFile: async () => "contents", readLedger: () => [],
    execute, timeout: () => 60_000, clock: fixedClock(0), merge });
  return { probe: () => probe(PR, [FILE], MAIN), runs: () => runs };
}

test("a test file that fails once on main and passes when it runs again counts as passing", async (t) => {
  const h = probeWith(t, ["fail", "pass"]);
  const files = await h.probe();
  assert.equal(h.runs(), 2);
  assert.deepEqual([...files], [{ file: FILE, outcome: "passes", duration_ms: 0, cached: false, reason: BASE_PROBE_FAILED_ONCE }]);
  assert.equal(decideBaseReproduction([FILE], files), "clear");
});

// W1-T19730: a trial merge holds the pull request's own diff, so one failure there is evidence the pull request broke it.
test("the refresh guard refuses a trial merge that fails once and would pass on retry", async (t) => {
  const h = probeWith(t, ["fail", "pass"], true);
  const clearance = await assessRefreshClearance({ failingTestFiles: [FILE], priorRefresh: false, ownReach: ["src/lib/example.ts"],
    reach: { counted: ["src/lib/other.ts"], complete: true } }, h.probe);
  assert.deepEqual([clearance.refresh, clearance.evidence, clearance.mergedVerdict], [false, "merged-probe", "reproduced"]);
  assert.deepEqual(clearance.mergedFiles, [{ file: FILE, outcome: "fails", duration_ms: 0, cached: false }]);
  assert.equal(h.runs(), 1, "the merged tree is not run again");
});

test("a clear answer that took two runs still stands when main moves", async (t) => {
  const files = [...await probeWith(t, ["fail", "pass"]).probe()];
  const row = { step: "sweep.base_reproduction", pr_number: PR.prNumber, head_sha: HEAD, main_sha: MAIN, files, verdict: "clear" };
  assert.equal(standingClearProbe([row], PR, [FILE])?.verdict, "clear");
});

test("a test file that fails twice on main is main's own red, and is not run a third time", async (t) => {
  const h = probeWith(t, ["fail", "fail"]);
  const files = await h.probe();
  assert.equal(h.runs(), 2);
  assert.deepEqual([...files], [{ file: FILE, outcome: "fails", duration_ms: 0, cached: false }]);
  assert.equal(decideBaseReproduction([FILE], files), "reproduced");
});

test("a second run on main that gives no answer leaves the first failure standing", async (t) => {
  const threw = await probeWith(t, ["fail", new Error("runner went away")]).probe();
  assert.deepEqual([...threw], [{ file: FILE, outcome: "fails", duration_ms: 0, cached: false,
    reason: "its second run gave no answer: Error: runner went away" }]);
  const unmatched = await probeWith(t, ["fail", "no-match"]).probe();
  assert.equal(unmatched[0]?.outcome, "fails");
});

test("a test file that passes on main is run once", async (t) => {
  const h = probeWith(t, ["pass"]);
  assert.equal((await h.probe())[0]?.outcome, "passes");
  assert.equal(h.runs(), 1);
});

test("the real runner runs a one-off failure on main again, in the same tree", async (t) => {
  const { dir: root } = ownedFixtureDir(t, "probe-twice-real");
  const repo = gitRepo({ scope: t, seedCommit: false, kind: "probe-twice-real" });
  mkdirSync(join(repo.dir, "test", "setup"), { recursive: true });
  for (const file of ["package.json", "package-lock.json"]) writeFileSync(join(repo.dir, file), readFileSync(join(REPO_ROOT, file)));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(repo.dir, "node_modules"), "dir");
  writeFileSync(join(repo.dir, "test/setup/tmp-hygiene.ts"), "export {};\n");
  // Fails until the file it writes in the probed tree exists, so only its first run fails.
  writeFileSync(join(repo.dir, "test/once.test.ts"), `import test from "node:test"; import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
test("once", () => { const ran = existsSync("ran-once"); writeFileSync("ran-once", ""); assert.equal(ran, true); });\n`);
  repo.git("add", "package.json", "package-lock.json", "test");
  repo.git("commit", "-m", "fixture");
  const sha = repo.git("rev-parse", "HEAD").trim();
  const probe = buildBaseReproductionProbe({ root } as Config, repo.dir, join(root, "ledger.ndjson"), () => {});
  const files = await probe(PR, ["test/once.test.ts"], sha);
  assert.deepEqual(files.map(({ outcome, reason }) => ({ outcome, reason })), [{ outcome: "passes", reason: BASE_PROBE_FAILED_ONCE }]);
});
