import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parseHeartbeatPayload } from "#src/lib/host-resource-gardener.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT, runBeat } from "#test/helpers/fleet-heartbeat-harness.js";

const BOUND = 400;
const HEADLINE = /^host-update: STATE SNAPSHOT FAILED — the snapshot of \S+ exited (\d+): /;

/** What the snapshot child printed on 2026-10-26, paths shortened. */
const UNCAUGHT = `/app/src/lib/ledger.ts:2210
    throw new StateBackupError(\`state backup: snapshot of \${stateDir} failed: \${message}\`, { cause: err });
          ^

StateBackupError: state backup: snapshot of /rmd-snapshot/state failed: ENOENT: no such file or directory, lstat '/rmd-snapshot/state/engines/a1b8/node_modules'
    at snapshotState (/app/src/lib/ledger.ts:2210:11)
    at [eval1]:2:11 {
  [cause]: Error: ENOENT: no such file or directory, lstat '/rmd-snapshot/state/engines/a1b8/node_modules'
      at lstatSync (node:fs:1739:25)
}

Node.js v24.9.0
`;

/** Runs the real nightly rung with a docker whose snapshot child prints `output` and exits `code`. */
function failedNight(t: TestContext, output: string, code: number): { reason: string; verdict: string; log: string } {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}backup-cause-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [home, root, bin, config] = ["home", "volume", "bin", "container-config"].map((name) => join(dir, name)) as [string, string, string, string];
  for (const path of [home, join(root, "state"), bin]) mkdirSync(path, { recursive: true });
  mkdirSync(config, { mode: 0o700 });
  writeFileSync(join(config, "config.json"), "{}\n", { mode: 0o600 });
  writeFileSync(join(root, "state", "ledger.ndjson"), '{"step":"run.start"}\n');
  writeFileSync(join(dir, "output"), output);
  writeFileSync(join(bin, "docker"), `#!/bin/bash
case "$1 $2" in 'info --format') echo "$BACKUP_ROOT"; exit 0 ;; 'system df') exit 0 ;; esac
case "$1" in
  ps) echo c0ffee ;;
  inspect) case "$*" in *.Source*) echo "$BACKUP_ROOT" ;; *) echo '/daemon|rmd-local:latest|/home/node/Remudero ' ;; esac ;;
  run)
    case "$*" in *STATE_SNAPSHOT_LINKS_EVERY_UNCHANGED_FILE*) exit 0 ;; esac
    cat "$BACKUP_ROOT/../output" >&2
    exit ${code} ;;
esac
`, { mode: 0o755 });
  const receipt = join(dir, "state-snapshot.receipt");
  const run = spawnSync("bash", [join(REPO_ROOT, "deploy/host-update.sh"), "--reclaim-only"], {
    encoding: "utf8",
    env: { ...process.env, HOME: home, XDG_STATE_HOME: "", PATH: `${bin}:${process.env.PATH}`, BACKUP_ROOT: root, RMD_STATE_DIR: root,
      RMD_STATE_OFFHOST: "", RMD_STATE_BACKUP_DIR: "", RMD_STATE_SNAPSHOT_RECEIPT: receipt, RMD_CONTAINER_CONFIG_DIR: config },
  });
  assert.equal(run.status, 1, run.stderr);
  const beat = runBeat({ env: { RMD_STATE_SNAPSHOT_RECEIPT: receipt } });
  assert.equal(beat.status, 0, beat.stderr);
  return {
    reason: parseHeartbeatPayload(readFileSync(receipt, "utf8")).reason!,
    verdict: parseHeartbeatPayload(beat.published).backup_verdict!,
    log: run.stderr,
  };
}

test("W1-T10778: a failed snapshot receipt names the error class and message", (t) => {
  const night = failedNight(t, UNCAUGHT, 1);
  assert.match(night.reason, HEADLINE);
  assert.equal(night.reason.replace(HEADLINE, ""),
    "StateBackupError: state backup: snapshot of /rmd-snapshot/state failed: ENOENT: no such file or directory, lstat '/rmd-snapshot/state/engines/a1b8/node_modules'");
  assert.equal(night.verdict, `FAILED: ${night.reason}`);
  assert.doesNotMatch(night.reason, /\bat snapshotState|rmd-local|--import|Node\.js v/);
  assert.match(night.log, /at snapshotState/, "the host log still holds the whole output");

  const coded = failedNight(t, "node:internal/modules:1\n  throw err;\n  ^\n\nError [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/src/lib/ledger.ts'\n    at x (y:1:1)\n\nNode.js v24.9.0\n", 1);
  assert.equal(coded.reason.replace(HEADLINE, ""), "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/app/src/lib/ledger.ts'");
});

test("W1-T10778: a failure with no error line still names what the child printed", (t) => {
  const refused = failedNight(t, "Unable to find image locally\nimage unavailable\n    at pull (daemon)\n   ^\n\nNode.js v24.9.0\n", 125);
  assert.match(refused.reason, /exited 125: image unavailable$/);

  assert.match(failedNight(t, "", 137).reason, /exited 137: it printed nothing$/);

  const long = failedNight(t, `RangeError: ${"x".repeat(2 * BOUND)}\n`, 1);
  assert.match(long.reason, /exited 1: RangeError: x+$/);
  assert.ok(long.reason.length <= BOUND, `${long.reason.length} characters`);
  assert.ok(long.reason.length > BOUND - 10, "the bound cuts the line, it does not drop it");
});
