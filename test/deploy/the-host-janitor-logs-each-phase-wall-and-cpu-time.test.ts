/**
 * W1-T15655 — the host janitor logs one line per phase with its wall and CPU seconds. OBSERVED 2026-12-02 on the Azure
 * host: a 6-hourly pass ran 20+ minutes at about 0.6 cores, and its log named no phase, so no fix could aim at one.
 * Driven as the real deploy/rmd-host-cleanup.sh against the shared fixture.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { fixture, run } from "#test/helpers/host-cleanup-fixture.js";

const PHASE = /^rmd-host-cleanup: phase ([a-z-]+) wall ([0-9]+\.[0-9]{2})s (cpu ([0-9]+\.[0-9]{2})s|cpu unknown)$/;
const FULL = ["open-snapshot", "scratch", "tmp-roots", "coverage", "inflight-locks", "worktrees", "home-clones",
  "regenerable-caches", "shadowed-roots", "live-checkouts", "preserve-retire", "dumps", "transcripts", "preserved-copies",
  "codex-sessions", "agent-scratch", "watch", "retention"];

function phases(stdout: string): Array<{ name: string; wall: number; cpu?: number }> {
  return stdout.split("\n").flatMap((line) => {
    const m = PHASE.exec(line);
    return m ? [{ name: m[1]!, wall: Number(m[2]), ...(m[4] === undefined ? {} : { cpu: Number(m[4]) }) }] : [];
  });
}

test("W1-T15655 criterion 1: a full janitor pass logs every phase once, in order, with its wall and CPU seconds", () => {
  const fx = fixture();
  const r = run(fx);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const got = phases(r.stdout);
  assert.deepEqual(got.map((p) => p.name), FULL, r.stdout);
  for (const p of got) assert.ok(p.wall >= 0 && Number.isFinite(p.wall), `${p.name}: a wall time`);
  if (process.platform === "linux") assert.ok(got.every((p) => p.cpu !== undefined && p.cpu >= 0), "Linux reads CPU from /proc");
});

test("W1-T15655: a temporary-roots-only pass logs only the phases it runs", () => {
  const r = run(fixture(), { RMD_CLEANUP_ONLY_TMP: "1" });
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.deepEqual(phases(r.stdout).map((p) => p.name), ["open-snapshot", "scratch", "tmp-roots", "coverage", "inflight-locks", "retention"]);
});
