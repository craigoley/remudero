import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  BOOT_IN_PROGRESS_WINDOW_MS, assessBootHealth, readLastGoodBootSha, readLatestBootSha,
  realDeployDeps, runDeployCycle, type DeployDeps, type HealthInputs,
} from "#src/lib/deployer.js";
import { HEALTH_STEP_RETENTION_WINDOW_MS, rotateLedger } from "#src/lib/ledger.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const SINCE = Date.now();
const GOOD = "a".repeat(40);
const NEW = "b".repeat(40);
const OTHER = "c".repeat(40);
const at = (ms: number): string => new Date(SINCE + ms).toISOString();
type Row = { atMs: number; step: string; head_sha?: string; control?: string };

function deploy(t: TestContext, rows: Row[]) {
  const { dir: root } = ownedFixtureDir(t, "w1-t10737-health");
  const ledger = writeLedger([
    { ts: at(-1000), step: "daemon.boot", head_sha: GOOD },
    { ts: at(0), step: "daemon.boot_held", head_sha: NEW, control: "PAUSE" },
  ], { dir: join(root, "state") });
  let elapsed = 0;
  let pulled = false;
  let health: HealthInputs | undefined;
  const pending = [...rows];
  const logged: Array<Record<string, unknown>> = [];
  const resets: string[] = [];
  const real = realDeployDeps({
    installPath: root, stateRoot: root, ledgerPath: ledger.path,
    daemonLabel: "d", serveLabel: "s", servePort: 4317, uid: 1,
    log: () => {}, execFile: () => "",
    sleep: (ms) => {
      elapsed += ms;
      while (pending[0] && pending[0].atMs <= elapsed) {
        const { atMs, ...row } = pending.shift()!;
        ledger.append([{ ts: at(atMs), run_id: `DAEMON-${atMs}`, task_id: "DAEMON", ...row }]);
      }
    },
  });
  const deps: DeployDeps = {
    log: (step, data) => logged.push({ step, ...data }), now: () => SINCE,
    fetch: () => {}, installHead: () => pulled ? NEW : GOOD, runningHead: () => GOOD, originMain: () => NEW,
    markerPresent: () => false, autoMode: () => true, lastFailedHead: () => undefined,
    dirtyFiles: () => [], incomingFiles: () => [], pullFf: () => { pulled = true; },
    resetHard: (sha) => { resets.push(sha); },
    probeIdle: () => ({ workers: 0, inflightLocks: 0, worktreeLocks: 0 }), kickstart: () => {},
    waitBootHealth: (...args) => { health = real.waitBootHealth(...args); return health; },
    alert: () => {}, clearMarker: () => {}, kickstartConsole: () => {}, consolePid: () => 42,
    waitConsoleUp: () => true, alertConsoleOnly: () => {},
  };
  const result = runDeployCycle(deps);
  assert.ok(health, "the cycle must reach the real ledger health reader");
  return { result, health, logged, resets, elapsed };
}

test("W1-T10737: a held boot of the new build is a healthy deploy, not a rollback", (t) => {
  const held = deploy(t, [{ atMs: 12_000, step: "daemon.boot_held", head_sha: NEW, control: "PAUSE" }]);
  assert.deepEqual(held.resets, [], "a healthy held build must never resetHard");
  assert.equal(held.result.deployed, true);
  const ok = held.logged.find((r) => r.step === "deploy.ok");
  assert.ok(ok);
  assert.equal(ok.held, true);
  assert.equal(ok.control, "PAUSE");
  assert.deepEqual(ok.observed_rows, ["daemon.boot_held"]);
  assert.equal(held.elapsed, 45_000, "keep watching the whole ordinary window");

  for (const head_sha of [OTHER, undefined]) {
    const foreign = deploy(t, [{ atMs: 12_000, step: "daemon.boot_held", head_sha, control: "PAUSE" }]);
    assert.equal(foreign.result.deployed, false);
    assert.deepEqual(foreign.resets, [GOOD], "another or unknown build must still roll back");
    assert.equal(foreign.elapsed, BOOT_IN_PROGRESS_WINDOW_MS);
  }
  const short = deploy(t, [{ atMs: 12_000, step: "daemon.boot_held", head_sha: NEW.slice(0, 9).toUpperCase(), control: "STOP" }]);
  assert.equal(short.result.deployed, true, "use the existing same-commit comparison");
  assert.equal(short.logged.find((r) => r.step === "deploy.ok")?.control, "STOP");

  const none = deploy(t, []);
  assert.deepEqual(none.resets, [GOOD]);
  assert.equal(none.elapsed, 45_000, "no progress fails at the ordinary window");
  const paths = deploy(t, [{ atMs: 12_000, step: "daemon.paths" }]);
  assert.deepEqual(paths.resets, [GOOD]);
  assert.equal(paths.elapsed, BOOT_IN_PROGRESS_WINDOW_MS, "paths alone fails at the backstop");
  const completed = deploy(t, [
    { atMs: 12_000, step: "daemon.boot_held", control: "PAUSE" },
    { atMs: 120_000, step: "daemon.boot", head_sha: NEW },
  ]);
  assert.equal(completed.result.deployed, true);
  assert.deepEqual(completed.resets, []);
  assert.deepEqual(completed.health.rowsSeen, ["daemon.boot_held", "daemon.boot"]);
  assert.equal(assessBootHealth({ bootObserved: false, crashCount: 0 }).healthy, false);
  assert.equal(assessBootHealth({ bootObserved: true, crashCount: 3 }).healthy, false);
  assert.equal(assessBootHealth({ bootObserved: true, crashCount: 0 }).healthy, true);
});

test("W1-T10737: repeated held boots in the window still roll back as a crash loop", (t) => {
  for (const steps of [
    ["daemon.boot_held", "daemon.boot_held", "daemon.boot_held", "daemon.boot_held"],
    ["daemon.boot_held", "daemon.boot", "daemon.boot_held", "daemon.boot"],
  ]) {
    const storm = deploy(t, steps.map((step, i) => ({ atMs: 3000 + i * 12_000, step, head_sha: NEW, control: "PAUSE" })));
    assert.equal(storm.health.bootObserved, true);
    assert.equal(storm.health.crashCount, 3, "every matching held or completed process boot counts");
    assert.equal(storm.result.deployed, false);
    assert.deepEqual(storm.resets, [GOOD]);
    assert.match(storm.result.reason, /crash-loop/);
    assert.equal(storm.elapsed, 45_000);
  }
});

test("W1-T10737: a held running head is current but never a last good rollback target", (t) => {
  const ledger = writeLedger([
    { ts: at(-1000), step: "daemon.boot", head_sha: GOOD },
    { ts: at(1000), step: "daemon.boot_held", head_sha: NEW, control: "PAUSE" },
    { ts: at(2000), step: "daemon.boot_held", control: "PAUSE" },
  ], { scope: t });
  assert.equal(readLatestBootSha(ledger.path), NEW);
  assert.equal(readLastGoodBootSha(ledger.path), GOOD);
  assert.equal(readLastGoodBootSha(ledger.path, GOOD), undefined);
  ledger.append([{ ts: at(3000), step: "daemon.boot", head_sha: OTHER }]);
  assert.equal(readLatestBootSha(ledger.path), OTHER);
});

test("W1-T10737: held boot health evidence survives rotation for the health window", (t) => {
  const ledger = writeLedger([
    { ts: at(-HEALTH_STEP_RETENTION_WINDOW_MS - 1000), step: "daemon.boot_held", head_sha: OTHER },
    { ts: at(-1000), step: "daemon.boot", head_sha: GOOD },
    { ts: at(-500), step: "daemon.boot_held", head_sha: NEW, control: "PAUSE" },
    ...Array.from({ length: 50 }, () => ({ ts: at(0), step: "ci.polling", detail: "x".repeat(200) })),
  ], { scope: t });
  const rotation = rotateLedger(ledger.path, { ceilingBytes: 4000, now: () => new Date(SINCE) });
  assert.equal(rotation.rotated, true, "positive control: rotation actually ran");
  assert.equal(readLatestBootSha(ledger.path), NEW);
  assert.equal(readLastGoodBootSha(ledger.path), GOOD);
  const rows = readFileSync(ledger.path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(rows.filter((r) => r.step === "daemon.boot_held").map((r) => r.head_sha), [NEW]);
  assert.equal(rows.some((r) => r.step === "ci.polling"), false, "noise is still shed");
});
