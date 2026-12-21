import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-hand-cpu-weight-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const units = join(root, "units");
  const cgroups = join(root, "cgroup");
  const systemWeight = join(cgroups, "system.slice/cpu.weight");
  const meminfo = join(root, "meminfo");
  const launcher = join(root, "rmd-relaunch.sh");
  const bin = join(root, "bin");
  mkdirSync(join(cgroups, "system.slice"), { recursive: true });
  writeFileSync(meminfo, "MemTotal: 16371996 kB\n");

  const run = (mode: "--install" | "--check", requestedWeight = "") =>
    spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), mode], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        ...process.env,
        RMD_UNIT_DIR: units,
        RMD_BIN_DIR: bin,
        RMD_LAUNCHER_PATH: launcher,
        RMD_REVIVAL_LOG: join(root, "revivals.log"),
        RMD_STATE_DIR: join(root, "state"),
        RMD_SERVICE_UID: "1000",
        RMD_NODE_MAX_OLD_SPACE_MB: "8192",
        RMD_CLEANUP_PATH: "",
        RMD_FLEET_CRON: "0",
        RMD_NODESOURCE_PATH: join(root, "absent-nodesource"),
        RMD_SYSTEMCTL_CMD: "",
        RMD_MEMINFO_PATH: meminfo,
        RMD_CGROUP_ROOT: cgroups,
        RMD_SESSION_CPU_WEIGHT: requestedWeight,
      },
    });
  const install = (requestedWeight?: string) => {
    const result = run("--install", requestedWeight);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  const sessionDropin = join(units, "user.slice.d/50-rmd-cap.conf");
  const readSessionDropin = () => readFileSync(sessionDropin, "utf8");
  const readFleet = () => [join(units, "rmd-fleet.service"), launcher, join(bin, "rmd-resource-policy")]
    .map((path) => readFileSync(path, "utf8"));
  return { install, run, readSessionDropin, readFleet, sessionDropin, systemWeight };
}

test("W1-T13355 criterion 1: the ssh session slice stays below the fleet branch", (t) => {
  const fx = fixture(t);
  fx.install();
  // W1-T13977 criterion 2: user.slice carries the weight derived from the baseline 30, not the baseline itself.
  assert.match(fx.readSessionDropin(), /^CPUWeight=15$/m);
  const fleet = fx.readFleet();

  writeFileSync(fx.systemWeight, "100\n");
  fx.install("100");
  assert.match(fx.readSessionDropin(), /^CPUWeight=39$/m);
  assert.deepEqual(fx.readFleet(), fleet);
  assert.equal(readFileSync(fx.systemWeight, "utf8"), "100\n");
  assert.equal(fx.run("--check", "100").status, 0);
});

test("W1-T13355 criterion 2: the guide gives the session weight and host checks", () => {
  const guide = readFileSync(join(REPO_ROOT, "docs/operator-guide.md"), "utf8");
  assert.ok(guide.includes("`CPUWeight=30` on `user.slice`"), "the guide should name the default and slice");
  assert.ok(guide.includes("systemctl show user.slice -p CPUWeight --value"));
  assert.ok(guide.includes("cat /sys/fs/cgroup/{user,system}.slice/cpu.weight"));
  assert.ok(guide.includes("hand build yields to the fleet"));
});

test("W1-T13355 criterion 3: session CPU policy uses only a relative weight", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.systemWeight, "20\n");
  fx.install();
  const directives = fx.readSessionDropin().split("\n").filter((line) => line && !line.startsWith("#"));
  assert.deepEqual(directives, ["[Slice]", "CPUWeight=8"]);
});

test("the installer reports when no lower numeric weight is available", (t) => {
  const fx = fixture(t);
  writeFileSync(fx.systemWeight, "1\n");
  const result = fx.run("--install");
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.match(result.stderr, /system\.slice cpu\.weight=1 leaves no lower numeric session weight/);
  assert.equal(existsSync(fx.sessionDropin), false);
});
