import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { daemonCommand } from "#src/cli/commands/daemon.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { daemonCommandHost } from "#test/helpers/run-task-test.js";

test("W1-T10737: a held boot names the head it loaded", async (t) => {
  const actualHead = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  for (const loadedCodeSha of ["b".repeat(40), undefined]) {
    const { dir: root } = ownedFixtureDir(t, "w1-t10737-held-boot");
    mkdirSync(join(root, "state"));
    const plan = join(root, "tasks.yaml");
    writeFileSync(plan, "[]\n");
    let bootCalls = 0;
    let loopCalls = 0;
    const code = await daemonCommand(["--allow-self-target", "--plan", plan, "--max", "0"], {
      config: { root, claudeBin: "/bin/true" }, repoRoot: REPO_ROOT, loadedCodeSha,
      daemonBoot: () => { bootCalls++; return undefined as never; },
      checkStop: () => undefined, checkPause: () => "operator PAUSE across a recycle",
      runDaemon: async () => {
        loopCalls++;
        return { attempted: [], merged: [], stopReason: "stopped", costUsd: 0, ticks: 0 };
      },
    }, daemonCommandHost());
    assert.equal(code, 0);
    assert.equal(loopCalls, 1, "positive control: the held daemon reaches its loop");
    assert.equal(bootCalls, 0, "daemonBoot assertions stay held");
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
      .map((line) => JSON.parse(line));
    const held = rows.find((row) => row.step === "daemon.boot_held");
    assert.ok(held);
    assert.equal(held.head_sha, loadedCodeSha ?? actualHead, "record the pinned loaded code, including the production git reader");
    assert.equal(held.control, "PAUSE");
    assert.equal(rows.some((row) => row.step === "daemon.boot"), false);
  }
});
