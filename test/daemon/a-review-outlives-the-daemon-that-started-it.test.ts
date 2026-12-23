/**
 * W1-T18331 — a review finishes its work and frees its test slot after the daemon that started it exits.
 *
 * OBSERVED 2026-12-23: the site daemon parked at 10:13:59Z while its shadow review of pull request 567 waited for a test
 * slot. At 10:16:42Z the review took the slot, printed a line to a pipe with no reader, and ended with exit code 1. The
 * slot stayed taken, and every other review of the fleet waited behind it.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { outliveReader } from "#src/lib/flush-exit.js";
import { ghFailing, pathWith } from "#test/helpers/gh-stub.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const source = (file: string): string => JSON.stringify(join(REPO_ROOT, "src", file));

/** A daemon stand-in holds the only test slot, starts a review child whose stderr is a pipe that only it reads, as
 *  spawnRmdReviewForFreshTree does, and exits once the child waits in line. The child then takes the slot, and the
 *  acquisition prints its row, as it did on 2026-12-23. Neither process loads the whole run path: that took longer than a
 *  proof may take on a busy host. */
async function reviewAfterDaemonExit(t: TestContext, outlives: boolean): Promise<{ outcome: string; slots: string[] }> {
  const { dir } = ownedFixtureDir(t, "review-outlives-daemon");
  const outcome = join(dir, "outcome"), slots = join(dir, "slots"), waiting = join(dir, "waiting");
  mkdirSync(slots);
  writeFileSync(join(dir, "review.mts"), `
    import { writeFileSync } from "node:fs";
    import { outliveReader } from ${source("lib/flush-exit.ts")};
    import { acquireTestSlotAsync } from ${source("lib/test-slot.ts")};
    if (${outlives}) outliveReader(process.stderr);
    process.on("uncaughtExceptionMonitor", (error) => writeFileSync(${JSON.stringify(outcome)}, "ended by " + error.code));
    setTimeout(() => writeFileSync(${JSON.stringify(waiting)}, ""), 200);
    const slot = await acquireTestSlotAsync("review-vitest-proof", { dir: ${JSON.stringify(slots)}, slots: 1 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    slot.release();
    writeFileSync(${JSON.stringify(outcome)}, "finished");
  `);
  writeFileSync(join(dir, "daemon.mts"), `
    import { spawn } from "node:child_process";
    import { existsSync } from "node:fs";
    import { acquireTestSlotAsync } from ${source("lib/test-slot.ts")};
    await acquireTestSlotAsync("review-vitest-proof", { dir: ${JSON.stringify(slots)}, slots: 1 });
    spawn(process.execPath, ["--import", "tsx", ${JSON.stringify(join(dir, "review.mts"))}], { stdio: ["ignore", "ignore", "pipe"] }).stderr.resume();
    setTimeout(() => process.exit(1), 60_000).unref();
    while (!existsSync(${JSON.stringify(waiting)})) await new Promise((resolve) => setTimeout(resolve, 20));
    setTimeout(() => process.exit(0), 200);
  `);
  const daemon = spawn(process.execPath, ["--import", "tsx", join(dir, "daemon.mts")], { cwd: REPO_ROOT, stdio: "ignore" });
  assert.deepEqual(await once(daemon, "exit"), [0, null]);
  // Wait for the text, not the file: the write creates the file empty first.
  const reported = (): string => existsSync(outcome) ? readFileSync(outcome, "utf8") : "";
  for (let turn = 0; turn < 1_500 && reported() === ""; turn++) await sleep(20);
  return { outcome: reported(), slots: readdirSync(slots).filter((name) => /^slot-\d+\.json$/.test(name)) };
}

test("W1-T18331 a review whose daemon exited finishes its work and frees its test slot", async (t) => {
  const [listens, control] = await Promise.all([reviewAfterDaemonExit(t, true), reviewAfterDaemonExit(t, false)]);
  assert.deepEqual(listens, { outcome: "finished", slots: [] });
  // Positive control: the same review without the listener ends on its first line. Its slot is freed since W1-T18340.
  assert.equal(control.outcome, "ended by EPIPE");
});

test("W1-T18331 rmd review ignores a lost reader only when a fleet process started it", async (t) => {
  const { dir } = ownedFixtureDir(t, "review-lost-reader");
  // The probe asks which stderr error listener the command has as it ends, which it does at once: its gh answers with an
  // error. It does not emit an error, because a write or the last flush can still have a listener of its own, which takes
  // any error once. outliveReader's is the one that ignores only a lost reader.
  // It inherits nothing else: a fleet host's App settings would make the command mint a token first.
  const kept = ["TMPDIR", "NODE_V8_COVERAGE", "NODE_COMPILE_CACHE"].filter((name) => process.env[name] !== undefined);
  const env = { ...Object.fromEntries(kept.map((name) => [name, process.env[name]])), HOME: dir, PATH: pathWith(ghFailing()), RMD_SELF_SYNC_DONE: "1" };
  const outcomeOf = async (name: string, args: string[]): Promise<string> => {
    const outcome = join(dir, name), probe = join(dir, `${name}.mjs`);
    writeFileSync(probe, `
      import { writeFileSync } from "node:fs";
      const ends = (listener, code) => { try { listener(Object.assign(new Error("lost"), { code })); return false; } catch { return true; } };
      process.on("exit", () => {
        const outlives = process.stderr.listeners("error").some((listener) => !ends(listener, "EPIPE") && ends(listener, "ENOSPC"));
        writeFileSync(${JSON.stringify(outcome)}, outlives ? "goes on" : "ends by EPIPE");
      });
    `);
    const child = spawn(process.execPath, ["--import", "tsx", "--import", probe, join(REPO_ROOT, "src/run-task.ts"), "review", "567", ...args],
      { cwd: REPO_ROOT, stdio: "ignore", env });
    await once(child, "exit");
    return readFileSync(outcome, "utf8");
  };
  const [fleet, hand] = await Promise.all([outcomeOf("fleet", ["--exit-cause-file", join(dir, "cause")]), outcomeOf("hand", [])]);
  assert.equal(fleet, "goes on");
  assert.equal(hand, "ends by EPIPE", "a review run by hand ends with its reader, as before");
});

test("W1-T18331 only a lost reader is ignored, and any other stream error still ends the process", () => {
  const stream = new PassThrough();
  outliveReader(stream);
  assert.doesNotThrow(() => stream.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" })));
  assert.throws(() => stream.emit("error", Object.assign(new Error("no space"), { code: "ENOSPC" })), /no space/);
});
