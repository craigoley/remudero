import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
// @ts-ignore the executable .mjs module has no declaration file.
import { main as authorMain } from "#scripts/preflight-author.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import { runCensusSuitesViaChild } from "#scripts/census-precheck.mjs";
import { admitStaticWork, TEST_FILE_PEAK_BYTES } from "#src/lib/test-slot.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T11099 criterion 1: test/ci/gates/an-author-suite-child-waits-for-a-host-slot-instead-of-thrashing.test.ts", (t) => {
  const { dir: root } = ownedFixtureDir(t, "census-shadow-author");
  const { dir } = ownedFixtureDir(t, "census-shadow-slots");
  mkdirSync(join(root, "test"));
  writeFileSync(join(root, "test/leaf.test.ts"), "");
  writeFileSync(join(root, ".nvmrc"), process.versions.node + "\n");
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  copyFileSync(join(REPO_ROOT, "package-lock.json"), join(root, "package-lock.json"));

  const peer = admitStaticWork("peer-typecheck", { dir, memoryBytes: TEST_FILE_PEAK_BYTES, memoryHeadroom: () => 8 * TEST_FILE_PEAK_BYTES });
  const peerFiles = readdirSync(dir);
  assert.equal(peer.outcome, "admitted");
  assert.equal(peerFiles.length, 1);

  let atLaunch: { outcome: string; wouldWaitMs: number; concurrentHeavySteps: string[]; loadavg: number[] } | undefined;
  let censusLaunches = 0;
  const answer = (stdout = "", status = 0) => ({ stdout, stderr: "", status, signal: null });
  try {
    const exit = authorMain([], {
      root,
      spawn: (file: string, args: string[]) => {
        if (file !== "git") {
          assert.ok(args.includes("--skip-when-unread"), "an unconfirmed hosted contract keeps the full pass");
          censusLaunches++;
          assert.deepEqual(readdirSync(dir), peerFiles, "the shadow lease was released before the native command");
          const [diagnostics] = readdirSync(join(root, "coverage"));
          atLaunch = JSON.parse(readFileSync(join(root, "coverage", diagnostics, "progress.json"), "utf8")).censusAdmissionShadow;
          return answer("", 1);
        }
        const call = args.join(" ");
        if (call === "rev-parse --is-inside-work-tree") return answer("true\n");
        if (call.startsWith("config --local")) return answer("", 1);
        if (call === "rev-parse HEAD") return answer("a".repeat(40) + "\n");
        if (call === "rev-parse origin/main") return answer("b".repeat(40) + "\n");
        if (call === "rev-parse --is-shallow-repository") return answer("false\n");
        if (call.startsWith("diff --name-only")) return answer("src/leaf.ts\0");
        return answer();
      },
      select: () => ({ fullRun: false, suites: ["test/leaf.test.ts"], reasons: ["fixture"] }),
      testSlot: { dir, pollMs: 1_234, memoryHeadroom: () => TEST_FILE_PEAK_BYTES,
        sleep: () => assert.fail("author census must start without waiting") },
      verdictLedger: { ledger: () => ({ reason: "fixture" }) },
    });
    assert.equal(exit, 1, "the census exit still determines the verdict");
  } finally {
    peer.release();
  }

  const receipt = JSON.parse(readFileSync(join(root, "coverage/preflight-author.json"), "utf8"));
  assert.equal(censusLaunches, 1);
  assert.ok(atLaunch);
  assert.deepEqual(receipt.censusAdmissionShadow, atLaunch);
  assert.equal(atLaunch.outcome, "wait_bound_exceeded");
  assert.equal(atLaunch.wouldWaitMs, 1_234);
  assert.match(atLaunch.concurrentHeavySteps.join(" "), /peer-typecheck/);
  assert.equal(atLaunch.loadavg.length, 3);
  assert.ok(atLaunch.loadavg.every(Number.isFinite));
});

test("W1-T11099 criterion 2: each census suite child reports native elapsed time and start load", (t) => {
  const { dir: root } = ownedFixtureDir(t, "census-child-timing");
  mkdirSync(join(root, "test"));
  const file = "test/leaf.test.mjs";
  writeFileSync(join(root, file), "import test from 'node:test'; test('leaf', () => {});\n");
  const coverage = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = "";
  t.after(() => { process.env.NODE_V8_COVERAGE = coverage ?? ""; });
  const log = t.mock.method(console, "log", (_line: string) => {});
  const startLoad = 7.25;
  const failing = runCensusSuitesViaChild({ root, files: [file], load1: () => startLoad, now: () => 0 });
  assert.deepEqual(failing, []);
  const prefix = "census-precheck: suite child ";
  const lines = log.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.startsWith(prefix));
  assert.equal(lines.length, 1);
  const measurement = JSON.parse(lines[0]!.slice(prefix.length));
  assert.deepEqual(measurement.files, [file]);
  assert.equal(measurement.startLoad, startLoad);
  assert.ok(Number.isFinite(measurement.elapsedMs) && measurement.elapsedMs > 0);
});
