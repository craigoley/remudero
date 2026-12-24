// W1-T18399 — A SLOW BOOT IS NOT A FAILED ONE. On a loaded host the entrypoint worked past the 45 s health window before node
// wrote a first ledger row, so the deployer stopped seven daemons that had booted or were about to.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BOOT_IN_PROGRESS_WINDOW_MS, CONTAINER_STARTING_WINDOW_MS, assessBootHealth, realDeployDeps, runDeployCycle, startedContainerFrom } from "#src/lib/deployer.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const SINCE = Date.parse("2026-12-23T13:51:58.000Z");
const at = (ms: number): string => new Date(SINCE + ms).toISOString();
const inspected = (o: { running?: boolean; restarts?: number; startedAt?: string } = {}): string =>
  JSON.stringify({ State: { Running: o.running ?? true, Restarting: false, StartedAt: o.startedAt ?? at(8_000) }, RestartCount: o.restarts ?? 0 });

/** The real `waitBootHealth` over a ledger file whose rows appear as simulated time passes, and a Docker that answers `docker(ms)`. */
function wait(t: TestContext, rows: Array<{ atMs: number; step: string }>, docker: (ms: number) => string) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}slow-boot-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  writeFileSync(ledgerPath, "");
  let clock = 0, asked = 0;
  const pending = [...rows];
  const deps = realDeployDeps({
    installPath: root, stateRoot: root, daemonLabel: "d", serveLabel: "s", servePort: 4317, uid: 1, ledgerPath, log: () => {},
    execFile: (cmd, args) => {
      if (cmd !== "docker" || args[0] !== "inspect") return "";
      asked++;
      return docker(clock);
    },
    sleep: (ms) => {
      clock += ms;
      while (pending[0] && pending[0].atMs <= clock) {
        const row = pending.shift()!;
        appendFileSync(ledgerPath, `${JSON.stringify({ ts: at(row.atMs), run_id: "DAEMON-1", task_id: "DAEMON", step: row.step })}\n`);
      }
    },
  });
  const health = deps.waitBootHealth(SINCE);
  return { health, verdict: assessBootHealth(health), elapsedMs: clock, asked };
}

test("W1-T18399: a container that still starts gets time to boot, and the wait ends with its boot", (t) => {
  // 134 s is the slowest of the seven boots that were rolled back.
  const slow = wait(t, [{ atMs: 131_000, step: "daemon.paths" }, { atMs: 134_000, step: "daemon.boot" }], () => inspected());
  assert.equal(slow.verdict.healthy, true, JSON.stringify(slow));
  assert.ok(slow.elapsedMs >= 134_000 && slow.elapsedMs <= 137_000, `returned at ${slow.elapsedMs}`);
  const late = wait(t, [{ atMs: 175_000, step: "daemon.paths" }, { atMs: 200_000, step: "daemon.boot" }], () => inspected());
  assert.equal(late.verdict.healthy, true, "a first row just before the older backstop still gets its boot");
  assert.ok(late.elapsedMs > BOOT_IN_PROGRESS_WINDOW_MS);
  const quick = wait(t, [{ atMs: 20_000, step: "daemon.boot" }], () => inspected());
  assert.deepEqual([quick.verdict.healthy, quick.elapsedMs, quick.asked], [true, 45_000, 0], "a normal boot asks Docker nothing");
});

test("W1-T18399: a container that stopped or restarted is still rolled back at once", (t) => {
  for (const [name, answer] of [["stopped", inspected({ running: false })], ["restarted", inspected({ restarts: 1 })], ["the old container", inspected({ startedAt: at(-60_000) })]] as const) {
    const failed = wait(t, [], () => answer);
    assert.deepEqual([failed.verdict.healthy, failed.elapsedMs, failed.health.container], [false, 45_000, "stopped-or-restarted"], name);
  }
  const later = wait(t, [], (ms) => inspected({ restarts: ms >= 90_000 ? 1 : 0 }));
  assert.deepEqual([later.verdict.healthy, later.elapsedMs], [false, 90_000], "the wait ends when the container first fails");
});

test("W1-T18399: a container that runs and never boots is rolled back at the backstop", (t) => {
  const stuck = wait(t, [], () => inspected());
  assert.deepEqual([stuck.verdict.healthy, stuck.elapsedMs, stuck.health.container], [false, CONTAINER_STARTING_WINDOW_MS, "starting"]);
});

test("W1-T18399: an answer Docker does not give earns no more time", (t) => {
  const silent = wait(t, [], () => "");
  assert.deepEqual([silent.verdict.healthy, silent.elapsedMs, silent.health.container], [false, 45_000, "unknown"]);
  const refused = wait(t, [], () => { throw new Error("Cannot connect to the Docker daemon"); });
  assert.deepEqual([refused.elapsedMs, refused.health.container], [45_000, "unknown"]);
  for (const text of ["null", "{}", '{"State":null,"RestartCount":0}', '{"State":{"Running":true,"StartedAt":"soon"},"RestartCount":0}']) {
    assert.equal(startedContainerFrom(text, SINCE), "unknown", text);
  }
});

test("W1-T18399: the rollback row says what Docker showed", () => {
  const logged: Array<Record<string, unknown>> = [];
  runDeployCycle({
    log: (step, data) => logged.push({ step, ...data }), now: () => 1000, fetch: () => {}, installHead: () => "a".repeat(40), runningHead: () => "a".repeat(40),
    originMain: () => "b".repeat(40), markerPresent: () => false, autoMode: () => true, lastFailedHead: () => undefined, dirtyFiles: () => [], incomingFiles: () => [],
    pullFf: () => {}, resetHard: () => {}, probeIdle: () => ({ workers: 0, inflightLocks: 0, worktreeLocks: 0 }), kickstart: () => {},
    waitBootHealth: () => ({ bootObserved: false, crashCount: 0, rowsSeen: [], container: "stopped-or-restarted" }), alert: () => {}, clearMarker: () => {},
    kickstartConsole: () => {}, consolePid: () => 1, waitConsoleUp: () => true, alertConsoleOnly: () => {},
  });
  assert.equal(logged.find((row) => row.step === "deploy.unhealthy_rollback")?.container, "stopped-or-restarted");
});
