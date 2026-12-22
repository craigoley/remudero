import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { AUTOMATED_RETRO_OUTPUT_TAIL_BYTES, AutomatedRetroSubprocessError, runAutomatedRetroSubprocess } from "#src/lib/retro-subprocess.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const FIRED = { fire: true as const, reason: "merges" as const, mergesSinceMarker: 40, daysSinceMarker: 1 };
const fixtureRoot = (): string => mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}retro-outlives-`));

/** A real parent starts a real retro child and exits; the child then prints, as a retro does when it adds a worktree. */
async function outcomeAfterParentExit(withFiles: boolean): Promise<string> {
  const root = fixtureRoot();
  try {
    const outcome = join(root, "outcome");
    const child = join(root, "child.mjs");
    writeFileSync(child, `
      import { writeFileSync, writeSync } from "node:fs";
      import { execFileSync } from "node:child_process";
      const parent = Number(process.env.FIXTURE_PARENT);
      const alive = () => { try { process.kill(parent, 0); return true; } catch { return false; } };
      process.on("uncaughtExceptionMonitor", (error) => writeFileSync(${JSON.stringify(outcome)}, "ended by " + error.code));
      while (alive()) await new Promise((resolve) => setTimeout(resolve, 20));
      for (let i = 0; i < 3; i++) { console.log("adding the worktree"); console.error("adding the worktree"); await new Promise((resolve) => setTimeout(resolve, 20)); }
      execFileSync("sh", ["-c", "echo pushed; echo pushed >&2"], { stdio: ["ignore", "inherit", "inherit"] });
      writeFileSync(${JSON.stringify(outcome)}, "finished");
    `);
    const parent = join(root, "parent.mts");
    writeFileSync(parent, `
      import { runAutomatedRetroSubprocess } from ${JSON.stringify(join(REPO_ROOT, "src/lib/retro-subprocess.ts"))};
      void runAutomatedRetroSubprocess(${JSON.stringify(FIRED)}, {
        env: { ...process.env, FIXTURE_PARENT: String(process.pid) }, entrypoint: ${JSON.stringify(child)},
        ${withFiles ? `outputDir: ${JSON.stringify(join(root, "state"))},` : ""}
        log: (step) => { if (step === "daemon.retro_subprocess.start") setTimeout(() => process.exit(0), 50); },
      });
    `);
    const daemon = spawn(process.execPath, ["--import", "tsx", parent], { cwd: REPO_ROOT, stdio: "ignore" });
    assert.deepEqual(await once(daemon, "exit"), [0, null]);
    // Wait for the text, not the file: the child's write creates the file empty first.
    const reported = (): string => existsSync(outcome) ? readFileSync(outcome, "utf8") : "";
    for (let turn = 0; turn < 1_500 && reported() === ""; turn++) await sleep(20);
    assert.notEqual(reported(), "", "the child reported no outcome");
    return reported();
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T17959: a retro whose daemon exits keeps printing and finishes", async () => {
  assert.equal(await outcomeAfterParentExit(true), "finished");
  // Positive control: the same child behind a pipe is ended by its first print, so the test sees the fault it guards.
  assert.equal(await outcomeAfterParentExit(false), "ended by EPIPE");
});

test("W1-T17959: a failed retro's row still carries the redacted, bounded end of both outputs", async () => {
  const root = fixtureRoot();
  try {
    const child = join(root, "child.mjs");
    writeFileSync(child, `
      import { writeSync } from "node:fs";
      writeSync(1, "x".repeat(${4 * AUTOMATED_RETRO_OUTPUT_TAIL_BYTES}) + " out-end " + process.env.FIXTURE_TOKEN);
      writeSync(2, "err-end " + process.env.FIXTURE_TOKEN);
      process.exitCode = 7;
    `);
    const state = join(root, "state");
    mkdirSync(state);
    writeFileSync(join(state, "last-retro-stderr.log"), "an earlier retro's output");
    const rows: Array<Record<string, unknown>> = [];
    await assert.rejects(runAutomatedRetroSubprocess(FIRED, {
      env: { ...process.env, FIXTURE_TOKEN: "fixture-secret-value" }, entrypoint: child, outputDir: state,
      log: (step, extra) => rows.push({ step, ...extra }),
    }), AutomatedRetroSubprocessError);
    const terminal = rows.find((row) => row.step === "daemon.retro_subprocess.terminal")!;
    assert.equal(terminal.exit_code, 7);
    assert.match(String(terminal.stdout_tail), /x out-end \[REDACTED\]$/);
    assert.equal(terminal.stderr_tail, "err-end [REDACTED]");
    assert.ok(Buffer.byteLength(String(terminal.stdout_tail)) <= AUTOMATED_RETRO_OUTPUT_TAIL_BYTES);
    assert.equal(statSync(join(state, "last-retro-stdout.log")).mode & 0o777, 0o600);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T17959: a retro whose output files cannot be opened fails by name and starts nothing", async () => {
  const root = fixtureRoot();
  try {
    mkdirSync(join(root, "last-retro-stderr.log"));
    const rows: Array<Record<string, unknown>> = [];
    let starts = 0;
    await assert.rejects(runAutomatedRetroSubprocess(FIRED, { outputDir: root, log: (step, extra) => rows.push({ step, ...extra }),
      spawn: () => { starts++; throw new Error("nothing may start"); } }), AutomatedRetroSubprocessError);
    assert.equal(starts, 0, "the files are opened before the retro starts");
    assert.deepEqual(rows.map((row) => [row.step, row.failure_class]), [["daemon.retro_subprocess.terminal", "spawn_error"]]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
