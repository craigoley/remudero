import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { spawnCodexWorker } from "#src/lib/worker-provider.js";

/**
 * 2026-12-13: the daemon exited 1 at 06:00Z on an unhandled `write EPIPE` thrown from spawnCodexWorkerInPrivateTemp's
 * prompt write. A Codex that exits before it reads its prompt closes the pipe, the write fails, and the stdin stream's
 * 'error' event had no listener, so Node threw it and the whole daemon died. The worker's own exit is the outcome.
 */

function epipeStdin(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback(Object.assign(new Error("write EPIPE"), { code: "EPIPE", errno: -32, syscall: "write" }));
    },
  });
}

test("2026-12-13: a codex worker that exits before reading its prompt fails its run and leaves the daemon running", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}codex-epipe-`));
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => { uncaught.push(error); };
  process.prependListener("uncaughtException", onUncaught);
  try {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin: epipeStdin(), stdout, stderr });
    const run = spawnCodexWorker(
      {
        workerHome: mkdtempSync(join(root, "home-")),
        cwd: root,
        prompt: "probe",
        settingsFile: join(process.cwd(), "settings", "worker.json"),
        tools: ["Bash"],
        containment: { spawn: () => ({ process: child as never, pid: 41_002 }), teardown: () => {} },
      },
      { claudeBin: "/unused/claude", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6.1-sol", codexHome: join(root, "codex-home") } },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    stdout.end();
    stderr.end();
    child.emit("exit", 1);
    const outcome = await run.then((result) => ({ result }), (error: unknown) => ({ error }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(uncaught.map((error) => String((error as Error)?.message ?? error)), [], "the prompt write's EPIPE reached the process");
    if ("result" in outcome) assert.equal(outcome.result.isError, true, "a worker that exited 1 before reading its prompt is a failed run");
  } finally {
    process.removeListener("uncaughtException", onUncaught);
    rmSync(root, { recursive: true, force: true });
  }
});
