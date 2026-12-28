import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
// @ts-expect-error -- plain .mjs script, no type declarations
import * as flakeScreen from "#scripts/flake-screen.mjs";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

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

test("W1-T18876 criterion 1: each run start logs its file, free memory and live copies", async () => {
  const files = ["test/ci/suites/check-flake-screen.test.ts", "test/the-flake-screen-sizes-its-budget-from-the-coverage-shard-count.test.ts"];
  for (const concurrency of [1, 3]) {
    const lines: string[] = [];
    const starts: string[] = [];
    const liveCounts: number[] = [];
    let live = 0;
    let clock = 0;
    const status = await flakeScreen.main(["--shard", "1"], {
      env: { GITHUB_BASE_REF: "main" },
      root: REPO_ROOT,
      spawn: () => ({ status: 0, stdout: files.join("\n") }),
      log: (line: string) => void lines.push(line),
      budgetMs: 100,
      concurrency,
      now: () => clock,
      freeMemory: () => HOST_FREE - live * GIB,
      runFile: async (file: string) => {
        const expected = `flake-screen: starting ${file} — ${(HOST_FREE - live * GIB) / 2 ** 20} MiB free, ${live + 1} live copies.`;
        assert.equal(lines.at(-1), expected, "the reading is logged before this run starts");
        starts.push(expected);
        liveCounts.push(++live);
        clock += 10;
        await Promise.resolve();
        live--;
        return { ok: true, output: "ok 1" };
      },
    });
    assert.equal(status, 0);
    assert.deepEqual(lines.filter((line) => line.startsWith("flake-screen: starting ")), starts, "exactly one line per run");
    assert.ok(starts.length > files.length, "repeated runs are logged too");
    assert.ok(files.every((file) => starts.some((line) => line.includes(file))));
    assert.equal(Math.max(...liveCounts), concurrency, "live copies include this run and the runs still active beside it");
    if (concurrency > 1) assert.deepEqual(liveCounts.slice(0, files.length), [1, 1], "each measured solo run is logged");
  }
});

test("W1-T18876 criterion 2: memoryWidth keeps the width free memory holds, never below one", () => {
  for (const [concurrency, free, bytes, width] of [
    [8, 16 * GIB, 0, 8],
    [8, 16 * GIB, -1, 8],
    [8, 16 * GIB, GIB / 4, 8],
    [8, 16 * GIB, 3 * GIB, 4],
    [8, 16 * GIB - 1, 3 * GIB, 3],
    [8, 16 * GIB, 20 * GIB, 1],
    [8, 0, GIB, 1],
    [1, 16 * GIB, GIB, 1],
  ]) {
    assert.equal(flakeScreen.memoryWidth(concurrency, free, bytes), width);
  }
});

test("W1-T18876 criterion 3: a real failing run still fails the screen with its failure line", () => {
  const dir = mkdtempSync(join(REPO_ROOT, "test", ".tmp-w1-flake-log-"));
  try {
    const file = relative(REPO_ROOT, join(dir, "red.test.ts"));
    writeFileSync(join(REPO_ROOT, file), 'import { test } from "node:test";\ntest("actual failing flake probe", () => { throw new Error("intentional flake failure"); });\n');
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { main } from "#scripts/flake-screen.mjs";
      process.exitCode = await main(["--shard", "1"], {
        env: { GITHUB_BASE_REF: "main" },
        spawn: () => ({ status: 0, stdout: ${JSON.stringify(file)} }),
        budgetMs: 0,
        concurrency: 1,
      });
    `], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
    });
    assert.equal(child.status, 1, `${child.stdout}\n${child.stderr}`);
    assert.match(child.stdout, /not ok 1 - actual failing flake probe/);
    assert.match(child.stdout, /intentional flake failure/);
    assert.ok(child.stdout.includes(`FLAKE-SCREEN: ${file} failed after 0 passing run(s)`), child.stdout);
    const start = child.stdout.split("\n").filter((line) => line.startsWith("flake-screen: starting "));
    assert.equal(start.length, 1, child.stdout);
    assert.ok(start[0].startsWith(`flake-screen: starting ${file} — `));
    assert.match(start[0], /\d+ MiB free, 1 live copies\.$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
