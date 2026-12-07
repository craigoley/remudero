// W1-T16301: the W1-T15858 test-slot sweep line was hand-installed as `cd <frozen clone> && node ...`, so the merged
// W1-T16277 fix never reached it. It is now a managed fleet cron row on the converged install (`<state>/daemon-install`).
// Drives the REAL installer against a file-backed fake crontab (RMD_CRONTAB_CMD), as the W1-T10756 suite does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "deploy", "install-host-units.sh");
const NEEDLE = "scripts/test-slot-namespace-sweep.mjs";

interface Fixture {
  state: string;
  home: string;
  table: string;
  install: string;
  cron: () => string;
  run: (args: string[]) => SpawnSyncReturns<string>;
  cleanup: () => void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rmd-slotsweepcron-"));
  const state = join(root, "state");
  const home = join(root, "home");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  const install = gitRepo({ kind: "slotsweepcron-install" });
  symlinkSync(install.dir, join(state, "daemon-install"));
  const meminfo = join(root, "meminfo");
  writeFileSync(meminfo, "MemTotal:       16371996 kB\n");
  const table = join(root, "crontab.txt");
  const fake = join(root, "fake-crontab");
  writeFileSync(
    fake,
    `#!/usr/bin/env bash\ncase "$1" in\n  -l) [ -f "${table}" ] && cat "${table}" || { echo "no crontab" >&2; exit 1; } ;;\n  -) cat > "${table}" ;;\nesac\n`,
  );
  chmodSync(fake, 0o755);
  const tokenFile = join(home, ".gh-token");
  writeFileSync(tokenFile, "fixture-token\n", { mode: 0o600 });
  return {
    state,
    home,
    table,
    install: join(state, "daemon-install"),
    cron: () => (existsSync(table) ? readFileSync(table, "utf8") : ""),
    run: (args) =>
      spawnSync("bash", [SCRIPT, ...args], {
        encoding: "utf8",
        env: {
          ...process.env,
          RMD_UNIT_DIR: join(root, "systemd"),
          RMD_BIN_DIR: join(root, "bin"),
          RMD_LAUNCHER_PATH: join(root, "rmd-relaunch.sh"),
          RMD_REVIVAL_LOG: join(root, "revivals.log"),
          RMD_NODE_MAX_OLD_SPACE_MB: "8192",
          RMD_SERVICE_UID: "42424",
          RMD_MEMINFO_PATH: meminfo,
          RMD_FLEET_CRON: "1",
          RMD_CRONTAB_CMD: fake,
          RMD_STATE_DIR: state,
          RMD_FLEET_TOKEN_FILE: tokenFile,
          RMD_FLEET_RECLAIM_LOG: join(home, "reclaim.log"),
          RMD_FLEET_SLOT_SWEEP_LOG: join(home, "test-slot-sweep.ndjson"),
          RMD_CLEANUP_PATH: join(home, "rmd-host-cleanup.sh"),
          HOME: home,
        },
      }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const sweepLines = (table: string): string[] =>
  table.split("\n").filter((l) => l.trim() !== "" && !l.trim().startsWith("#") && l.includes(NEEDLE));

/** The one line the installer renders for the fixture. */
const wanted = (f: Fixture): string =>
  `* * * * * cd ${f.install} && /usr/bin/node --import tsx ${NEEDLE} --slot-dir /mnt/scratch/rmd/test-slots 2>&1 | ` +
  `grep -E '"outcome":"(released|refused)"' >> ${join(f.home, "test-slot-sweep.ndjson")}`;

test("W1-T16301 criterion 1: a frozen test-slot sweep line converges to the install", () => {
  const f = fixture();
  try {
    // The host's line on 2026-12-07: a relative script path after `cd` into a clone that stopped moving.
    const frozen = join(f.state, "remudero");
    const handLine = `* * * * * cd ${frozen} && /usr/bin/node --import tsx ${NEEDLE} --slot-dir /mnt/scratch/rmd/test-slots 2>&1 | ` +
      `grep -E '"outcome":"(released|refused)"' >> ${join(f.home, "test-slot-sweep.ndjson")}`;
    writeFileSync(f.table, ["# test-slot sweep (W1-T15858)", handLine, "0 3 * * * /usr/local/bin/backup", ""].join("\n"));
    const before = f.cron();

    const check = f.run([]);
    assert.equal(check.status, 1, check.stdout + check.stderr);
    assert.match(check.stdout, /DRIFTED fleet cron slot-sweep/);
    assert.equal(f.cron(), before, "--check writes nothing");

    const install = f.run(["--install"]);
    assert.equal(install.status, 0, install.stdout + install.stderr);
    const table = f.cron();
    assert.deepEqual(sweepLines(table), [wanted(f)], "exactly one sweep line, on the converged install");
    assert.ok(!table.includes(`cd ${frozen} `), "no sweep line still runs the frozen clone");
    assert.match(table, /# test-slot sweep \(W1-T15858\)/, "comment lines survive");
    assert.match(table, /\/usr\/local\/bin\/backup/, "unrelated lines survive");

    const after = f.run([]);
    assert.equal(after.status, 0, after.stdout + after.stderr);
    assert.match(after.stdout, /ok {6}fleet cron slot-sweep/);
  } finally {
    f.cleanup();
  }
});

test("W1-T16301 criterion 2: a missing test-slot sweep line is added once", () => {
  const f = fixture();
  try {
    writeFileSync(f.table, "0 3 * * * /usr/local/bin/backup\n");
    const check = f.run([]);
    assert.equal(check.status, 1, check.stdout + check.stderr);
    assert.match(check.stdout, /MISSING fleet cron slot-sweep \(scripts\/test-slot-namespace-sweep\.mjs\)/);

    const first = f.run(["--install"]);
    assert.equal(first.status, 0, first.stdout + first.stderr);
    const table = f.cron();
    assert.deepEqual(sweepLines(table), [wanted(f)]);

    const second = f.run(["--install"]);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.equal(f.cron(), table, "a second --install changes nothing");
  } finally {
    f.cleanup();
  }
});
