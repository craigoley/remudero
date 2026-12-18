import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const MANIFEST = { name: "engine-fixture", version: "1.0.0", workspaces: ["packages/*"] };
const LOCK = {
  name: "engine-fixture",
  version: "1.0.0",
  lockfileVersion: 3,
  requires: true,
  packages: {
    "": MANIFEST,
    "node_modules/dep": { resolved: "packages/dep", link: true },
    "packages/dep": { version: "1.0.0" },
  },
};

// Copied from the first-boot fixture: run the real installer from a local origin checkout.
function fixture(t: TestContext, engineBootstrap = "1", serviceUser = userInfo().username) {
  const origin = gitRepo({ bare: true, kind: "mount-origin" });
  const seed = gitRepo({ seedCommit: false, kind: "mount-seed" });
  const work = gitRepo({ kind: "mount-instance" });
  const root = realpathSync(work.dir);
  t.after(() => {
    spawnSync("chmod", ["-R", "u+w", root]);
    for (const repo of [origin, seed, work]) repo.cleanup();
  });

  const put = (rel: string, content: string) => {
    mkdirSync(dirname(join(seed.dir, rel)), { recursive: true });
    writeFileSync(join(seed.dir, rel), content);
  };
  for (const rel of ["deploy", "scripts/dependency-seeds.mjs", "src/lib/dependency-seeds.ts", "src/lib/clock.ts"]) {
    mkdirSync(dirname(join(seed.dir, rel)), { recursive: true });
    cpSync(join(REPO_ROOT, rel), join(seed.dir, rel), { recursive: true });
  }
  put("package.json", JSON.stringify(MANIFEST));
  put("package-lock.json", JSON.stringify(LOCK));
  put("packages/dep/package.json", JSON.stringify({ name: "dep", version: "1.0.0" }));
  put(".gitignore", "node_modules/\n");
  seed.git("add", "-A");
  seed.git("commit", "--quiet", "-m", "chore: engine");
  seed.addRemote("origin", origin.dir);
  seed.git("push", "--quiet", "origin", "main");
  const installer = join(root, "installer");
  seed.git("clone", "--quiet", origin.dir, installer);

  const stateDir = join(root, "new-state");
  const mounts = [join(root, "claude"), join(root, "codex"), join(root, "container-config")];
  const registry = join(root, "instances.yaml");
  writeFileSync(registry, [
    "instances:",
    "  fresh:",
    "    repo: remudero-fresh",
    `    state_dir: ${stateDir}`,
    "    container_name: remudero-fresh-daemon",
    `    service_user: ${serviceUser}`,
    "    image: example.invalid/remudero:latest",
    "    max_old_space_mb: 4096",
    "    service_name: rmd-fresh.service",
    "    watchdog_service_name: rmd-fresh-watchdog.service",
    "    watchdog_timer_name: rmd-fresh-watchdog.timer",
    `    launcher_path: ${join(root, "rmd-relaunch.sh")}`,
    `    revival_log: ${join(root, "revivals.log")}`,
    "    gh_app_id: 1",
    "    gh_app_installation_id: 2",
    "    gh_app_private_key_path: /home/node/.claude/rmd-app.pem",
    `    claude_dir: ${mounts[0]}`,
    `    codex_dir: ${mounts[1]}`,
    `    container_config_dir: ${mounts[2]}`,
    "",
  ].join("\n"));

  const bin = join(root, "stubs");
  mkdirSync(bin);
  writeFileSync(join(bin, "docker"), "#!/usr/bin/env bash\n[ \"$1\" != inspect ]\n", { mode: 0o755 });
  writeFileSync(join(bin, "findmnt"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(root, "meminfo"), "MemTotal:       16371996 kB\n");
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("RMD_"))),
    HOME: join(root, "home"),
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    NODE_V8_COVERAGE: "",
    RMD_INSTANCE_REGISTRY: registry,
    RMD_UNIT_DIR: join(root, "systemd"),
    RMD_BIN_DIR: join(root, "bin"),
    RMD_ENGINE_BOOTSTRAP: engineBootstrap,
    RMD_DEPENDENCY_SEED_ROOT: join(root, "seeds"),
    RMD_NODESOURCE_PATH: join(root, "no-nodesource"),
    RMD_MEMINFO_PATH: join(root, "meminfo"),
    RMD_SCRATCH_ROOT: join(root, "no-scratch"),
    RMD_SCRATCH_CHECKOUTS_SWITCH: join(root, "no-switch"),
  };
  return {
    root,
    stateDir,
    mounts,
    run: (...args: string[]) => spawnSync("bash", [
      join(installer, "deploy", "install-host-units.sh"), ...args, "--instance", "fresh",
    ], { encoding: "utf8", env }),
  };
}

function assertPrivateMount(path: string) {
  const info = statSync(path);
  assert.ok(info.isDirectory(), path);
  assert.equal(info.mode & 0o7777, 0o700, `${path} mode`);
  assert.equal(info.uid, userInfo().uid, `${path} owner`);
  assert.equal(info.gid, userInfo().gid, `${path} group`);
}

test("a new instance gets its absent mount sources created as the service user", (t) => {
  for (const bootstrap of ["1", "0"]) {
    const f = fixture(t, bootstrap);
    for (const path of f.mounts) assert.ok(!existsSync(path), path);
    const installed = f.run("--install");
    assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);
    for (const path of f.mounts) assertPrivateMount(path);
    assert.equal(existsSync(join(f.stateDir, "daemon-install")), bootstrap === "1");
  }
});

test("a present mount source keeps its owner and mode through an install", (t) => {
  for (const present of [0, 1, 2]) {
    const f = fixture(t, "0");
    const path = f.mounts[present];
    mkdirSync(path, { mode: 0o750 });
    writeFileSync(join(path, "keep"), "existing credentials\n");
    const before = statSync(path);
    const installed = f.run("--install");
    assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);
    const after = statSync(path);
    assert.deepEqual([after.uid, after.gid, after.mode, after.ino], [before.uid, before.gid, before.mode, before.ino]);
    assert.equal(after.mode & 0o7777, 0o750);
    for (const sibling of f.mounts.filter((p) => p !== path)) assertPrivateMount(sibling);
    assert.equal(readFileSync(join(path, "keep"), "utf8"), "existing credentials\n");
  }
});

test("check mode reports an absent mount source and creates nothing", (t) => {
  for (const bootstrap of ["1", "0"]) {
    const f = fixture(t, bootstrap);
    const checked = f.run("--check");
    assert.equal(checked.status, 1, checked.stderr);
    for (const path of f.mounts) {
      assert.ok(checked.stdout.includes(`MISSING ${path}\n`), checked.stdout);
      assert.ok(!existsSync(path), path);
    }
    assert.ok(!existsSync(f.stateDir), "check creates no state directory");
    assert.ok(!existsSync(join(f.root, "systemd")), "check creates no units");
    const missing = checked.stdout.split("\n").filter((line) => /: (MISSING|DRIFTED) /.test(line)).length;
    assert.ok(missing >= 3);
    assert.ok(checked.stderr.includes(`${missing} unit(s) missing or drifted`), checked.stderr);
  }
});

test("a dangling mount source symlink is present and is left untouched", (t) => {
  const f = fixture(t, "0");
  const target = join(f.root, "absent-target");
  symlinkSync(target, f.mounts[0]);
  const before = lstatSync(f.mounts[0]);
  const installed = f.run("--install");
  assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);
  const after = lstatSync(f.mounts[0]);
  assert.deepEqual([after.uid, after.gid, after.mode, after.ino], [before.uid, before.gid, before.mode, before.ino]);
  assert.equal(readlinkSync(f.mounts[0]), target);
  assert.ok(!existsSync(target));
  for (const path of f.mounts.slice(1)) assertPrivateMount(path);
});

test("a service user this host does not have leaves its absent mount sources absent", (t) => {
  const missingUser = "rmd-no-such-user-w1t16419";
  assert.notEqual(spawnSync("id", ["-u", missingUser]).status, 0, "the fixture user must not exist");
  const f = fixture(t, "0", missingUser);
  const installed = f.run("--install");
  assert.equal(installed.status, 0, `${installed.stdout}${installed.stderr}`);
  for (const path of f.mounts) {
    assert.ok(!existsSync(path), path);
    assert.ok(installed.stderr.includes(`absent  ${path} (service user ${missingUser} does not exist`), installed.stderr);
  }
  const checked = f.run("--check");
  for (const path of f.mounts) assert.ok(!checked.stdout.includes(`MISSING ${path}`), checked.stdout);
  assert.equal(checked.status, 0, `${checked.stdout}${checked.stderr}`);
});
