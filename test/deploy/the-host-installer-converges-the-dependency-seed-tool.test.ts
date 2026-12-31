import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makeTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

test("W1-T10508: the host installer reports and converges a lagging dependency seed tool", (t) => {
  const root = makeTempDir("w1-t10508-installer");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"); mkdirSync(home);
  const config = join(home, ".config/remudero/dependency-seeds.json");
  mkdirSync(join(home, ".config/remudero"), { recursive: true });
  const configuration = '{"enabled":false,"root":"/preserved/account/choice"}\n';
  writeFileSync(config, configuration);
  const table = join(root, "crontab"), crontab = join(root, "fake-crontab");
  writeFileSync(crontab, `#!/bin/bash\ncase "$1" in\n-l) cat '${table}' 2>/dev/null ;;\n-) cat > '${table}' ;;\nesac\n`, { mode: 0o755 });
  const meminfo = join(root, "meminfo"); writeFileSync(meminfo, "MemTotal:       16371996 kB\n");
  const fixtureBin = join(root, "fixture-bin"); mkdirSync(fixtureBin);
  const homeLookup = join(root, "home-lookup"), unselectedHome = join(root, "unselected-home");
  writeFileSync(join(fixtureBin, "getent"), `#!/bin/sh\nprintf lookup > '${homeLookup}'\nprintf '%s:x:1000:1000::${unselectedHome}:/bin/sh\\n' "$2"\n`, { mode: 0o755 });
  const env = { ...process.env, HOME: home, RMD_DEPENDENCY_TOOL_HOME: home, RMD_SERVICE_USER: userInfo().username,
    PATH: `${fixtureBin}:${process.env.PATH}`,
    RMD_HOST_NODE_PATH: process.execPath, RMD_NODESOURCE_PATH: join(root, "nodesource.sources"),
    RMD_STATE_DIR: join(root, "state"), RMD_UNIT_DIR: join(root, "systemd"),
    RMD_BIN_DIR: join(root, "bin"), RMD_LAUNCHER_PATH: join(root, "launcher"), RMD_REVIVAL_LOG: join(root, "revivals"),
    RMD_NODE_MAX_OLD_SPACE_MB: "8192", RMD_SERVICE_UID: "42424", RMD_MEMINFO_PATH: meminfo,
    RMD_CLEANUP_PATH: join(root, "janitor/cleanup"), RMD_CLEANUP_LOG: join(root, "cleanup.log"),
    RMD_CLEANUP_LIVE_CHECKOUTS: "", RMD_CLEANUP_WORKTREE_ROOTS: "", RMD_TMP_SWEEP_PATH: join(root, "tmp-sweep"),
    RMD_TMP_SWEEP_CRON_PATH: "", RMD_CRONTAB_CMD: crontab, RMD_SYSTEMCTL_CMD: "", RMD_FLEET_CRON: "0",
    RMD_LEGACY_USER_UNIT_DIR: join(root, "legacy") };
  const run = (mode: string, override = true) => {
    const childEnv: NodeJS.ProcessEnv = { ...env };
    if (!override) delete childEnv.RMD_DEPENDENCY_TOOL_HOME;
    return spawnSync("bash", ["-c", 'umask 077; exec bash "$@"', "seed-tool-fixture", join(REPO_ROOT, "deploy/install-host-units.sh"), mode], { env: childEnv, encoding: "utf8" });
  };
  const wrapper = join(home, ".local/bin/remudero-dependencies");
  const before = run("--check");
  assert.equal(before.status, 1, before.stdout + before.stderr);
  assert.ok(before.stdout.includes(`install-host-units: MISSING ${wrapper}`), before.stdout);
  assert.equal(existsSync(join(home, ".local")), false, "check makes no tool files");
  const install = () => {
    const out = run("--install"); assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.equal(readFileSync(config, "utf8"), configuration);
  };
  install();
  const check = () => {
    const out = run("--check"); assert.equal(out.status, 0, out.stdout + out.stderr);
    assert.match(out.stdout, /install-host-units: ok      dependency seed tool [a-f0-9]{64}/);
  };
  check();
  const versions = join(home, ".local/share/remudero/dependency-seed-tools");
  const version = readdirSync(versions).find(name => /^[a-f0-9]{64}$/.test(name))!;
  assert.ok(version);
  const installed = join(versions, version, "src/lib/dependency-seeds.ts");
  const expectedPayload = readFileSync(installed);
  writeFileSync(installed, "outdated payload\n");
  let drift = run("--check");
  assert.equal(drift.status, 1, drift.stdout + drift.stderr);
  assert.match(drift.stdout, /DRIFTED dependency seed tool \(installed .* != repo [a-f0-9]{64}\)/);
  assert.equal(readFileSync(installed, "utf8"), "outdated payload\n", "check is read-only");
  const refused = run("--install");
  assert.equal(refused.status, 0, "a refused tool does not stop the units");
  assert.match(refused.stderr, /incomplete dependency tool version/);
  assert.match(refused.stderr, /WARN dependency seed tool not installed/);
  assert.equal(readFileSync(installed, "utf8"), "outdated payload\n", "an installed version is never rewritten");
  assert.equal(run("--check").status, 1, "the drift is still reported");
  writeFileSync(installed, expectedPayload); check();
  const currentWrapper = readFileSync(wrapper, "utf8"), oldVersion = "0".repeat(64);
  writeFileSync(wrapper, currentWrapper.replaceAll(version, oldVersion).replace(/^# dependency-seed-tool: .*\n/m, ""));
  drift = run("--check");
  assert.equal(drift.status, 1);
  assert.ok(drift.stdout.includes(`DRIFTED dependency seed tool (installed ${oldVersion} != repo ${version})`), drift.stdout);
  install(); check();
  writeFileSync(wrapper, `${currentWrapper}# changed wrapper bytes\n`);
  drift = run("--check");
  assert.equal(drift.status, 1);
  assert.ok(drift.stdout.includes(`DRIFTED dependency seed tool (installed ${version} != repo ${version})`), drift.stdout);
  install(); check();
  rmSync(wrapper);
  const disabled = run("--install", false);
  assert.equal(disabled.status, 0, disabled.stdout + disabled.stderr);
  assert.equal(existsSync(wrapper), false, "a temp-tree install without the explicit override never installs into a home");
  assert.equal(existsSync(homeLookup), false, "a temp-tree install never even resolves a real account home");
  assert.equal(existsSync(unselectedHome), false);
});
