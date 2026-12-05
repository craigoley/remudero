import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse } from "yaml";
// @ts-expect-error the rule-suite runner is an executable JavaScript module
import { main, ruleShardPlan, runRuleSuitesConcurrently } from "#scripts/list-rule-suites.mjs";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { repoSnapshot } from "#test/helpers/repo-snapshot.js";

const suiteFiles = ["test/light.test.ts", "test/big.test.ts", "test/middle.test.ts", "test/fresh.test.ts"];
const manifest = { files: { "test/light.test.ts": 2, "test/old/big.test.ts": 9, "test/middle.test.ts": 6 } };

test("W1-T9878: rule suites are assigned to shards by measured duration", () => {
  // The moved big suite retains its unique basename history. The new suite weighs the median (6).
  const { shards } = ruleShardPlan(suiteFiles, manifest, [12]);
  assert.deepEqual(shards, [["test/big.test.ts", "test/light.test.ts"], ["test/fresh.test.ts", "test/middle.test.ts"]]);
});

test("W1-T9878: the shard count is derived from the measured target wall time", () => {
  const short = ruleShardPlan(suiteFiles, manifest, [15, 6, 8]);
  assert.equal(short.targetMs, 8);
  assert.equal(short.shards.length, 3);
  const long = ruleShardPlan(suiteFiles, manifest, [15, 9, 12]);
  assert.equal(long.targetMs, 12);
  assert.equal(long.shards.length, 2);
  assert.throws(() => ruleShardPlan(suiteFiles, manifest, [0, NaN]), /no valid hosted wall-time/);
});

test("the CLI runs a complete partition and refuses invalid shard coordinates", async (t) => {
  const liveCount = spawnSync(process.execPath, ["--import", "tsx", "scripts/list-rule-suites.mjs", "--shard-count"], {
    cwd: REPO_ROOT, encoding: "utf8",
  });
  assert.equal(liveCount.status, 0, liveCount.stderr);
  assert.match(liveCount.stdout.trim(), /^[1-9]\d*$/);

  const previousCache = process.env.RMD_RULE_REPO_SNAPSHOT;
  process.env.RMD_RULE_REPO_SNAPSHOT = tempDir(t);
  t.after(() => {
    if (previousCache === undefined) delete process.env.RMD_RULE_REPO_SNAPSHOT;
    else process.env.RMD_RULE_REPO_SNAPSHOT = previousCache;
  });
  let count = 0;
  const log = t.mock.method(console, "log", (value: unknown) => { if (typeof value === "number") count = value; });
  const errorLog = t.mock.method(console, "error", () => {});
  const population = ["test/alpha.test.ts", "test/big.test.ts", "test/fresh.test.ts", "test/middle.test.ts"];
  const timings = { files: { ...manifest.files, "test/alpha.test.ts": 2 } };
  const plan = { suites: population, ...ruleShardPlan(population, timings, [8]) };
  const cli = (args: string[], run?: unknown, runConcurrently?: unknown) =>
    main(args, run, 2, runConcurrently, undefined, false, { loadShardPlan: () => plan });
  assert.equal(cli(["--shard-count"]), 0);
  assert.equal(count, 3);
  const shards: string[][] = [];
  for (let index = 1; index <= count; index++) {
    const status = await cli(["--run", "--shard", `${index}/${count}`], undefined,
      (_root: string, { suites }: { suites: string[] }) => { shards.push(suites); return 0; });
    assert.equal(status, 0);
  }
  assert.deepEqual(shards.flat().sort(), population);
  const expectedOrder = ["test/big.test.ts", "test/middle.test.ts", "test/alpha.test.ts", "test/fresh.test.ts"];
  assert.notDeepEqual(expectedOrder.slice(0, count), shards.map(shard => shard[0]), "the first wave does not front-load the heaviest suites");
  const started: string[] = [];
  const failed = population.filter((_, index) => index === 0 || index === population.length - 1);
  assert.equal(await cli(["--run", "--shard", "all"], undefined,
    (_root: string, options: { concurrency: number; suites: string[]; runOrder: string[] }) => {
      assert.equal(options.concurrency, 2);
      assert.deepEqual(options.runOrder, expectedOrder);
      assert.deepEqual(options.runOrder.slice().sort(), options.suites.slice().sort());
      return runRuleSuitesConcurrently(REPO_ROOT, { ...options, run: async (suite: string) => {
        started.push(suite);
        return { status: failed.includes(suite) ? 1 : 0 };
      } });
    }), 1);
  assert.deepEqual(started, expectedOrder);
  assert.deepEqual(started.slice().sort(), population.slice().sort());
  assert.deepEqual(errorLog.mock.calls.at(-1)?.arguments, [`rule-checks: failed suites: ${failed.join(" ")}`]);
  const serialAll: string[] = [];
  assert.equal(cli(["--run", "--shard", "all"], (_file: string, args: string[]) => {
    serialAll.push(args.at(-1)!);
    return { status: 0 };
  }), 0);
  assert.deepEqual(serialAll, expectedOrder);
  assert.equal(cli(["--run", "--shard", "missing"]), 2);
  assert.equal(cli(["--run", "--shard", `${count + 1}/${count}`]), 2);
  const suiteRuns: string[] = [];
  assert.equal(cli(["--run", "--shard", `1/${count}`], (_file: string, args: string[]) => {
    suiteRuns.push(args.at(-1)!);
    return { status: 0 };
  }), 0);
  assert.deepEqual(suiteRuns, shards[0]);
  assert.ok(log.mock.callCount() > 1);
});

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-rule-shards-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t: TestContext) {
  const cache = join(tempDir(t), "snapshot");
  const { dir: root, git } = gitRepo({ scope: t, seedCommit: false, kind: "rule-shards-tree" });
  writeFileSync(join(root, "first"), "one");
  git("add", "first");
  git("commit", "-qm", "Initial tree");
  return { root, cache, git };
}

test("W1-T9878: the repo snapshot is reused for one tree sha and rebuilt for another", (t) => {
  const { root, cache, git } = fixture(t);
  const firstKey = git("rev-parse", "HEAD^{tree}").trim() + ".json";
  assert.deepEqual(repoSnapshot(root, cache).trackedFiles, ["first"]);
  const firstInode = statSync(join(cache, firstKey)).ino;
  assert.equal(repoSnapshot(root, cache).read("first"), "one");
  assert.equal(statSync(join(cache, firstKey)).ino, firstInode, "reuse the existing index file");
  writeFileSync(join(root, "second"), "two");
  git("add", "second");
  git("commit", "-qm", "New tree");
  assert.deepEqual(repoSnapshot(root, cache).trackedFiles, ["first", "second"]);
  assert.deepEqual(readdirSync(cache).sort(), [firstKey, git("rev-parse", "HEAD^{tree}").trim() + ".json"].sort());
});

test("W1-T9878: a dirty worktree bypasses the snapshot cache", (t) => {
  const { root, cache, git } = fixture(t);
  assert.equal(repoSnapshot(root, cache).read("first"), "one");
  const prepared = readdirSync(cache);
  writeFileSync(join(root, "first"), "changed");
  writeFileSync(join(root, "second"), "staged only");
  git("add", "second");
  const snapshot = repoSnapshot(root, cache);
  assert.deepEqual(snapshot.trackedFiles, ["first", "second"]);
  assert.equal(snapshot.read("first"), "changed");
  assert.deepEqual(readdirSync(cache), prepared);
});

test("the required rule step runs the shared shard pool and retains its failing verdict", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "node"), `#!/usr/bin/env bash
[[ "$*" == "--import tsx scripts/list-rule-suites.mjs --run --shard all" ]] || exit 98
[[ "$RMD_RULE_REPO_SNAPSHOT" == "$RUNNER_TEMP/rule-repo-snapshot" ]] || exit 99
echo 'rule-checks: failed suites: test/bad.test.ts'
exit 1
`, { mode: 0o755 });
  const workflow = parse(readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8"));
  const ruleStep = workflow.jobs.commitlint.steps.find((step: { id?: string }) => step.id === "rule-checks");
  const run = spawnSync("bash", ["-e", "-c", ruleStep.run], {
    cwd: REPO_ROOT,
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RUNNER_TEMP: dir },
    encoding: "utf8",
  });
  assert.equal(run.status, 1, run.stderr);
  const log = readFileSync(join(dir, "gate-reports/rule-checks.log"), "utf8");
  assert.match(log, /^rule-checks: failed suites: test\/bad\.test\.ts$/m);
});
