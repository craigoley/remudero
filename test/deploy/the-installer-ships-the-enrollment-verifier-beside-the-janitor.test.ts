import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const DEPLOY = join(REPO_ROOT, "deploy");
const INSTALLER = join(REPO_ROOT, "deploy/install-host-units.sh");
const VERIFIER = "rmd-transcript-enrollment.sh";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-enrollment-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  const cleanup = join(home, "janitor", "rmd-host-cleanup.sh");
  const table = join(root, "crontab");
  const crontab = join(root, "fake-crontab");
  writeFileSync(crontab, `#!/usr/bin/env bash
case "$1" in
  -l) if [ -f "${table}" ]; then cat "${table}"; else exit 1; fi ;;
  -) cat > "${table}" ;;
  *) exit 2 ;;
esac
`, { mode: 0o755 });
  const meminfo = join(root, "meminfo");
  writeFileSync(meminfo, "MemTotal:       16371996 kB\n");
  const run = (mode: "--install" | "--check") => spawnSync("bash", [INSTALLER, mode], {
    encoding: "utf8",
    env: {
      ...process.env,
      HOME: home,
      RMD_STATE_DIR: join(root, "state"),
      RMD_UNIT_DIR: join(root, "systemd"),
      RMD_BIN_DIR: join(root, "bin"),
      RMD_LAUNCHER_PATH: join(home, "rmd-relaunch.sh"),
      RMD_REVIVAL_LOG: join(home, "revivals.log"),
      RMD_NODE_MAX_OLD_SPACE_MB: "8192",
      RMD_SERVICE_UID: "42424",
      RMD_MEMINFO_PATH: meminfo,
      RMD_CLEANUP_PATH: cleanup,
      RMD_CLEANUP_LOG: join(home, "cleanup.log"),
      RMD_CLEANUP_LIVE_CHECKOUTS: "",
      RMD_CLEANUP_WORKTREE_ROOTS: "",
      RMD_TMP_SWEEP_PATH: join(home, "rmd-tmp-sweep.sh"),
      RMD_TMP_SWEEP_CRON_PATH: join(root, "cron.d", "rmd-tmp-sweep"),
      RMD_CRONTAB_CMD: crontab,
      RMD_SYSTEMCTL_CMD: "",
      RMD_FLEET_CRON: "0",
      RMD_LEGACY_USER_UNIT_DIR: join(home, "legacy-units"),
    },
  });
  const install = () => {
    const out = run("--install");
    assert.equal(out.status, 0, out.stdout + out.stderr);
  };
  return { root, cleanup, sibling: (name: string) => join(dirname(cleanup), name), run, install };
}

test("W1-T18711 criterion 1: the install places the enrollment verifier beside the deployed janitor, executable", (t) => {
  const f = fixture(t);
  f.install();
  const verifier = f.sibling(VERIFIER);
  assert.deepEqual(readFileSync(verifier), readFileSync(join(DEPLOY, VERIFIER)));
  assert.equal(statSync(verifier).mode & 0o777, 0o755);
  assert.deepEqual(readFileSync(f.cleanup), readFileSync(join(DEPLOY, "rmd-host-cleanup.sh")));

  const store = join(f.root, "store");
  mkdirSync(store);
  const out = spawnSync(verifier, ["verify", "--store", store, "--label", "active", "--archive-root", join(f.root, "archive")], { encoding: "utf8" });
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /receipt invalid: receipt missing or malformed/);
  assert.equal(existsSync(f.sibling("rmd-claude-transcript-writer.sh")), false);
});

test("W1-T18711 criterion 2: check mode counts a missing or differing enrollment verifier as drift", (t) => {
  const f = fixture(t);
  f.install();
  const verifier = f.sibling(VERIFIER);
  let out = f.run("--check");
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.match(out.stdout, /all units match this repo/);

  rmSync(verifier, { force: true });
  out = f.run("--check");
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /DRIFTED transcript enrollment verifier/);
  assert.match(out.stderr, /1 unit\(s\) missing or drifted/);
  assert.equal(existsSync(verifier), false, "check does not recreate the missing verifier");

  writeFileSync(verifier, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  out = f.run("--check");
  assert.equal(out.status, 1, out.stdout + out.stderr);
  assert.match(out.stdout, /DRIFTED transcript enrollment verifier/);
  assert.match(out.stderr, /1 unit\(s\) missing or drifted/);
  assert.equal(readFileSync(verifier, "utf8"), "#!/bin/sh\nexit 0\n", "check does not repair the differing verifier");

  f.install();
  out = f.run("--check");
  assert.equal(out.status, 0, out.stdout + out.stderr);
  assert.deepEqual(readFileSync(verifier), readFileSync(join(DEPLOY, VERIFIER)));
});

test("W1-T18711 criterion 3: the seed and retirement guards are still installed beside the janitor", (t) => {
  const f = fixture(t);
  f.install();
  for (const guard of ["dependency-seed-guard.sh", "workspace-retirement-guard.sh"]) {
    assert.deepEqual(readFileSync(f.sibling(guard)), readFileSync(join(DEPLOY, guard)));
    assert.equal(statSync(f.sibling(guard)).mode & 0o777, 0o755);
  }
});

test("W1-T18711 criterion 4: a differing hand-installed janitor is still saved once before replacement", (t) => {
  const f = fixture(t);
  mkdirSync(dirname(f.cleanup), { recursive: true });
  const original = "#!/bin/sh\necho hand-installed janitor\n";
  writeFileSync(f.cleanup, original, { mode: 0o750 });
  f.install();
  const backup = `${f.cleanup}.pre-t4770`;
  assert.equal(readFileSync(backup, "utf8"), original);
  assert.equal(statSync(backup).mode & 0o777, 0o750);
  assert.deepEqual(readFileSync(f.cleanup), readFileSync(join(DEPLOY, "rmd-host-cleanup.sh")));

  const saved = statSync(backup);
  writeFileSync(f.cleanup, "#!/bin/sh\necho later edit\n");
  f.install();
  assert.equal(readFileSync(backup, "utf8"), original);
  assert.equal(statSync(backup).mtimeMs, saved.mtimeMs);
  assert.deepEqual(readFileSync(f.cleanup), readFileSync(join(DEPLOY, "rmd-host-cleanup.sh")));
  assert.equal(statSync(f.cleanup).mode & 0o777, 0o755);
});
