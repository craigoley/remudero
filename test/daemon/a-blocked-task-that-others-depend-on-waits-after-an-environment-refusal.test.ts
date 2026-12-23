import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runDaemon } from "#src/lib/daemon.js";
import { hostIndependentDaemonDeps } from "#test/helpers/daemon-host-pins.js";
import { loadPlan, type Plan } from "#src/lib/plan.js";
import { ENVIRONMENTAL_BLOCK_COOLDOWN_MS, latestIndependentFailureBlock } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { RunResult } from "#src/lib/run-result.js";

// CONSOLE-T297 was refused by its worker isolation check, and CONSOLE-T298 depended on it. It started 1,814 runs from
// 2026-12-15 to 2026-12-18, about one every two minutes. Three tasks that nothing depended on stopped at 3 each.

const T0 = Date.parse("2026-12-15T13:56:00.000Z");
type Row = Record<string, unknown> & { step: string };

function planWithDependent(): Plan {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}environment-block-dependents-`));
  const task = (id: string, dependsOn: string) =>
    `- id: ${id}\n  title: ${id}\n  repo: remudero\n  type: implement\n  verify: auto\n  depends_on: [${dependsOn}]\n  status: queued\n`;
  try {
    writeFileSync(join(dir, "tasks.yaml"), task("A", "") + task("B", "A"));
    return loadPlan(join(dir, "tasks.yaml"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** A daemon over the two tasks, whose every run of A ends in `verdict` with no pull request, for `ticks` idle waits of `waitMs`. */
async function daemonOver(verdict: RunResult["verdict"], { ticks = 6, waitMs = 120_000 } = {}): Promise<{ ran: string[]; rows: Row[] }> {
  let now = T0;
  let waits = 0;
  const ran: string[] = [];
  const rows: Row[] = [];
  await runDaemon(planWithDependent(), {
    ...hostIndependentDaemonDeps(),
    now: () => new Date(now),
    refreshMerged: () => () => false,
    isOpenPr: () => undefined,
    isCreditIndeterminate: () => false,
    checkStop: () => (waits >= ticks || ran.length > ticks ? "the test ends here" : undefined),
    runOne: async (id: string) => {
      ran.push(id);
      now += 1000;
      return { taskId: id, runId: `${id}-run-${ran.length}`, merged: false, costUsd: 0.1, verdict };
    },
    sleep: async () => { waits++; now += waitMs; },
    log: (step: string, extra: Record<string, unknown> = {}) => rows.push({ ts: new Date(now).toISOString(), ...extra, step }),
  });
  return { ran, rows };
}

test("a task others depend on starts once after an environment refusal and then waits", async () => {
  for (const verdict of ["blocked_isolation", "blocked_containment"] as const) {
    const { ran, rows } = await daemonOver(verdict);
    assert.deepEqual(ran, ["A"], `${verdict}: one start in twelve minutes, and B still waits for A`);
    const blocked = rows.filter((row) => row.step === "dispatch.blocked_independent");
    assert.deepEqual(blocked.map((row) => [row.task_id, row.verdict, row.environmental, row.dependents]), [["A", verdict, true, ["B"]]], "the row names the blocked task");
  }
  const later = await daemonOver("blocked_isolation", { ticks: 2, waitMs: ENVIRONMENTAL_BLOCK_COOLDOWN_MS });
  assert.equal(later.ran.length, 2, "the wait ends: the task is offered again after the cooldown");
});

test("a deploy still releases a task others depend on before its wait is over", async () => {
  const { rows } = await daemonOver("blocked_isolation");
  const boot = (offsetMs: number, head: string) => ({ ts: new Date(T0 + offsetMs).toISOString(), task_id: "DAEMON", step: "daemon.boot", head_sha: head });
  const blocked = rows.filter((row) => row.step === "dispatch.blocked_independent");
  const history = [boot(-60_000, "aaaa"), ...blocked];
  const soon = T0 + 20 * 60_000;
  assert.equal(latestIndependentFailureBlock(history, "A", undefined, soon), true, "the ledger holds it for a restarted daemon too");
  assert.equal(latestIndependentFailureBlock([...history, boot(600_000, "aaaa")], "A", undefined, soon), true, "the same code changes nothing");
  assert.equal(latestIndependentFailureBlock([...history, boot(600_000, "bbbb")], "A", undefined, soon), false, "new code releases it");
});

test("a real failure of a task others depend on keeps its own path", async () => {
  const { ran, rows } = await daemonOver("failed", { ticks: 3 });
  assert.ok(ran.length > 1, "it is parked and re-armed as before");
  assert.ok(rows.some((row) => row.step === "daemon.block.rearmed" && row.reason === "no-open-pr"));
  assert.equal(rows.some((row) => row.step === "dispatch.blocked_independent"), false);
});
