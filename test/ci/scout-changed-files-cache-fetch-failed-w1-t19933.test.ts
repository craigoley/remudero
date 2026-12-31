import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createChangedFilesCache } from "#src/lib/changed-files-cache.js";
import { appendLedger } from "#src/lib/ledger.js";
import { installSpawnHelper, installedSpawnHelper, type SpawnRequest, type SpawnResult } from "#src/lib/spawn-helper.js";
import { withTempDir } from "#src/lib/tmp.js";

const prUrl = "https://github.com/o/r/pull/17";
const failureEvent = "changed_files_cache.fetch_failed";
const stopped: SpawnResult = {
  via: "helper", sync_ms: 0, exitCode: null, signal: "SIGTERM", timedOut: true,
  stdout: "partial.ts\n", stderr: "",
};

function pullFilesChild(t: TestContext, afterTimeout: SpawnResult) {
  let calls = 0;
  const run = t.mock.fn(async ({ file, args, timeoutMs }: SpawnRequest): Promise<SpawnResult> => {
    assert.equal(file, "gh");
    assert.deepEqual(args, ["api", "--paginate", "repos/o/r/pulls/17/files", "--jq", ".[].filename"]);
    assert.equal(timeoutMs, 60_000);
    calls += 1;
    return calls === 1 ? stopped : afterTimeout;
  });
  const previous = installedSpawnHelper();
  installSpawnHelper({ pid: undefined, unhealthy: () => undefined, run, noteDirect() {}, stop() {} });
  t.after(() => installSpawnHelper(previous));
  return run.mock;
}

test("W1-T19933: changed_files_cache.fetch_failed no longer recurs", async (t) => {
  const child = pullFilesChild(t, { via: "helper", sync_ms: 0, exitCode: 0, signal: null, stdout: "src/recovered.ts\n", stderr: "" });
  await withTempDir("cf", async (root) => {
    const log = t.mock.fn();
    const cache = createChangedFilesCache(root, "o", "r", { log });
    assert.equal(cache.lookup(prUrl, "OPEN"), undefined);
    await cache.settle();

    assert.equal(child.callCount(), 2);
    assert.deepEqual(cache.lookup(prUrl, "OPEN"), ["src/recovered.ts"]);
    assert.equal(log.mock.callCount(), 0);
  });
});

test("W1-T19933: only a loop-bounded timeout retries the pull-files read", async (t) => {
  const failure = new Error("GitHub API refused the request");
  const child = t.mock.fn(async (): Promise<SpawnResult> => {
    throw failure;
  });
  const previous = installedSpawnHelper();
  installSpawnHelper({ pid: undefined, unhealthy: () => undefined, run: child, noteDirect() {}, stop() {} });
  t.after(() => installSpawnHelper(previous));
  await withTempDir("cf", async (root) => {
    const log = t.mock.fn();
    const cache = createChangedFilesCache(root, "o", "r", { log });
    assert.equal(cache.lookup(prUrl, "OPEN"), undefined);
    await cache.settle();

    assert.equal(child.mock.callCount(), 1);
    assert.equal(log.mock.calls.filter((call) => call.arguments[0] === failureEvent).length, 1);
    assert.match(log.mock.calls[0]?.arguments[1]?.error ?? "", /GitHub API refused the request/);
  });
});

test("W1-T19933: the symptom is still recorded when its failure occurs", async (t) => {
  const child = pullFilesChild(t, stopped);
  await withTempDir("cf", async (root) => {
    const ledger = join(root, "ledger.ndjson");
    const cache = createChangedFilesCache(root, "o", "r", {
      log: (step, extra) => appendLedger(ledger, { run_id: "test-run", task_id: "W1-T19933", step, ...extra }),
    });
    assert.equal(cache.lookup(prUrl, "OPEN"), undefined);
    await cache.settle();

    assert.equal(child.callCount(), 2);
    const rows = readFileSync(ledger, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].step, failureEvent);
    assert.equal(rows[0].repository, "o/r");
    assert.equal(rows[0].pr, "17");
    assert.match(rows[0].error, /stopped by SIGTERM at its 60000ms loop-available budget/);
    assert.equal(cache.lookup(prUrl, "OPEN"), undefined);
    await cache.settle();
    assert.equal(child.callCount(), 2);
  });
});
