import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { STANDBY_READY_BOUND_MS } from "#src/lib/serve-supervisor.js";
import { writeLedger, type LedgerRotationFixture } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { deadHostSwitchEnv } from "#test/setup/no-live-remote.js";

const BOOT_AT = "2026-12-28T00:00:00Z";
const BOOT_HOST = "abcdef123456";
const BANNER_TOKEN = "fixture-private-read-token";

function supervisorRow(step: string, seconds: number, extra: Record<string, unknown> = {}) {
  return {
    ts: new Date(Date.parse(BOOT_AT) + seconds * 1000).toISOString(),
    host: BOOT_HOST,
    run_id: "SERVE-SUPERVISOR-23",
    task_id: "SERVE",
    lane: "serve",
    step: `serve.${step}`,
    ...extra,
  };
}

interface BootFixture {
  bannerAt?: number;
  logGrowsUntil?: number;
  memoryMovesUntil?: number;
  stoppedAt?: number;
  restartingAt?: number;
  bannerWait?: number;
  poll?: number;
  history?: Array<ReturnType<typeof supervisorRow>>;
  rotations?: LedgerRotationFixture[];
  duringBoot?: Record<number, ReturnType<typeof supervisorRow>>;
}

function replace(t: TestContext, opts: BootFixture = {}) {
  const { dir } = ownedFixtureDir(t, "serve-replace-boot");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const ledger = writeLedger(opts.history, { dir: join(dir, "state"), rotations: opts.rotations });
  for (const [seconds, row] of Object.entries(opts.duringBoot ?? {})) {
    writeFileSync(join(dir, `row-${seconds}`), JSON.stringify(row) + "\n");
  }

  const clock = join(dir, "clock.sh");
  writeFileSync(clock, `unset SECONDS
SECONDS=0
export FIXTURE_ELAPSED=0
sleep() {
  SECONDS=$((SECONDS + $1))
  export FIXTURE_ELAPSED="$SECONDS"
}
date() { printf '%s\\n' '${BOOT_AT}'; }
`);
  writeFileSync(join(bin, "az"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  writeFileSync(join(bin, "docker"), `#!/bin/sh
set -eu
elapsed="$FIXTURE_ELAPSED"
case "$1" in
  network) printf 'cloudflared\\n' ;;
  pull|stop|rm) ;;
  run) touch "$HOME/started" ;;
  inspect)
    case "$*" in
      *remudero-daemon*) exit 1 ;;
      *State.Restarting*)
        if [ "$elapsed" -ge "$FIXTURE_RESTARTING_AT" ]; then echo 'true true ${BOOT_HOST}'
        elif [ "$elapsed" -ge "$FIXTURE_STOPPED_AT" ]; then echo 'false false ${BOOT_HOST}'
        else echo 'true false ${BOOT_HOST}'; fi ;;
      *State.Running*) if [ -f "$HOME/started" ]; then echo true; else echo false; fi ;;
      *NetworkSettings.Networks*) echo yes ;;
    esac ;;
  logs)
    if [ -f "$HOME/row-$elapsed" ]; then cat "$HOME/row-$elapsed" >> "$FIXTURE_LEDGER"; fi
    log_age="$elapsed"
    if [ "$log_age" -gt "$FIXTURE_LOG_UNTIL" ]; then log_age="$FIXTURE_LOG_UNTIL"; fi
    printf '%*s\\n' "$((log_age + 8))" 'booting'
    if [ "$elapsed" -ge "$FIXTURE_BANNER_AT" ]; then
      echo 'listening on http://0.0.0.0:4317?token=${BANNER_TOKEN}' >&2
    fi ;;
  stats)
    memory_age="$elapsed"
    if [ "$memory_age" -gt "$FIXTURE_MEMORY_UNTIL" ]; then memory_age="$FIXTURE_MEMORY_UNTIL"; fi
    printf '%sMiB / 7GiB\\n' "$((200 + memory_age))" ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });

  const result = spawnSync("bash", [join(REPO_ROOT, "deploy", "serve-container.sh"), "--replace"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...deadHostSwitchEnv(),
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: dir,
      GH_TOKEN: "fixture-token",
      BASH_ENV: clock,
      RMD_STATE_DIR: dir,
      RMD_SERVE_REPO_DIR: join(dir, "serve-repo"),
      RMD_SERVE_DOCKERENV_PATH: join(dir, "no-dockerenv"),
      RMD_SERVE_BLUE_GREEN: "off",
      RMD_SERVE_SUPERVISOR: "on",
      RMD_SCRATCH: "off",
      RMD_MEMINFO_PATH: join(dir, "no-meminfo"),
      RMD_SERVE_BANNER_POLL_S: String(opts.poll ?? 3),
      ...(opts.bannerWait === undefined ? {} : { RMD_SERVE_BANNER_WAIT_S: String(opts.bannerWait) }),
      REGISTRY: "fixture-registry",
      TAG: "sha-fixture",
      FIXTURE_LEDGER: ledger.path,
      FIXTURE_LOG_UNTIL: String(opts.logGrowsUntil ?? 0),
      FIXTURE_MEMORY_UNTIL: String(opts.memoryMovesUntil ?? 0),
      FIXTURE_BANNER_AT: String(opts.bannerAt ?? 999),
      FIXTURE_STOPPED_AT: String(opts.stoppedAt ?? 999),
      FIXTURE_RESTARTING_AT: String(opts.restartingAt ?? 999),
    },
  });
  assert.ifError(result.error);
  const output = result.stdout + result.stderr;
  assert.doesNotMatch(output, new RegExp(BANNER_TOKEN));
  return { status: result.status, output };
}

test("W1-T9447: a boot still progressing past the old wait reports bound when the banner lands", (t) => {
  for (const [bannerAt, poll] of [[75, 15], [3 * 66, 33]]) {
    const { status, output } = replace(t, {
      bannerAt,
      poll,
      logGrowsUntil: bannerAt,
      history: [supervisorRow("cold_start_ready", -30, { readyMs: 66_000 })],
    });
    assert.equal(status, 0, output);
    assert.ok(output.includes(`still booting after ${bannerAt - poll}s (log grew)`), output);
    assert.match(output, new RegExp(`bound 0\\.0\\.0\\.0:4317 .* after ${bannerAt}s`));
    assert.doesNotMatch(output, /FAILED|UNDETERMINED/);
  }
});

test("W1-T9447: a container that exits before binding reports FAILED", (t) => {
  const { status, output } = replace(t, { stoppedAt: 6 });
  assert.equal(status, 1, output);
  assert.match(output, /still booting after 3s/);
  assert.match(output, /FAILED — remudero-serve is stopped/);
  assert.doesNotMatch(output, /UNDETERMINED|bound 0/);
});

test("W1-T9447: a boot that stops progressing reports UNDETERMINED not FAILED", (t) => {
  const { status, output } = replace(t, {
    logGrowsUntil: 6,
    history: [supervisorRow("cold_start_ready", -30, { readyMs: 3_000 })],
    rotations: [
      { at: supervisorRow("cold_start_ready", -60).ts, rows: [supervisorRow("cold_start_ready", -65, { readyMs: 9_000 })] },
      { at: supervisorRow("cold_start_ready", -120).ts, rows: [supervisorRow("cold_start_ready", -125, { readyMs: 12_000 })], gz: true },
    ],
    duringBoot: {
      9: supervisorRow("cold_start_failed", 9, { host: "outgoing1234" }),
      12: supervisorRow("cold_start_ready", -1, { readyMs: 8_000 }),
    },
  });
  assert.equal(status, 2, output);
  assert.match(output, /still booting after 15s \(no change this poll\)/);
  assert.match(output, /UNDETERMINED — still booting, no progress for 12s/);
  assert.match(output, /docker logs --follow remudero-serve/);
  assert.doesNotMatch(output, /FAILED|bound 0/);
});

test("a restarting container or a terminal supervisor row fails promptly", (t) => {
  const restart = replace(t, { restartingAt: 6 });
  assert.equal(restart.status, 1, restart.output);
  assert.match(restart.output, /FAILED — remudero-serve is restarting/);

  const failed = replace(t, { duringBoot: { 6: supervisorRow("cold_start_failed", 6) } });
  assert.equal(failed.status, 1, failed.output);
  assert.match(failed.output, /FAILED — supervisor recorded serve.cold_start_failed/);
});

test("current supervisor rows show progress and establish a bind without a banner", (t) => {
  for (const step of ["cold_start_ready", "cold_start_degraded"]) {
    const { status, output } = replace(t, {
      history: [supervisorRow("cold_start_ready", -30, { readyMs: 6_000 })],
      duringBoot: { 3: supervisorRow("generation_forked", 3), 9: supervisorRow(step, 9, { readyMs: 9_000 }) },
    });
    assert.equal(status, 0, output);
    assert.match(output, /still booting after 3s \(supervisor ledger advanced\)/);
    assert.ok(output.includes(`bound 0.0.0.0:4317 (supervisor recorded serve.${step}) after 9s`), output);
  }
});

test("memory use alone renews the silence window", (t) => {
  const { status, output } = replace(t, {
    bannerAt: 15,
    memoryMovesUntil: 12,
    history: [supervisorRow("cold_start_ready", -30, { readyMs: 4_000 })],
  });
  assert.equal(status, 0, output);
  assert.match(output, /still booting after 12s \(memory use changed\)/);
});

test("a ledger with no ready measurement uses the supervisor's standby bound", (t) => {
  const bound = STANDBY_READY_BOUND_MS / 1_000;
  const { status, output } = replace(t, { poll: bound / 3 });
  assert.equal(status, 2, output);
  assert.ok(output.includes(`UNDETERMINED — still booting, no progress for ${bound}s`), output);
});

test("an explicit banner wait still fails on expiry, including a zero wait", (t) => {
  for (const bannerWait of [0, 6]) {
    const { status, output } = replace(t, { bannerWait, bannerAt: 6, logGrowsUntil: 6 });
    assert.equal(status, 1, output);
    assert.ok(output.includes(`in the log after ${bannerWait}s`), output);
    assert.doesNotMatch(output, /UNDETERMINED|bound 0/);
  }
});
