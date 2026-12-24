// W1-T18015 — the daemon lowers every child it starts except the retro, which took CPU ahead of the reviews beside it.

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { runAutomatedRetroSubprocess } from "#src/lib/retro-subprocess.js";
import { RUN_CHILD_NICENESS, RUN_CHILD_PRIORITY_DEGRADED_STEP, type RunChildPriorityPorts } from "#src/lib/run-child.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { ContainedProcess } from "#src/lib/worker-containment.js";

const FIRED = { fire: true as const, reason: "merges" as const, mergesSinceMarker: 40, daysSinceMarker: 1 };
const FAKE_PID = 424_242;
type Row = Record<string, unknown> & { step: string };

/** One retro over a fake child that exits with `code`; the rows it wrote and the pids its group teardown got. */
async function fakeRetro(priority: RunChildPriorityPorts | undefined, code = 0): Promise<{ rows: Row[]; tornDown: number[] }> {
  const rows: Row[] = [];
  const tornDown: number[] = [];
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough() });
  await runAutomatedRetroSubprocess(FIRED, {
    spawn: () => {
      setTimeout(() => child.emit("exit", code, null), 20);
      return { process: child, pid: FAKE_PID } as unknown as ContainedProcess;
    },
    teardown: (pid) => tornDown.push(pid),
    log: (step, extra = {}) => { rows.push({ step, ...extra }); },
    now: () => 1_000,
    ...(priority === undefined ? {} : { priority }),
  });
  return { rows, tornDown };
}

const errno = (code: string): Error => Object.assign(new Error(`${code}: refused`), { code });

test("W1-T18015 criterion 1: the retro child is lowered to a run child's priority", async () => {
  const niced: Array<[number, number]> = [];
  const ioniced: Array<[string, readonly string[]]> = [];
  const { rows } = await fakeRetro({
    setPriority: (pid, niceness) => { niced.push([pid, niceness]); },
    ionice: "/fixture/ionice",
    runIonice: async (file, args) => { ioniced.push([file, args]); },
    noted: new Set(),
  });
  assert.deepEqual(niced, [[FAKE_PID, RUN_CHILD_NICENESS]]);
  assert.deepEqual(ioniced, [["/fixture/ionice", ["-c", "2", "-n", "7", "-p", String(FAKE_PID)]]]);
  assert.deepEqual(rows.map((row) => row.step), ["daemon.retro_subprocess.start", "daemon.retro_subprocess.terminal"]);
});

test("W1-T18015 criterion 1: a real retro child, started with no seam at all, reads back a run child's niceness", async (t) => {
  if (getPriority() >= RUN_CHILD_NICENESS) return t.skip("this process already runs at or below a run child's priority");
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t18015-`));
  try {
    const release = join(root, "release");
    const entrypoint = join(root, "child.mjs");
    // The child stays until the test has read its niceness, and gives up by itself if the test is gone.
    writeFileSync(entrypoint, `
      import { existsSync } from "node:fs";
      const until = Date.now() + 60_000;
      while (!existsSync(${JSON.stringify(release)}) && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 20));
    `);
    let read: number | undefined;
    await runAutomatedRetroSubprocess(FIRED, {
      entrypoint,
      outputDir: join(root, "state"),
      log: (step, extra = {}) => {
        if (step !== "daemon.retro_subprocess.start") return;
        try { read = getPriority(extra.child_pid as number); } finally { writeFileSync(release, ""); }
      },
    });
    assert.ok(existsSync(release), "the start row was written");
    assert.equal(read, RUN_CHILD_NICENESS);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T18015 criterion 2: a refused priority change does not stop the retro", async () => {
  const noted = new Set<string>();
  const refusing: RunChildPriorityPorts = {
    setPriority: () => { throw errno("EPERM"); },
    ionice: "/fixture/ionice",
    runIonice: async () => { throw errno("EACCES"); },
    noted,
  };
  const degraded = (rows: readonly Row[]) => rows.filter((row) => row.step === RUN_CHILD_PRIORITY_DEGRADED_STEP);
  const first = await fakeRetro(refusing);
  await sleep(0);
  assert.deepEqual(degraded(first.rows).map((row) => [row.how, row.child_pid]), [["nice", FAKE_PID], ["ionice", FAKE_PID]]);
  assert.equal(first.rows.find((row) => row.step === "daemon.retro_subprocess.terminal")?.outcome, "success");
  assert.deepEqual(first.tornDown, [FAKE_PID]);
  // The next retro of the same daemon meets the same refusal, notes nothing more, and still hands off.
  const second = await fakeRetro(refusing, 3);
  assert.deepEqual(degraded(second.rows), []);
  const terminal = second.rows.find((row) => row.step === "daemon.retro_subprocess.terminal");
  assert.deepEqual([terminal?.outcome, terminal?.handoff_reason], ["handed_off", "ci_not_concluded"]);
  assert.deepEqual(second.tornDown, [FAKE_PID]);
});
