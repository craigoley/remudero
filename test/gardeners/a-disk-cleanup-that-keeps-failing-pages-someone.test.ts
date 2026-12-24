import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Escalation } from "#src/lib/escalate.js";
import { parseHeartbeatPayload, runHostResourcePass } from "#src/lib/host-resource-gardener.js";
import { runBeat } from "#test/helpers/fleet-heartbeat-harness.js";
// @ts-expect-error a plain .mjs script with no declaration file
import * as relief from "#scripts/disk-relief.mjs";

const HOUR = 3600;

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "rmd-relief-page-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state"));
  return dir;
}

test("W1-T18034: a step that fails twice in a row makes the verdict a failure until it works", async (t) => {
  const root = folder(t);
  const works = [false, false, true, false];
  const start = Date.now();
  const verdicts: string[] = [];
  for (const [i, ok] of works.entries()) {
    const run = (): number => {
      if (!ok) throw new Error("no");
      return 0;
    };
    await relief.main({
      env: { HOME: root, RMD_ROOT: root, RMD_DISK_RELIEF_BASE: root }, argv: [], now: start + i * relief.RETRY_IDLE_MS,
      read: () => ({ usedPct: 90, freeBytes: 1 }), steps: [{ name: "builds", at: [root], run }],
    });
    verdicts.push(JSON.parse(readFileSync(join(root, "state", "disk-relief-last.json"), "utf8")).verdict);
  }
  assert.deepEqual(verdicts, ["ok", "FAILED: builds failed in 2 passes in a row", "ok", "ok"]);
});

test("W1-T18034: the beat fails the cleanup when a disk stays short or no pass ends", { skip: process.platform !== "linux" }, () => {
  const now = Math.floor(Date.now() / 1000);
  const last = (hoursAgo: number, verdict: string): string => `${JSON.stringify({ at_ms: (now - hoursAgo * HOUR) * 1000, freed_bytes: 0, more: false, failing: {}, verdict })}\n`;
  /** What a beat says of a disk that has been short for some hours. The tool path names nothing, so no cleanup starts. */
  const verdict = (shortHours: number, pass?: string, env: Record<string, string> = {}): string | undefined => {
    const beat = runBeat({
      stateFiles: { "disk-relief-short-since": `${now - shortHours * HOUR}\n`, ...(pass ? { "disk-relief-last.json": pass } : {}) },
      env: { RMD_HEARTBEAT_DATA_DISK: tmpdir(), RMD_HEARTBEAT_RELIEF_TOOL: "/nonexistent.mjs", RMD_HEARTBEAT_RELIEF_PCT: "0", ...env },
    });
    assert.equal(beat.status, 0, beat.stderr);
    return parseHeartbeatPayload(beat.published)["disk_relief_verdict"];
  };
  const stuck = "FAILED: compiled_builds failed in 2 passes in a row";

  assert.equal(verdict(1, last(1, stuck)), stuck);
  assert.match(verdict(7, last(1, "ok"))!, /^FAILED: a disk has been short for .+ although the cleanup runs$/);
  assert.match(verdict(4)!, /^STALE: .+ no cleanup pass has ended for 3 hours$/, "no pass has ever ended");
  assert.equal(verdict(1, last(200, "ok")), "ok", "the last pass is old only because the disk had room since");
  assert.equal(verdict(7, last(1, stuck), { RMD_HEARTBEAT_RELIEF_PCT: "101" }), "ok", "a disk with room");
  assert.equal(verdict(7, last(1, stuck), { RMD_HEARTBEAT_RELIEF_TOOL: "" }) || "none", "none", "a host with no cleanup says nothing");
});

test("W1-T18034: the gardener pages once for a cleanup that fails and again only after it recovered", (t) => {
  const pages: Escalation[] = [];
  const steps: string[] = [];
  const stateDir = join(folder(t), "state");
  const beat = (verdict?: string): number => {
    runHostResourcePass({
      stateDir, clock: fixedClock(Date.parse("2026-12-22T12:00:00Z")), planOrigins: () => [], log: (step) => void steps.push(step),
      readHeartbeats: () => [{ host: "azure", payload: verdict === undefined ? "beat_host=azure\n" : `disk_relief_verdict=${verdict}\n` }],
      escalate: (page) => (pages.push(page), "https://issue/1"),
    });
    return pages.length;
  };
  const failed = "FAILED: compiled_builds failed in 2 passes in a row";

  assert.deepEqual([beat("ok"), beat(failed), beat(failed), beat(undefined), beat("STALE: no pass")], [0, 1, 1, 1, 1]);
  assert.match(pages[0]!.detail, /compiled_builds failed in 2 passes in a row/);
  assert.deepEqual([beat("ok"), beat(failed)], [1, 2]);
  assert.deepEqual(steps.filter((step) => /recovered|escalated/.test(step)), ["host_resource.escalated", "host_resource.recovered", "host_resource.escalated"]);
});
