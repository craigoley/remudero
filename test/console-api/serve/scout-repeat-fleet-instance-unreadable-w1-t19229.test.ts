/**
 * W1-T19229 — the scout's repeated `fleet.instance_unreadable`.
 *
 * A project registered before this host installed it wrote one row on every liveness check, 1,438 on
 * 2026-12-25. #24357 ended that cause. These tests drive the production watch over a whole day of checks,
 * with its real ledger reader and serve's ledger row shape, and hold both sides: no row for a project that
 * is not installed, and a row for every check of an installed instance whose ledger cannot be read.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { LIVENESS_CHECK_MS, watchInstanceLiveness } from "#src/lib/instance-gateway.js";
import { appendLedger } from "#src/lib/ledger.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const START = Date.parse("2026-12-25T00:00:00.000Z");
const CHECKS_PER_DAY = (24 * 60 * 60_000) / LIVENESS_CHECK_MS;

/** A gateway host whose registry names core and one other project, with no folder for that project yet. */
function host(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1t19229-`));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateBase = join(base, "instances");
  mkdirSync(join(stateBase, "core", "state"), { recursive: true });
  const registryPath = join(base, "daemon-instances.yaml");
  const row = (name: string, repo: string) => [`  ${name}:`, `    repo: ${repo}`, `    project: remudero`, `    github_repo: craigoley/${repo}`, `    state_dir: /host/${name}-state`];
  writeFileSync(registryPath, ["instances:", ...row("core", "remudero"), ...row("console", "remudero-console"), ""].join("\n"));
  const ledgerPath = join(base, "gateway-ledger.ndjson");
  writeFileSync(ledgerPath, "");

  let nowMs = START;
  let check: (() => void) | undefined;
  t.after(watchInstanceLiveness({
    registryPath,
    stateBase,
    ledgerPath,
    log: (step, extra) => appendLedger(ledgerPath, { run_id: "SERVE-w1t19229", task_id: "SERVE", step, lane: "serve", ...extra }),
    clock: { now: () => nowMs, date: () => new Date(nowMs), iso: () => new Date(nowMs).toISOString() },
    every: (run) => {
      check = run;
      return () => {};
    },
  }));

  return {
    now: () => new Date(nowMs).toISOString(),
    home: join(stateBase, "console"),
    runChecks(count: number): void {
      assert.ok(check, "the watch registered its check");
      for (let i = 0; i < count; i++, nowMs += LIVENESS_CHECK_MS) check();
    },
    unreadableRows(): Array<Record<string, unknown>> {
      return readFileSync(ledgerPath, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((r) => r.step === "fleet.instance_unreadable");
    },
  };
}

test("W1-T19229: repeat.fleet-instance-unreadable no longer recurs", (t) => {
  const h = host(t);
  h.runChecks(CHECKS_PER_DAY);
  assert.equal(CHECKS_PER_DAY, 1_440);
  assert.deepEqual(h.unreadableRows(), [], "a registered project with no folder on this host is not a fault");
});

test("W1-T19229: the symptom is still recorded when its failure occurs", (t) => {
  const h = host(t);
  mkdirSync(join(h.home, "state"), { recursive: true });
  h.runChecks(3);
  const rows = h.unreadableRows();
  assert.equal(rows.length, 3, "an installed instance with no ledger is recorded on every check");
  assert.deepEqual(rows.map((r) => r.instance), ["console", "console", "console"]);
  assert.match(String(rows[0]?.reason), /no ledger is readable under .*console/);

  // A paused daemon ticks, so the watch reads it as up and has no page to open.
  writeFileSync(join(h.home, "state", "ledger.ndjson"), `${JSON.stringify({ ts: h.now(), step: "daemon.pause", poll_interval_ms: LIVENESS_CHECK_MS })}\n`);
  h.runChecks(1);
  assert.equal(h.unreadableRows().length, 3, "a readable ledger adds no row");

  rmSync(h.home, { recursive: true });
  h.runChecks(1);
  assert.equal(h.unreadableRows().length, 4, "an instance that was read and then lost its folder is recorded");
});
