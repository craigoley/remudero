import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as flakeScreen from "#scripts/flake-screen.mjs";

// The recorded round: pull request #21093 at ade9fc58a. The screen logged "1 added test file(s), 8 at
// a time, for 883s (the predicted coverage makespan of 916s, less 33s this job already ran)", then the
// runner received a shutdown signal and the job exited 143. The ledger holds no memory reading, so the
// host and per-run sizes below are the replay's model.
const ADDED = "test/sweep/the-three-light-pass-sweep-suites-pass-seven-days-from-now.test.ts";
const GIB = 2 ** 30;
const HOST_FREE = 16 * GIB;
const RUN_BYTES = 3 * GIB;

/** Replays the round on a host that is shut down once the runs it holds outgrow its free memory. */
async function replay(failingRun?: number) {
  const root = mkdtempSync(join(tmpdir(), "rmd-flake-replay-"));
  try {
    mkdirSync(join(root, "test", "sweep"), { recursive: true });
    writeFileSync(join(root, ADDED), "");
    const lines: string[] = [];
    let live = 0;
    let peak = 0;
    let runs = 0;
    let clock = 0;
    const runFile = async () => {
      const n = ++runs;
      peak = Math.max(peak, ++live);
      clock += 60_000;
      const shutDown = live * RUN_BYTES > HOST_FREE;
      await sleep(250);
      live--;
      if (shutDown) return { ok: false, output: "##[error]The runner has received a shutdown signal." };
      return n === failingRun ? { ok: false, output: "not ok 1 - a real race" } : { ok: true, output: "ok 1" };
    };
    const status = await flakeScreen.main(["--shard", "1"], {
      env: { GITHUB_BASE_REF: "main" },
      root,
      spawn: () => ({ status: 0, stdout: `${ADDED}\n` }),
      log: (line: string) => void lines.push(line),
      budgetMs: 883_000,
      concurrency: 8,
      runFile,
      now: () => clock,
      freeMemory: () => HOST_FREE - live * RUN_BYTES,
    });
    return { status, peak, runs, text: lines.join("\n") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T16863: check:flake-screen is prevented, not retried", async () => {
  const round = await replay();
  assert.equal(round.status, 0, round.text);
  assert.equal(round.peak, 4, "the copies the host can hold still run side by side");
  assert.ok(round.runs > 4, "the added file is still run again and again");
  assert.match(round.text, /4 at a time, not 8 — one run of test\/sweep\/.* takes 3072 MiB of 16384 MiB free/);
});

test("W1-T16863: a failure the remedy does not heal still gets its fix round", async () => {
  const round = await replay(3);
  assert.match(round.text, /4 at a time, not 8/);
  assert.equal(round.status, 1, "a red screen is what dispatches the fix round");
  assert.match(round.text, /not ok 1 - a real race[\s\S]*FLAKE-SCREEN: .* failed after \d+ passing run\(s\)/);
});

test("the width narrows only when copies would outgrow free memory, and never below one", () => {
  assert.equal(flakeScreen.memoryWidth(8, 16 * GIB, 0), 8, "a run too small to be seen leaves the load alone");
  assert.equal(flakeScreen.memoryWidth(8, 16 * GIB, GIB / 4), 8);
  assert.equal(flakeScreen.memoryWidth(8, 16 * GIB, 20 * GIB), 1);
});
