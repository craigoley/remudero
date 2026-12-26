import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-expect-error untyped executable script
import { main as sweep, SWEEP_SHIFT_DAYS } from "#scripts/clock-sweep.mjs";
// @ts-expect-error untyped executable script
import { main as aggregate } from "#scripts/clock-sweep-aggregate.mjs";

const suites = ["alpha", "bravo", "charlie"];
type Snapshot = {
  version: number; shard: number; of: number; candidates: number; runnable: number;
  order: string; elapsedMs: number; ran: string[]; unreached: string[];
  results: { suite: string; failed: boolean; ms: number }[];
  drift: { suite: string; fuse: number; titles: string[]; detail: string }[];
  complete: boolean;
};

function options(path: string) {
  return {
    argv: ["--shard", "1/1", "--results-out", path],
    derive: () => suites,
    allSuites: () => suites,
    touchedAt: () => new Map(),
    readSuite: () => "",
    artifacts: new Map(),
    log: () => {},
    write: () => {},
  };
}

function directory(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-shard-checkpoints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("W1-T17336 criterion 1: a shard results file is on disk before the next suite of its slice starts", (t) => {
  const dir = directory(t);
  const path = join(dir, "clock-sweep-shard-1.json");
  const inodes: number[] = [];
  let done = 0;
  let clock = 0;
  assert.equal(sweep({
    ...options(path),
    now: () => clock,
    run: () => {
      if (done > 0) {
        const file = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
        assert.equal(file.complete, false);
        assert.deepEqual(file.ran, suites.slice(0, done));
        assert.deepEqual(file.results.map((r) => r.ms), Array(done).fill(23));
      }
      done++;
      clock += 23;
      return { failed: false };
    },
    write: () => { inodes.push(statSync(path).ino); },
  }), 0);
  assert.equal(done, 3);
  inodes.push(statSync(path).ino);
  assert.equal(inodes.length, 4);
  for (let i = 1; i < inodes.length; i++) {
    assert.notEqual(inodes[i - 1], inodes[i], "each document replaces the file by rename");
  }
  assert.deepEqual(readdirSync(dir), ["clock-sweep-shard-1.json"]);
});

test("W1-T17336 criterion 2: a mid-loop results file is marked incomplete and names every suite not yet run as unreached", () => {
  const writes: Snapshot[] = [];
  const ordered = ["charlie", "alpha", "bravo"];
  let clock = 1000;
  assert.equal(sweep({
    ...options("checkpoint.json"),
    touchedAt: () => new Map([["charlie", 30], ["alpha", 20], ["bravo", 10]]),
    now: () => clock,
    run: () => { clock += 17; return { failed: false }; },
    writeJson: (path: string, value: Snapshot) => {
      assert.equal(path, "checkpoint.json");
      writes.push(JSON.parse(JSON.stringify(value)) as Snapshot);
    },
  }), 0);
  assert.equal(writes.length, 4, "one checkpoint per suite and one final document");
  for (const [index, file] of writes.slice(0, -1).entries()) {
    assert.equal(file.complete, false);
    assert.deepEqual(file.ran, ordered.slice(0, index + 1));
    assert.deepEqual(file.unreached, ordered.slice(index + 1));
    assert.deepEqual(file.results, file.ran.map((suite) => ({ suite, failed: false, ms: 17 })));
    assert.deepEqual(file.drift, []);
    assert.equal(file.elapsedMs, (index + 1) * 17);
  }
  assert.equal(writes.at(-1)!.complete, true);
});

test("W1-T17336 criterion 3: a finished shard file keeps every field it has today and adds complete true", (t) => {
  const path = join(directory(t), "clock-sweep-shard-1.json");
  let clock = 1000;
  assert.equal(sweep({
    ...options(path),
    now: () => clock,
    run: (suite: string, days: number) => {
      clock += days === SWEEP_SHIFT_DAYS ? 20 : 7;
      return { failed: suite === "bravo" && days >= 7, output: "" };
    },
    write: () => { clock += 5; },
  }), 0);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
    version: 1, shard: 1, of: 1, candidates: 3, runnable: 3,
    order: "newest-touched first", elapsedMs: 96,
    ran: suites, unreached: [],
    results: suites.map((suite) => ({ suite, failed: suite === "bravo", ms: 20 })),
    drift: [{ suite: "bravo", fuse: 7, titles: [], detail: "" }],
    complete: true,
  });
});

test("W1-T17336 criterion 4: the merge fails and names an incomplete shard rather than classifying its partial results", () => {
  for (const failing of [false, true]) {
    const writes: Snapshot[] = [];
    sweep({
      ...options("checkpoint.json"),
      run: (suite: string, days: number) => ({ failed: failing && suite === "alpha" && days >= 7 }),
      writeJson: (_path: string, value: Snapshot) => writes.push(JSON.parse(JSON.stringify(value)) as Snapshot),
    });
    assert.equal(writes.length, 4);
    for (const file of writes.slice(0, -1)) {
      assert.equal(file.complete, false);
      const lines: string[] = [];
      assert.equal(aggregate({
        argv: ["--dir", "d", "--shards", "1"],
        derive: () => suites, readSuite: () => "", readFile: () => JSON.stringify(file),
        ceiling: 0, recorded: [], log: (line: string) => lines.push(line),
      }), 1, "even the checkpoint with no unreached suites is incomplete until drift probes finish");
      const text = lines.join("\n");
      assert.match(text, /INCOMPLETE SHARD 1\/1/);
      const diagnostic = lines.find((line) => line.includes("INCOMPLETE SHARD 1/1"));
      assert.ok(diagnostic);
      for (const suite of file.unreached) assert.ok(diagnostic.includes(suite));
      assert.doesNotMatch(text, /PASS —|WALL-CLOCK DRIFT|NEW DRIFT|MISSING SHARD/);
    }
    const lines: string[] = [];
    assert.equal(aggregate({
      argv: ["--dir", "d", "--shards", "1"],
      derive: () => suites, readSuite: () => "", readFile: () => JSON.stringify(writes.at(-1)),
      ceiling: 0, recorded: [], log: (line: string) => lines.push(line),
    }), failing ? 1 : 0);
    assert.match(lines.join("\n"), failing ? /NEW DRIFT/ : /PASS — 3 suite\(s\)/);
  }
});

test("a SIGKILL leaves the preceding suite's checkpoint readable", (t) => {
  const path = join(directory(t), "clock-sweep-shard-1.json");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { main } from "#scripts/clock-sweep.mjs";
    let clock = 0;
    main({
      argv: ["--shard", "1/1", "--results-out", process.argv[1]],
      derive: () => ["alpha", "bravo"], allSuites: () => ["alpha", "bravo"],
      touchedAt: () => new Map(), now: () => clock,
      log: () => {}, write: () => {},
      run: (suite) => {
        if (suite === "bravo") process.kill(process.pid, "SIGKILL");
        clock += 42;
        return { failed: false };
      },
    });
  `, path], {
    cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000,
    env: { ...process.env, NODE_V8_COVERAGE: "" },
  });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, "SIGKILL", child.stderr);
  const file = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  assert.equal(file.complete, false);
  assert.deepEqual(file.ran, ["alpha"]);
  assert.deepEqual(file.unreached, ["bravo"]);
  assert.deepEqual(file.results, [{ suite: "alpha", failed: false, ms: 42 }]);
  assert.equal(file.elapsedMs, 42);
});
