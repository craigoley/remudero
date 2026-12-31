import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ghCommand } from "#src/lib/gh-read-broker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const stdout = "broker answer\n".repeat(100_000);

async function runRead(closeReader: boolean) {
  const cache = mkdtempSync(join(tmpdir(), "rmd-gh-reader-"));
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { mkdirSync, writeFileSync } from "node:fs";
    import { join } from "node:path";
    import { ghCommand } from "#src/lib/gh-read-broker.js";
    const cache = process.env.RMD_GH_CACHE_HOME;
    const dir = join(cache, "remudero", "gh-broker");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "heartbeat"), "60");
    let reads = 0, direct = 0;
    const code = await ghCommand(["--", "pr", "view", "7"],
      { RMD_GH_CACHE_HOME: cache },
      () => { direct++; return 99; },
      async () => {
        reads++;
        process.send("ready");
        await new Promise(resolve => process.once("message", resolve));
        return { stdout: "broker answer\\n".repeat(100_000), stderr: "read warning\\n",
          exitCode: 7, outcome: "upstream-error" };
      });
    process.send({ reads, direct });
    process.disconnect();
    process.exitCode = code;
  `], {
    cwd: REPO_ROOT,
    env: { ...process.env, RMD_GH_CACHE_HOME: cache, NODE_V8_COVERAGE: undefined },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const { stdout: childStdout, stderr: childStderr } = child;
  assert.ok(childStdout);
  assert.ok(childStderr);
  let out = "", err = "";
  let counts: unknown;
  childStdout.on("data", chunk => { out += chunk; });
  childStderr.on("data", chunk => { err += chunk; });
  child.on("message", message => {
    if (message === "ready") {
      if (closeReader) childStdout.destroy();
      child.send("reply");
    } else counts = message;
  });
  try {
    const [code, signal] = await once(child, "close");
    return { code, signal, out, err, counts };
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    rmSync(cache, { recursive: true, force: true });
  }
}

test("W1-T10770: a closed reader ends rmd gh quietly with the exit code of the read", { timeout: 20_000 }, async () => {
  const result = await runRead(true);
  assert.doesNotMatch(result.err, /EPIPE|Unhandled 'error' event/);
  assert.equal(result.code, 7);
  assert.equal(result.signal, null);
  assert.deepEqual(result.counts, { reads: 1, direct: 0 });
  assert.equal(result.err, "read warning\n");
});

test("W1-T10770: an open reader receives every byte and the read's exit code", { timeout: 20_000 }, async () => {
  const result = await runRead(false);
  assert.equal(result.out, stdout);
  assert.equal(result.err, "read warning\n");
  assert.equal(result.code, 7);
  assert.equal(result.signal, null);
  assert.deepEqual(result.counts, { reads: 1, direct: 0 });
});

test("W1-T10770: an accepted synchronous stderr write resolves without a callback", { timeout: 2_000 }, async (t) => {
  const before = process.stderr.listenerCount("error");
  const stderr = t.mock.method(process.stderr, "write", () => true);
  assert.equal(await ghCommand([], {}, () => 99, undefined, undefined, undefined), 2);
  assert.equal(stderr.mock.callCount(), 1);
  assert.match(String(stderr.mock.calls[0]?.arguments[0]), /^usage: rmd gh/);
  assert.equal(process.stderr.listenerCount("error"), before);
});
