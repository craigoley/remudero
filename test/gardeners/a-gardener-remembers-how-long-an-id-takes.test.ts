// W1-T20239: each gardener runs in a process of its own, so a limit learned in memory was lost with every run, and a
// reservation that hit its limit left nothing behind. Every process started from the poll cadence again and lost its filing
// again. The durations are now kept in the instance's state directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { GardenMintBudget, gardenMintDurationsPath, GardenMintTimedOutError } from "#src/lib/gardener.js";
import { LoopBoundedChildTimeout } from "#src/lib/loop-bounded-child.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { ciLearningTaskIdMinter } from "#test/helpers/run-task-test.js";

const POLL_MS = 60_000;
const recorded = (stateDir: string) => (JSON.parse(readFileSync(gardenMintDurationsPath(stateDir), "utf8")) as { durations: Array<{ ms: number; timed_out?: true }> }).durations;

/** A gardener's minter in `stateDir` whose reservation child takes `ms` or, with `expires`, is stopped at its limit. */
function gardener(root: string, stateDir: string) {
  let now = 0;
  const limits: number[] = [];
  let next = { ms: 0, expires: false };
  const mint = ciLearningTaskIdMinter(root, undefined, async (_file, _args, options) => {
    limits.push(options.timeout);
    now += next.expires ? options.timeout : next.ms;
    if (next.expires) throw new LoopBoundedChildTimeout("reservation", options.timeout, { signal: "SIGKILL" });
    return { stdout: JSON.stringify({ id: "W1-T9001", rows: [] }) };
  }, { clock: { now: () => now }, pollIntervalMs: () => POLL_MS, destinationStateDir: () => stateDir });
  return {
    limits,
    takes: (ms: number) => { next = { ms, expires: false }; return mint.async("fixture"); },
    expires: () => { next = { ms: 0, expires: true }; return assert.rejects(mint.async("fixture"), GardenMintTimedOutError); },
  };
}

/** The limit a process of its own gives its first reservation. */
function firstLimitOfNewProcess(root: string, stateDir: string): number {
  const script = `const { ciLearningTaskIdMinter } = await import("#test/helpers/run-task-test.js");
    const mint = ciLearningTaskIdMinter(process.argv[1], undefined, async (_file, _args, options) => {
      process.stdout.write("limit=" + options.timeout + "\\n");
      return { stdout: JSON.stringify({ id: "W1-T9002", rows: [] }) };
    }, { clock: { now: () => 0 }, pollIntervalMs: () => ${POLL_MS}, destinationStateDir: () => process.argv[2] });
    await mint.async("fixture");`;
  const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script, root, stateDir], { cwd: REPO_ROOT, encoding: "utf8" });
  return Number(/^limit=(\d+)$/m.exec(out)?.[1]);
}

test("W1-T20239 a new process starts from the durations earlier ones recorded", async (t: TestContext) => {
  const { dir } = ownedFixtureDir(t, "mint-durations");
  const stateDir = join(dir, "state");
  const first = gardener(join(dir, "first"), stateDir);
  await first.takes(50_000);
  assert.deepEqual(first.limits, [POLL_MS], "nothing was recorded yet");
  assert.equal(firstLimitOfNewProcess(dir, stateDir), 150_000);

  // Two gardeners at once: each adds to what the other wrote.
  const second = gardener(join(dir, "second"), stateDir);
  await first.takes(20_000);
  await second.takes(30_000);
  assert.deepEqual(recorded(stateDir).map(({ ms }) => ms), [50_000, 20_000, 30_000]);

  for (let i = 0; i < 40; i++) await second.takes(1_000 + i);
  assert.equal(recorded(stateDir).length, 32);
  assert.equal(new GardenMintBudget(() => POLL_MS, gardenMintDurationsPath(stateDir)).boundMs(), POLL_MS,
    "quick reservations never give a new process less time than it had before the record existed");
});

test("W1-T20239 a reservation that hit its limit raises the next limit", async (t: TestContext) => {
  const { dir } = ownedFixtureDir(t, "mint-timeouts");
  const stateDir = join(dir, "state");
  await gardener(join(dir, "first"), stateDir).expires();
  assert.deepEqual(recorded(stateDir), [{ ms: POLL_MS, timed_out: true }]);
  const second = gardener(join(dir, "second"), stateDir);
  await second.takes(90_000);
  assert.deepEqual(second.limits, [3 * POLL_MS]);

  // A full window of quick reservations hides one slow call from the p95, but not from the next limit.
  const busy = join(dir, "busy");
  const quick = gardener(join(dir, "quick"), busy);
  for (let i = 0; i < 32; i++) await quick.takes(1_000);
  await quick.expires();
  await quick.takes(5_000);
  assert.deepEqual(quick.limits.slice(-2), [POLL_MS, 3 * POLL_MS]);

  // The command line reserves in its own process, and its limit counts the same way.
  const cli = join(dir, "cli");
  const { clone, origin } = originWithClone(join(dir, "slow"), { seed: { "plan/tasks.yaml": "[]\n" } });
  t.after(() => origin.cleanup());
  let now = 0;
  const mint = ciLearningTaskIdMinter(clone.dir, undefined, undefined, { clock: { now: () => (now += POLL_MS) }, pollIntervalMs: () => POLL_MS, destinationSnapshot: null, destinationStateDir: () => cli });
  assert.throws(() => mint("fixture"), GardenMintTimedOutError);
  assert.equal(recorded(cli).length, 1);
  assert.equal(recorded(cli)[0]!.timed_out, true);
});

test("W1-T20239 a missing or damaged record falls back to the poll cadence", async (t: TestContext) => {
  const { dir } = ownedFixtureDir(t, "mint-damaged");
  const damaged = [undefined, "", "{ torn", "null", "[]", "{}", '{"durations":{}}', '{"durations":["7"]}', '{"durations":[{"ms":-1}]}', '{"durations":[null]}'];
  for (const [i, text] of damaged.entries()) {
    const stateDir = join(dir, `state-${i}`);
    mkdirSync(stateDir);
    if (text !== undefined) writeFileSync(gardenMintDurationsPath(stateDir), text);
    const g = gardener(join(dir, `root-${i}`), stateDir);
    await g.takes(40_000);
    assert.deepEqual(g.limits, [POLL_MS], String(text));
    assert.deepEqual(recorded(stateDir), [{ ms: 40_000 }], "the next reservation writes the record anew");
  }

  // A state directory that can't be written keeps the id, and this process still learns.
  const blocked = join(dir, "blocked");
  writeFileSync(blocked, "a file where the directory belongs");
  const g = gardener(join(dir, "unwritable"), blocked);
  assert.equal(await g.takes(40_000), "W1-T9001");
  assert.equal(await g.takes(0), "W1-T9001");
  assert.deepEqual(g.limits, [POLL_MS, 120_000]);
});

test("W1-T20239 a reservation that hits its limit releases no id", (t: TestContext) => {
  const { dir } = ownedFixtureDir(t, "mint-kept");
  const { clone, origin } = originWithClone(join(dir, "public"), { seed: { "plan/tasks.yaml": "[]\n" } });
  t.after(() => origin.cleanup());
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const held = () => origin.git("for-each-ref", "--format=%(refname)", "refs/rmd-id");
  assert.equal(held(), "");
  const rows: string[] = [];
  // The limit passes once the id is held on the origin.
  const mint = ciLearningTaskIdMinter(clone.dir, (step) => void rows.push(step), undefined, {
    budget: new GardenMintBudget(() => POLL_MS), clock: { now: () => (held() === "" ? 0 : POLL_MS) }, destinationSnapshot: null, destinationStateDir: () => join(dir, "state"),
  });
  assert.throws(() => mint("fixture"), GardenMintTimedOutError);
  assert.match(held(), /^refs\/rmd-id\//);
  assert.deepEqual(rows.filter((step) => /releas/.test(step)), []);
});
