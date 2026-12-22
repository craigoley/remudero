/**
 * W1-T17960: on a host that is never down to one lane, git maintenance waited for days. Its longest wait existed, but it
 * was judged after the load limit had already answered, so it could never end a wait. These drive the real controller and
 * the real rung; the clock, the survey, the lanes and the free memory are given.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { clockFromMillisFn } from "#src/lib/clock.js";
import * as maintenance from "#src/lib/object-reaper.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { maintenanceFreeMemoryMib, runRepositoryMaintenanceRung } from "#test/helpers/run-task-test.js";

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = Date.UTC(2026, 11, 22, 12), ROOMY = 9000;
const policy = { intervalMs: DAY, probeIntervalMs: 60_000, timeoutMs: 300_000, backoffMs: 60_000, maxBackoffMs: HOUR, maxFailures: 3, maxActiveLanes: 1 };
type Pass = { atHour: number; kind: string };

/** Surveys one store every hour for `hours`, always with 8 lanes at work, and returns each pass that ran and each row. */
async function busyFor(hours: number, opts: { marker?: string; freeMemoryMib?: (hour: number) => number | undefined }) {
  const store = gitRepo({ kind: "maintenance-busy", seedCommit: false });
  const passes: Pass[] = [], rows: Array<Record<string, unknown>> = [];
  let hour = 0, marker: string | null = opts.marker ?? null;
  const memory = opts.freeMemoryMib ?? (() => ROOMY);
  try {
    for (; hour <= hours; hour++) await maintenance.runRepositoryMaintenance(store.dir, join(store.dir, "state.json"), policy, (_step, fields) => rows.push(fields), {
      clock: clockFromMillisFn(() => NOW + hour * HOUR), random: () => 0, hostname: () => "h", listProcesses: () => [], bootMs: () => NOW,
      context: () => ({ activeLanes: 8, disk: "healthy", queueBusy: true, freeMemoryMib: memory(hour) }),
      survey: async (_repo, activeLanes, disk) => ({ readable: true, looseCount: 6000, looseBytes: 12_000, gcLog: marker, activeLanes, disk }),
      run: async (_repo, args) => { const kind = args.includes("--task=gc") ? "full" : "incremental"; passes.push({ atHour: hour, kind });
        if (kind === "full") marker = null; return { ok: true, stdout: "" }; },
    });
  } finally { store.cleanup(); }
  return { passes, rows };
}

test("W1-T17960 criterion 1: a store on a host that is never quiet gets its incremental pass once load has held it back a day", async () => {
  assert.deepEqual((await busyFor(24, {})).passes, [{ atHour: 24, kind: "incremental" }]);
});

test("W1-T17960 criterion 2: a store git has marked gets its full pass a day after the marker, though the host is never quiet", async () => {
  assert.deepEqual((await busyFor(24, { marker: "too many unreachable loose objects" })).passes, [{ atHour: 24, kind: "full" }]);
});

test("W1-T17960 criterion 3: a pass whose wait is over still waits for memory, and its row names the memory it saw", async () => {
  const { passes, rows } = await busyFor(27, { freeMemoryMib: (hour) => hour < 25 ? 5119 : hour === 25 ? undefined : 5120 });
  assert.deepEqual(passes, [{ atHour: 26, kind: "incremental" }]);
  const reasonAt = (hour: number) => String(rows[hour]!.reason);
  assert.equal(reasonAt(23), "incremental load limit");
  assert.match(reasonAt(24), /longest wait is over, but free memory is 5119 MiB, under 5120 MiB/);
  assert.match(reasonAt(25), /free memory is unread/);
  assert.equal(rows[24]!.free_memory_mib, 5119);
  assert.equal(rows[24]!.waiting_since, NOW);
});

test("W1-T17960 criterion 4: a finished pass starts the count again: the next one is due a day later and may wait one more", async () => {
  assert.deepEqual((await busyFor(24 + 48, {})).passes.map((pass) => pass.atHour), [24, 72]);
});

test("W1-T17960 criterion 5: the rung runs overdue stores one after another, never two at once", async () => {
  const root = gitRepo({ kind: "maintenance-overdue-root" });
  const dirs = [join(root.dir, "repos", "one"), join(root.dir, "repos", "two"), join(root.dir, "remudero")];
  mkdirSync(join(root.dir, "repos")); mkdirSync(join(root.dir, "state"));
  for (const dir of dirs) {
    const store = gitRepo({ kind: "maintenance-overdue" });
    store.git("repack", "-d"); // Git's own incremental pass refuses a store that holds no pack yet.
    renameSync(store.dir, dir);
    const state = `repository-maintenance-${createHash("sha256").update(dir).digest("hex").slice(0, 16)}.json`;
    writeFileSync(join(root.dir, "state", state), JSON.stringify({ nextEligibleAt: 0, nextSurveyAt: 0, failures: 0, escalated: false, waitingSince: 1 }));
  }
  const rows: string[] = [];
  await runRepositoryMaintenanceRung({ root: root.dir } as never, (step, fields) => rows.push(`${step.split(".")[1]} ${String(fields.repo)}`),
    { activeLanes: 8, disk: "unknown", queueBusy: true, freeMemoryMib: ROOMY });
  root.cleanup();
  assert.deepEqual(rows, dirs.flatMap((dir) => [`start ${dir}`, `complete ${dir}`]));
});

test("W1-T17960 criterion 6: the memory a pass may take is the host's or the container's, whichever is less", () => {
  assert.equal(maintenanceFreeMemoryMib(() => 9000, () => ({ headroomMib: 700, ceilingMib: 8820, workingSetMib: 8120 })), 700);
  assert.equal(maintenanceFreeMemoryMib(() => 600, () => ({ headroomMib: 700, ceilingMib: 8820, workingSetMib: 8120 })), 600);
  assert.equal(maintenanceFreeMemoryMib(() => 9000, () => ({ unbounded: true })), 9000);
  assert.equal(maintenanceFreeMemoryMib(() => { throw new Error("no meminfo"); }, () => ({ unbounded: true })), undefined);
  assert.ok((maintenanceFreeMemoryMib() ?? 1) > 0, "the real reading, on any host, is a number or absent");
});
