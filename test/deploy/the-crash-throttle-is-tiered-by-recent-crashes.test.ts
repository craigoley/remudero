import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger, type LedgerRotationFixture } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ENTRYPOINT = join(REPO_ROOT, "deploy/entrypoint.sh");
const SUPERVISOR = "deploy/entrypoint-supervise.sh";
const HOUR_MS = 3_600_000;

function fixture(t: TestContext, rotations: LedgerRotationFixture[] = []) {
  const home = ownedFixtureDir(t, "crash-throttle").dir;
  const stubs = join(home, "stubs");
  const sleeps = join(home, "sleeps");
  const clock = join(home, "clock.cjs");
  const ledger = writeLedger([], { dir: join(home, "Remudero/state"), rotations });
  const origin = gitRepo({ scope: t });
  mkdirSync(stubs);
  writeFileSync(clock, "Date.now = () => Number(process.env.FIXTURE_EXIT_MS);\n");
  writeFileSync(join(stubs, "sleep"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/sleeps"\n', { mode: 0o755 });
  writeFileSync(join(stubs, "npm"), "#!/bin/sh\nmkdir -p node_modules/.bin\ntouch node_modules/.bin/tsx\nchmod +x node_modules/.bin/tsx\n", { mode: 0o755 });
  const supervisor = join(origin.dir, SUPERVISOR);
  mkdirSync(dirname(supervisor));
  copyFileSync(join(REPO_ROOT, SUPERVISOR), supervisor);
  mkdirSync(join(origin.dir, "bin"));
  writeFileSync(join(origin.dir, "bin/rmd"), `#!/usr/bin/env node
const { appendFileSync } = require('node:fs');
const [, , , started, code] = process.argv;
appendFileSync(process.env.HOME + '/Remudero/state/ledger.ndjson', JSON.stringify({
  ts: new Date(Number(started)).toISOString(), run_id: process.env.REMUDERO_RUN_ID,
  task_id: 'DAEMON', step: 'daemon.boot', lane: 'daemon',
}) + '\\n');
process.exit(Number(code));
`, { mode: 0o755 });
  origin.git("add", "bin/rmd", SUPERVISOR);
  origin.git("commit", "-qm", "add daemon stand-in");

  return {
    ledger,
    run(started: number, ended: number, code: number, throttle?: string) {
      const before = readFileSync(ledger.path, "utf8").trim().split("\n").filter(Boolean).length;
      writeFileSync(sleeps, "");
      const run = spawnSync("bash", [ENTRYPOINT, "./bin/rmd", "daemon", String(started), String(code)], {
        cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000,
        env: {
          HOME: home, PATH: `${stubs}:${process.env.PATH ?? ""}`, TMPDIR: home,
          RMD_REPO_URL: origin.dir, RMD_REF: "main", RMD_RESTART_THROTTLE_S: throttle,
          GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0",
          NODE_OPTIONS: `--require "${clock}"`, FIXTURE_EXIT_MS: String(ended),
        },
      });
      assert.ifError(run.error);
      assert.equal(run.status, code, run.stderr);
      assert.ok(run.stderr.includes(`second stage: ${join(home, "Remudero/remudero", SUPERVISOR)}`), run.stderr);
      const rows = readFileSync(ledger.path, "utf8").trim().split("\n").slice(before).map((line) => JSON.parse(line));
      const boots = rows.filter((row) => row.step === "daemon.boot");
      assert.equal(boots.length, 1, "the supervisor ran the daemon once");
      const decisions = rows.filter((row) => row.step === "daemon.crash_throttle");
      for (const row of decisions) assert.equal(row.run_id, boots[0].run_id);
      return { stderr: run.stderr, decisions, sleeps: readFileSync(sleeps, "utf8").trim().split("\n").filter(Boolean) };
    },
  };
}

function earlierBoots(start: number) {
  return [4, 3, 2, 1].map((hours) => ({
    ts: new Date(start - hours * HOUR_MS).toISOString(),
    run_id: `DAEMON-prior-${hours}`, task_id: "DAEMON", step: "daemon.boot",
  }));
}

function assertDecision(run: ReturnType<ReturnType<typeof fixture>["run"]>, tier: number, recentCrashes: number | null, seconds: number) {
  const expectedSleeps = seconds > 0 || recentCrashes === null ? [String(seconds)] : [];
  assert.deepEqual(run.sleeps, expectedSleeps, run.stderr);
  assert.equal(run.decisions.length, 1, run.stderr);
  const { tier: recordedTier, recent_crashes, sleep_s } = run.decisions[0];
  assert.deepEqual({ recordedTier, recent_crashes, sleep_s }, { recordedTier: tier, recent_crashes: recentCrashes, sleep_s: seconds });
  assert.match(run.stderr, new RegExp(`exited \\d+ — .*tier=${tier} recent_crashes=${recentCrashes} sleep_s=${seconds}(?: |\\))`));
}

test("W1-T11137 criterion 1: short crashes double up to the cap and a healthy lifetime resets the tier", (t) => {
  const started = Date.now();
  const boots = earlierBoots(started);
  const world = fixture(t, [
    { at: boots[1].ts, rows: boots.slice(0, 2), gz: true },
    { at: boots[3].ts, rows: boots.slice(2) },
  ]);
  world.ledger.append([boots[3]]); // Rotation can also carry the last boot into the live ledger.

  for (const [index, seconds] of [1, 2, 4, 8, 8].entries()) {
    const boot = started + index * 60_000;
    assertDecision(world.run(boot, boot + 1_000, 137, "8"), Math.min(index + 1, 4), index + 1, seconds);
  }
  const healthyBoot = started + 5 * 60_000;
  const afterHealth = healthyBoot + 6 * HOUR_MS;
  assertDecision(world.run(healthyBoot, afterHealth, 137, "8"), 0, 0, 0);
  assertDecision(world.run(afterHealth + 2_000, afterHealth + 3_000, 137, "8"), 1, 1, 1);
});

test("a long-running daemon uses older boot history after later ledger rotations", (t) => {
  const ended = Date.now();
  const started = ended - 72 * HOUR_MS;
  const boots = earlierBoots(started);
  const world = fixture(t, [
    { at: boots[3].ts, rows: boots },
    { at: new Date(started + 24 * HOUR_MS).toISOString(), rows: [{ step: "daemon.tick" }], gz: true },
    { at: new Date(started + 48 * HOUR_MS).toISOString(), rows: [], gz: true },
  ]);
  const newest = readdirSync(world.ledger.dir).filter((name) => name.endsWith(".ndjson.gz")).sort().at(-1);
  assert.ok(newest);
  writeFileSync(join(world.ledger.dir, newest), "unreadable rotation from the second day of the run");
  assertDecision(world.run(started, ended, 137, "120"), 0, 0, 0);
});

test("W1-T11137 criterion 2: the exit line names the tier, the recent crash count and the sleep chosen in test/deploy/the-crash-throttle-is-tiered-by-recent-crashes.test.ts", (t) => {
  const started = Date.now();
  const world = fixture(t);
  world.ledger.append(earlierBoots(started));
  assertDecision(world.run(started, started + 1_000, 7, "120"), 1, 1, 1.875);
});

test("W1-T11137 criterion 2: exit 0 is never throttled and a malformed or unset throttle keeps today's behaviour in test/deploy/the-crash-throttle-is-tiered-by-recent-crashes.test.ts", (t) => {
  const started = Date.now();
  const world = fixture(t);
  world.ledger.append(earlierBoots(started));
  const clean = world.run(started, started + 1_000, 0, "120");
  assert.deepEqual(clean.sleeps, []);
  assert.deepEqual(clean.decisions, []);
  assert.match(clean.stderr, /exited 0 — not throttled/);

  const malformed = world.run(started + 2_000, started + 3_000, 7, "60s");
  assert.match(malformed.stderr, /not a whole number of seconds/);
  assertDecision(malformed, 0, null, 0);
  assertDecision(world.run(started + 4_000, started + 5_000, 7), 0, null, 0);
});

test("W1-T11137 criterion 2: an unreadable crash history uses the top tier in test/deploy/the-crash-throttle-is-tiered-by-recent-crashes.test.ts", (t) => {
  const started = Date.now();
  const boots = earlierBoots(started);
  const world = fixture(t, [{ at: boots[3].ts, rows: boots, gz: true }]);
  const archive = readdirSync(world.ledger.dir).find((name) => name.endsWith(".ndjson.gz"));
  assert.ok(archive);
  writeFileSync(join(world.ledger.dir, archive), "truncated gzip");
  assertDecision(world.run(started, started + 1_000, 137, "120"), 7, null, 120);
});
