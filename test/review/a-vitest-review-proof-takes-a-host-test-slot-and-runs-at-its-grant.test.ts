import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { asyncProofSpawnerWith, parseWhitelistedProof, pinnedVitestCli, proofChildCommand } from "#src/lib/review.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const grant = {
  outcome: "acquired" as const, concurrency: 3, waitedMs: 0, note: "fixture grant",
  refresh() {}, release() {},
};
const admitCpu = async () => ({ release() {} });

function proofSlotPool(t: TestContext) {
  const { dir } = ownedFixtureDir(t, "vitest-proof-slot");
  const slots = join(dir, "slots");
  mkdirSync(slots);
  const env = { RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1", RMD_TEST_SLOT_PARENT: undefined };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return { dir, slotRecord: join(slots, "slot-1.json") };
}

test("W1-T15014 criterion 1: both Vitest proof forms take a host slot and use its grant", async (t) => {
  const { dir, slotRecord, cli } = runnerFixture(t);
  const target = { owner: "craigoley", repo: "wreckterra" };
  const spawn = asyncProofSpawnerWith(admitCpu);
  for (const criterion of ["unit test: tests/sample.test.ts", "unit test: a sample title"]) {
    const proof = parseWhitelistedProof(criterion, target);
    assert.equal(proof?.runner, "vitest");
    const args = [cli, ...proof.args.slice(1)];
    const launch = proofChildCommand(proof.command, args, undefined, undefined, grant);
    assert.deepEqual(launch, { file: proof.command, args: [...args, "--maxWorkers=3"] });
    assert.equal(await spawn(proof.command, args, dir, 5_000), "proof finished\n");
    assert.equal(existsSync(slotRecord), false);
  }
});

test("W1-T15014 criterion 2: a Node proof keeps the baseline command and takes no slot", (t) => {
  const { slotRecord } = proofSlotPool(t);
  const proof = parseWhitelistedProof("unit test: test/sample.test.ts");
  assert.ok(proof);
  const launch = proofChildCommand(proof.command, proof.args, { cores: 8, load1: 0 }, () => false);
  assert.deepEqual(launch, {
    file: "node",
    args: ["--test", "--test-concurrency=6", "--test-reporter=tap", "--import", "tsx", "--import",
      "./test/setup/tmp-hygiene.ts", "test/sample.test.ts"],
    priority: "none",
  });
  assert.equal(existsSync(slotRecord), false);
});

function runnerFixture(t: TestContext) {
  const pool = proofSlotPool(t);
  const cli = pinnedVitestCli(pool.dir);
  mkdirSync(dirname(cli), { recursive: true });
  writeFileSync(cli, `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    const holder = JSON.parse(readFileSync(${JSON.stringify(pool.slotRecord)}, "utf8"));
    assert.equal(holder.pid, ${process.pid});
    assert.ok(process.argv.includes("--maxWorkers=" + holder.concurrency));
    if (process.argv.includes("fail")) process.exit(17);
    console.log("proof finished");
  `);
  return { ...pool, cli };
}

test("a Vitest proof reports a busy slot and gets its full child timeout after admission", async (t) => {
  const { dir, slotRecord, cli } = runnerFixture(t);
  const args = [cli, "run"];
  const stopped = new Error("fixture holder released");
  let markHolding!: () => void;
  const holding = new Promise<void>((resolve) => { markHolding = resolve; });
  let releaseBlocker!: () => void;
  const blocked = new Promise<never>((_resolve, reject) => { releaseBlocker = () => reject(stopped); });
  const blocker = asyncProofSpawnerWith(() => {
    markHolding();
    return blocked;
  });
  const settled = assert.rejects(blocker(process.execPath, args, dir, 5_000), stopped);
  await Promise.race([holding, settled.then(() => assert.fail("the fixture never took its slot"))]);
  // Release the blocker even if a regression suppresses the wait diagnostic.
  const release = setTimeout(releaseBlocker, 2_000);
  const reports: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: string) => {
    const line = String(chunk);
    reports.push(line);
    if (line.includes('"step":"test_slot.waiting"')) releaseBlocker();
    return true;
  });
  const spawn = asyncProofSpawnerWith(admitCpu);
  try {
    assert.equal(existsSync(slotRecord), true);
    assert.equal(await spawn(process.execPath, args, dir, 4_000), "proof finished\n");
    assert.match(reports.join(""), /"step":"test_slot\.waiting".*"holders":.*review-vitest-proof/);
    assert.equal(existsSync(slotRecord), false);
  } finally {
    clearTimeout(release);
    releaseBlocker();
    await settled;
  }
});

test("a Vitest review proof releases its slot after a failed child", async (t) => {
  const { dir, slotRecord, cli } = runnerFixture(t);
  const spawn = asyncProofSpawnerWith(admitCpu);
  await assert.rejects(spawn(process.execPath, [cli, "run", "fail"], dir, 5_000), { status: 17 });
  assert.equal(existsSync(slotRecord), false);
});

test("a Vitest review proof cannot build a command from a refused slot", (t) => {
  const { dir } = proofSlotPool(t);
  const args = [pinnedVitestCli(dir), "run"];
  assert.throws(() => proofChildCommand("node", args, undefined, undefined, { ...grant, executionAllowed: false }),
    /Vitest proof test slot refused/);
});
