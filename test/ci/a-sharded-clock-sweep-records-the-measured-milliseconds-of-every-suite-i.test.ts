import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// @ts-ignore executable sweep module has no declaration file.
import { main, SWEEP_SHIFT_DAYS } from "#scripts/clock-sweep.mjs";

function measuredShard(durations: number[]) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-shard-measurement-"));
  const path = join(dir, "results.json");
  const suites = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot"];
  const selected = ["echo", "charlie", "alpha"];
  const runs: string[] = [];
  let clock = 1000;
  try {
    const code = main({
      argv: ["--shard", "1/2", "--results-out", path],
      derive: () => suites,
      allSuites: () => suites,
      touchedAt: () => new Map(selected.map((suite, index) => [suite, 3 - index])),
      now: () => clock,
      run: (suite: string, days: number) => {
        if (days === SWEEP_SHIFT_DAYS) {
          runs.push(suite);
          clock += durations[selected.indexOf(suite)]!;
        } else {
          clock += 5000;
        }
        return { failed: suite === "charlie", output: "" };
      },
      readSuite: () => "",
      log: () => {},
      write: () => { clock += 100; },
    });
    return {
      code,
      runs,
      file: JSON.parse(readFileSync(path, "utf8")) as {
        ran: string[];
        unreached: string[];
        elapsedMs: number;
        results: Array<{ suite: string; failed: boolean; ms: number }>;
      },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T17335 criterion 1: a shard results file records the measured milliseconds of every suite it ran", () => {
  const { code, runs, file } = measuredShard([23, 41, 17]);
  assert.equal(code, 0);
  assert.deepEqual(runs, ["echo", "charlie", "alpha"]);
  assert.deepEqual(file.ran, runs);
  assert.deepEqual(file.unreached, []);
  assert.deepEqual(file.results, [
    { suite: "echo", failed: false, ms: 23 },
    { suite: "charlie", failed: true, ms: 41 },
    { suite: "alpha", failed: false, ms: 17 },
  ]);
});

test("W1-T17335 criterion 2: each recorded milliseconds value is the clock difference across that suite's own run", () => {
  for (const durations of [[13, 0, 47], [101, 29, 3]]) {
    const { file } = measuredShard(durations);
    assert.deepEqual(file.results.map((row) => row.ms), durations);
    assert.equal(file.elapsedMs, durations.reduce((sum, ms) => sum + ms, 0) + 300 + 5000,
      "progress output and failing-suite fuse probes contribute only to the shard total");
  }
});
