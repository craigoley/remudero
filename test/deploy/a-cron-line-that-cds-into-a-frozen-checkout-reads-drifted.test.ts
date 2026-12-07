// W1-T16304: the W1-T10756 frozen-checkout cron census took a checkout only from an ABSOLUTE script path, so a line
// that `cd`s into a frozen checkout and runs a RELATIVE repo script read ok (the hand-installed test-slot sweep ran a
// clone stuck at 2026-12-03 that way). Drives the REAL installer against a file-backed fake crontab (RMD_CRONTAB_CMD).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "deploy", "install-host-units.sh");

interface Fixture {
  state: string;
  root: string;
  frozen: string;
  table: string;
  cron: () => string;
  run: (args: string[]) => SpawnSyncReturns<string>;
  cleanup: () => void;
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rmd-cdcensus-"));
  const state = join(root, "state");
  const home = join(root, "home");
  mkdirSync(state, { recursive: true });
  mkdirSync(home, { recursive: true });
  const install = gitRepo({ kind: "cdcensus-install" });
  const frozen = gitRepo({ kind: "cdcensus-frozen" });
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
    root,
    frozen: frozen.dir,
    table,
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
          RMD_CLEANUP_PATH: join(home, "rmd-host-cleanup.sh"),
          HOME: home,
        },
      }),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** Converge the managed rows first, so only the census speaks about the extra line. */
function converged(f: Fixture, extra: string): void {
  writeFileSync(f.table, "0 3 * * * /usr/local/bin/backup\n");
  const install = f.run(["--install"]);
  assert.equal(install.status, 0, install.stdout + install.stderr);
  writeFileSync(f.table, f.cron() + extra + "\n");
}

const censusLines = (out: string, needle: string): string[] => out.split("\n").filter((l) => l.includes(needle) && l.includes(" runs "));

test("W1-T16304 criterion 1: a cd-into-checkout cron line reads drifted", () => {
  const f = fixture();
  try {
    const extra = `* * * * * cd ${f.frozen} && /usr/bin/node --import tsx scripts/some-job.mjs --flag 2>&1 | grep -E 'x' >> /dev/null`;
    converged(f, extra);
    const sha = gitRepo({ cloneFrom: f.frozen }).git("rev-parse", "--short", "HEAD");
    const before = f.cron();

    const check = f.run([]);
    assert.equal(check.status, 1, check.stdout + check.stderr);
    const census = censusLines(check.stdout, "some-job.mjs");
    assert.equal(census.length, 1, check.stdout);
    assert.match(census[0]!, /DRIFTED /);
    assert.ok(census[0]!.includes(`${f.frozen}/scripts/some-job.mjs runs ${f.frozen} at ${sha}`), census[0]);
    assert.ok(census[0]!.includes("not the converged install"), census[0]);
    assert.equal(f.cron(), before, "--check writes nothing");

    // Reported, never rewritten.
    const install = f.run(["--install"]);
    assert.equal(install.status, 0, install.stdout + install.stderr);
    assert.ok(f.cron().includes(extra), "the hand-added line is left exactly as it was");

    // Every shape a hand line takes: `&&` or `;`, a quoted dir, a `./` prefix, bin/rmd and deploy/ scripts.
    for (const tail of [
      `cd ${f.frozen}/ && bin/rmd status`,
      `cd ${f.frozen} && deploy/host-update.sh --print-daemon-run`,
      `cd ${f.frozen}; ./scripts/some-job.sh`,
      `cd "${f.frozen}" && bash ./deploy/some-job.sh`,
      `cd ${f.frozen} && ./bin/rmd status`,
      `cd '${f.frozen}';node scripts/x.mjs`,
      `cd ${f.frozen} && node ./scripts/x.mjs`,
    ]) {
      converged(f, `5 5 * * * ${tail}`);
      const out = f.run([]);
      assert.equal(out.status, 1, tail + "\n" + out.stdout);
      assert.equal(censusLines(out.stdout, f.frozen).length, 1, tail + "\n" + out.stdout);
    }
  } finally {
    f.cleanup();
  }
});

test("W1-T16304 criterion 2: a cd into the install or a non-checkout is not flagged", () => {
  const f = fixture();
  try {
    const plain = join(f.root, "plain");
    mkdirSync(plain);
    const lines = [
      `1 1 * * * cd ${join(f.state, "daemon-install")} && /usr/bin/node scripts/ok-job.mjs`,
      `2 2 * * * cd ${plain} && ./scripts/local.sh`,
      `3 3 * * * cd ${f.frozen} && /usr/local/bin/backup`,
    ];
    converged(f, lines.join("\n"));
    const check = f.run([]);
    assert.equal(check.status, 0, check.stdout + check.stderr);
    assert.ok(!/DRIFTED|MISSING/.test(check.stdout), check.stdout);
  } finally {
    f.cleanup();
  }
});
