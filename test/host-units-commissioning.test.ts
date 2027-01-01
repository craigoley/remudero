import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

function commissioning(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}commissioning-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const units = join(root, "units"), launcher = join(root, "launcher"), stubs = join(root, "stubs");
  mkdirSync(stubs);
  const forbidden = join(root, "forbidden");
  for (const name of ["systemctl", "apt-get", "apt-mark", "crontab", "docker", "git"]) {
    const path = join(stubs, name);
    writeFileSync(path, `#!/bin/sh\necho '${name}' >> '${forbidden}'\nexit 99\n`);
    chmodSync(path, 0o755);
  }
  const env = {
    ...process.env, PATH: `${stubs}:${process.env.PATH}`,
    RMD_STATE_DIR: join(root, "state-root"), RMD_UNIT_DIR: units,
    RMD_BIN_DIR: join(root, "bin"), RMD_LAUNCHER_PATH: launcher,
    RMD_REVIVAL_LOG: join(root, "revivals"), RMD_NODE_MAX_OLD_SPACE_MB: "8192",
    RMD_SERVICE_USER: "commissioning-fixture", RMD_SERVICE_UID: "42424",
    RMD_CGROUP_ROOT: join(root, "cgroup"), RMD_ENGINE_BOOTSTRAP: "1",
    RMD_CLEANUP_PATH: join(root, "cleanup"), RMD_FLEET_CRON: "1",
    RMD_FLEET_INSTALL_DIR: join(root, "install"), RMD_SYSTEMCTL_CMD: join(stubs, "systemctl"),
  };
  const run = (mode: string, extra: Record<string, string> = {}, args: string[] = []) => {
    const result = spawnSync("bash", [join(REPO_ROOT, "deploy/install-host-units.sh"), mode, ...args], {
      cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000, env: { ...env, ...extra },
    });
    assert.ifError(result.error);
    return result;
  };
  return { root, units, launcher, forbidden, run };
}

type Artifact = { path: string; mode: number; mtime: number; value: string | null };

function snapshot(root: string): Artifact[] {
  return readdirSync(root).sort().flatMap((name): Artifact[] => {
    const path = join(root, name), stat = lstatSync(path);
    return [{ path, mode: stat.mode, mtime: stat.mtimeMs,
      value: stat.isSymbolicLink() ? readlinkSync(path) : stat.isFile() ? readFileSync(path, "utf8") : null },
    ...(stat.isDirectory() ? snapshot(path) : [])];
  });
}

test("test/host-units-commissioning.test.ts: verify reports missing units and writes nothing", (t) => {
  const f = commissioning(t), before = snapshot(f.root);
  const result = f.run("--verify", {}, ["--selected-registry-shadow", join(f.root, "shadow")]);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, /MISSING .*rmd-fleet-watchdog\.timer/);
  assert.match(result.stdout, /MISSING .*rmd-fleet-watchdog\.service/);
  assert.match(result.stdout, /MOUNTED-SOURCE restart.*no image change/);
  assert.match(result.stdout, /BAKED-IMAGE recycle.*recycle-container\.sh.*VERIFIED.*origin\/main fetched.*baked sha known and differing.*baked paths actually changed/);
  assert.match(result.stdout, /BAKED-IMAGE unverified: no action/);
  assert.deepEqual(snapshot(f.root), before);
  assert.equal(existsSync(f.forbidden), false);
});

test("test/host-units-commissioning.test.ts: verify stays read-only beside other mode flags", (t) => {
  const f = commissioning(t), before = snapshot(f.root);
  for (const mode of ["--install", "--install-missing", "--check"]) {
    for (const args of [["--verify", mode], [mode, "--verify"]]) {
      const result = f.run(args[0], {}, args.slice(1));
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stdout, /MISSING .*rmd-fleet-watchdog\.timer/);
      assert.deepEqual(snapshot(f.root), before);
    }
  }
});

test("test/host-units-commissioning.test.ts: additive install and verify agree without touching existing files", (t) => {
  const f = commissioning(t);
  const added = f.run("--install-missing");
  assert.equal(added.status, 0, added.stderr);
  assert.match(added.stdout, /INSTALLED .*rmd-fleet-watchdog\.timer \(added\)/);
  assert.equal(lstatSync(f.launcher).mode & 0o777, 0o755);
  assert.equal(lstatSync(join(f.units, "rmd-fleet-watchdog.timer")).mode & 0o777, 0o644);
  const before = snapshot(f.root);
  const verified = f.run("--verify");
  assert.equal(verified.status, 0, verified.stderr);
  assert.match(verified.stdout, /INSTALLED .*rmd-fleet-watchdog\.timer/);
  assert.doesNotMatch(verified.stdout, /MISSING|DIFFERS-FROM-RENDER/);
  assert.deepEqual(snapshot(f.root), before);
  assert.equal(f.run("--install-missing").status, 0);
  assert.deepEqual(snapshot(f.root), before);
  assert.equal(existsSync(f.forbidden), false);
});

test("test/host-units-commissioning.test.ts: the operator overlay supplies commissioning names and heap", (t) => {
  const f = commissioning(t), registry = join(f.root, "instances.yaml");
  const record = {
    repo: "remudero", state_dir: join(f.root, "state-root"), container_name: "remudero-daemon",
    service_user: "commissioning-fixture", image: "example.invalid/remudero:latest", max_old_space_mb: "8192",
    service_name: "rmd-fleet.service", watchdog_service_name: "rmd-fleet-watchdog.service",
    watchdog_timer_name: "rmd-fleet-watchdog.timer", launcher_path: f.launcher,
    revival_log: join(f.root, "revivals"), gh_app_id: "1", gh_app_installation_id: "2",
    gh_app_private_key_path: "/run/remudero/key.pem", claude_dir: join(f.root, "claude"),
    codex_dir: join(f.root, "codex"), container_config_dir: join(f.root, "config"), primary: "true",
  };
  writeFileSync(registry, `instances:\n  core:\n${Object.entries(record).map(([key, value]) => `    ${key}: ${value}\n`).join("")}`);
  const env = { RMD_INSTANCE_REGISTRY: registry, RMD_NODE_MAX_OLD_SPACE_MB: "" }, args = ["--instance", "core"];
  const before = snapshot(f.root);
  assert.equal(f.run("--verify", env, args).status, 1);
  assert.deepEqual(snapshot(f.root), before);
  const added = f.run("--install-missing", env, args);
  assert.equal(added.status, 0, added.stderr);
  assert.match(readFileSync(f.launcher, "utf8"), /--max-old-space-size=8192/);
  const installed = snapshot(f.root);
  assert.equal(f.run("--verify", env, args).status, 0);
  assert.deepEqual(snapshot(f.root), installed);
  assert.equal(existsSync(record.state_dir), false, "commissioning does not bootstrap the instance");
  assert.equal(existsSync(record.claude_dir), false, "commissioning does not provision mount sources");
  assert.equal(existsSync(f.forbidden), false);
});

test("test/host-units-commissioning.test.ts: stronger mounts, ordering, persistence and heap survive both install modes", (t) => {
  const f = commissioning(t);
  assert.equal(f.run("--install-missing").status, 0);
  const fleet = join(f.units, "rmd-fleet.service"), timer = join(f.units, "rmd-fleet-watchdog.timer");
  writeFileSync(fleet, readFileSync(fleet, "utf8")
    .replace("After=docker.service", "After=remote-fs.target docker.service")
    .replace("RequiresMountsFor=", "RequiresMountsFor=/srv/archive "));
  writeFileSync(timer, readFileSync(timer, "utf8").replace("[Timer]", "[Timer]\nPersistent=true"));
  const missing = join(f.units, "rmd-session-reaper.timer");
  rmSync(missing);
  const before = snapshot(f.root);
  const extra = { RMD_NODE_MAX_OLD_SPACE_MB: "4096" };
  const verified = f.run("--verify", extra);
  assert.equal(verified.status, 1);
  assert.match(verified.stdout, /DIFFERS-FROM-RENDER .*rmd-fleet\.service/);
  assert.match(verified.stdout, /\[Unit\]:RequiresMountsFor=\/srv\/archive/);
  assert.match(verified.stdout, /\[Unit\]:After=remote-fs.target/);
  assert.match(verified.stdout, /STRONGER .*rmd-fleet-watchdog\.timer: \[Timer\]:Persistent=true/);
  assert.match(verified.stdout, /STRONGER .*launcher: heap ceiling 8192 MiB \(render 4096\)/);
  assert.deepEqual(snapshot(f.root), before);
  const ordinary = f.run("--install", extra);
  assert.equal(ordinary.status, 2, ordinary.stderr);
  assert.match(ordinary.stderr, /STRONGER .*REFUSING overwrite/);
  assert.deepEqual(snapshot(f.root), before, "refusal precedes any convergence writes");
  const additive = f.run("--install-missing", extra);
  assert.equal(additive.status, 1, additive.stderr);
  assert.match(additive.stdout, /INSTALLED .*rmd-session-reaper\.timer \(added\)/);
  rmSync(missing);
  assert.deepEqual(snapshot(f.root).filter((entry) => entry.path !== f.units),
    before.filter((entry) => entry.path !== f.units), "only the absent unit was added");
  assert.equal(existsSync(f.forbidden), false);
});

test("test/host-units-commissioning.test.ts: differing files and dangling symlinks are preserved", (t) => {
  const f = commissioning(t);
  assert.equal(f.run("--install-missing").status, 0);
  const timer = join(f.units, "rmd-fleet-watchdog.timer");
  writeFileSync(timer, readFileSync(timer, "utf8").replace("OnBootSec=5min", "OnBootSec=9min"));
  rmSync(f.launcher);
  symlinkSync(join(f.root, "absent-launcher"), f.launcher);
  const before = snapshot(f.root);
  for (const mode of ["--verify", "--install-missing"]) {
    const result = f.run(mode);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stdout, /DIFFERS-FROM-RENDER .*rmd-fleet-watchdog\.timer/);
    assert.match(result.stdout, /DIFFERS-FROM-RENDER .*launcher \(unreadable or not a regular file/);
    assert.deepEqual(snapshot(f.root), before);
  }
});

test("test/host-units-commissioning.test.ts: comment differences are installed and timer false is not stronger", (t) => {
  const f = commissioning(t);
  assert.equal(f.run("--install-missing").status, 0);
  const fleet = join(f.units, "rmd-fleet.service"), timer = join(f.units, "rmd-fleet-watchdog.timer");
  writeFileSync(fleet, `# operator documentation\n${readFileSync(fleet, "utf8")}\n`);
  assert.equal(f.run("--verify").status, 0);
  writeFileSync(timer, readFileSync(timer, "utf8").replace("[Timer]", "[Timer]\nPersistent=false"));
  const result = f.run("--verify");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /DIFFERS-FROM-RENDER .*rmd-fleet-watchdog\.timer/);
  assert.doesNotMatch(result.stdout, /STRONGER/);
});
