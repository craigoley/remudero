/**
 * W1-T18486: on 2026-12-23 a retro's check wrote its start row and then nothing for over 25 minutes. Two waits could do that: the one
 * for the shared test slot, which wrote only to stderr and ignored a recycle's PAUSE, and the one for the output pipes of a
 * command that had already exited, which had no end.
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { runRetroPrepublishCommand, runRetroPrepublishPreflight, type RetroPrepublishRunner } from "#src/lib/retro-preflight.js";
import { acquireTestSlot, type TestSlotOptions } from "#src/lib/test-slot.js";
import { testSlotQueueDir } from "#src/lib/test-slot-queue.js";
import { withTempDir } from "#src/lib/tmp.js";

const PASS = "# tests 1\n# pass 1\n# fail 0\n";
type Row = { step: string; extra: Record<string, unknown> };

function check(slots: Omit<TestSlotOptions, "sleep">, rows: Row[], onSuites: () => void, signal?: AbortSignal) {
  const run: RetroPrepublishRunner = (_command, args) => {
    if (args.includes("--list-plan-reading-suites")) return { status: 0, signal: null, stdout: "test/a.test.ts\n", stderr: "" };
    onSuites();
    return { status: 0, signal: null, stdout: PASS, stderr: "" };
  };
  return runRetroPrepublishPreflight({
    worktreePath: "/tmp/retro-worktree", provenance: { model: "test", effort: "test", sessionId: "test" }, remotePrExisted: false,
    repair: async () => assert.fail("nothing to repair"), regenerateHarnessArtifacts: () => {},
    log: (step, extra) => rows.push({ step, extra }), ...(signal ? { signal } : {}), deps: { run, testSlot: slots },
  });
}

const until = async (ready: () => boolean): Promise<void> => {
  while (!ready()) await new Promise((resolve) => setTimeout(resolve, 5));
};
const waits = (rows: Row[]): Record<string, unknown>[] => rows.filter((row) => row.step === "retro.preflight_slot_wait").map((row) => row.extra);

test("W1-T18486: a check that waits for the test slot says so in the ledger, and says when the wait ended", { timeout: 60_000 }, async (t) => {
  await withTempDir("retro-slot-wait", async (dir) => {
    // No injected log: the slot's own lines still reach stderr.
    const stderr: string[] = [];
    t.mock.method(process.stderr, "write", (line: string) => { stderr.push(line); return true; });
    const slots = { dir: join(dir, "slots"), slots: 1, load: () => ({ cores: 8, load1: 0 }), memoryHeadroom: () => undefined, pollMs: 5, queue: true };
    const other = acquireTestSlot("someone-elses-tests", { ...slots, log: () => {} });
    const rows: Row[] = [];
    let ran = 0;
    const pending = check(slots, rows, () => { ran += 1; });
    await until(() => waits(rows).length > 0);
    assert.equal(ran, 0, "no test runs while the slot is held");
    const { holders, ...waiting } = waits(rows)[0]!;
    assert.deepEqual(waiting, { attempt: 1, state: "waiting", position: 1, ahead: [] });
    assert.match(String(holders), /someone-elses-tests/, "the row names who holds the slot");
    other.release();

    assert.equal((await pending).ok, true);
    assert.equal(ran, 1);
    assert.equal(waits(rows).length, 2);
    assert.equal(waits(rows)[1]!.state, "ended");
    assert.equal(waits(rows)[1]!.outcome, "acquired");
    assert.ok(stderr.some((line) => line.includes("test_slot.waiting")));
  });
});

test("W1-T18486: a recycle PAUSE ends the wait for the test slot as a yield, and leaves the line", { timeout: 60_000 }, async () => {
  await withTempDir("retro-slot-wait", async (dir) => {
    const slotDir = join(dir, "slots");
    const slots = { dir: slotDir, slots: 1, load: () => ({ cores: 8, load1: 0 }), memoryHeadroom: () => undefined, pollMs: 5, queue: true, log: () => {} };
    const other = acquireTestSlot("someone-elses-tests", slots);
    const rows: Row[] = [];
    const recycle = new AbortController();
    const pending = check(slots, rows, () => assert.fail("a check that yielded runs no test"), recycle.signal);
    await until(() => waits(rows).length > 0);
    // The last ticket to go takes the queue directory with it.
    const tickets = (): string[] => existsSync(testSlotQueueDir(slotDir)) ? readdirSync(testSlotQueueDir(slotDir)).filter((name) => /^\d{16}-/.test(name)) : [];
    assert.equal(tickets().length, 1, "it stands in the line");
    recycle.abort("container recycle");

    assert.deepEqual(await pending, { ok: false, attempts: 1, suiteCount: 1, repaired: false, yielded: true, detail: "container recycle" });
    assert.equal(rows.some((row) => row.step === "retro.preflight_failed"), false, "a yield is no strike");
    const { waited_ms: waitedMs, ...ended } = waits(rows).at(-1)!;
    assert.deepEqual(ended, { attempt: 1, state: "ended", outcome: "yielded" }, "the wait it cut short has an end row");
    assert.equal(typeof waitedMs, "number");
    assert.deepEqual(tickets(), [], "its ticket is gone");
    assert.equal(existsSync(join(slotDir, "slot-1.json")), true, "the other holder keeps its slot");
    other.release();
  });
});

test("W1-T18486: a wait for the test slot that a fault cuts short is ledgered as ended too", { timeout: 60_000 }, async () => {
  await withTempDir("retro-slot-wait", async (dir) => {
    let polls = 0;
    const load = (): { cores: number; load1: number } => {
      if (polls++ > 3) throw new Error("no load reading");
      return { cores: 8, load1: 0 };
    };
    const slots = { dir: join(dir, "slots"), slots: 1, load: () => ({ cores: 8, load1: 0 }), memoryHeadroom: () => undefined, pollMs: 5, queue: true, log: () => {} };
    const other = acquireTestSlot("someone-elses-tests", slots);
    const rows: Row[] = [];
    await check({ ...slots, load }, rows, () => assert.fail("no slot, no test")).then(() => undefined, () => undefined);
    other.release();
    assert.deepEqual(waits(rows).map((row) => [row.state, row.outcome]), [["waiting", undefined], ["ended", "failed"]]);
  });
});

test("W1-T18486: a finished command is not kept waiting, or called a hang, by a process that left its group with the pipes open", { timeout: 60_000 }, async () => {
  await withTempDir("retro-pipe-holder", async (dir) => {
    const pidFile = join(dir, "pid");
    const source = `const c = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], ` +
      `{ detached: true, stdio: ["ignore", "inherit", "inherit"] }); c.unref(); ` +
      `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); console.log("# pass 1");`;
    try {
      const result = await runRetroPrepublishCommand(process.execPath, ["-e", source],
        { cwd: dir, encoding: "utf8", maxBuffer: 1_000_000, timeout: 3_000, totalBackstopMs: 4_000, env: { ...process.env, NODE_V8_COVERAGE: "" } });
      assert.deepEqual(result, { status: 0, signal: null, stdout: "# pass 1\n", stderr: "" }, "its own exit is the verdict, with no time limit reported");
      assert.doesNotThrow(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0), "the other process still holds the pipes");
    } finally {
      process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    }
  });
});
