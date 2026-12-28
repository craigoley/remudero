import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker } from "#src/lib/worker.js";

// Scale the CLI's 120s default and 600s ceiling so real process timeouts take seconds.
function bashCall(env: NodeJS.ProcessEnv, needsMs: number, requestedMs?: number) {
  const granted = Math.min(requestedMs ?? Number(env.BASH_DEFAULT_TIMEOUT_MS ?? 120_000),
    Number(env.BASH_MAX_TIMEOUT_MS ?? 600_000));
  const run = spawnSync("bash", ["-c", `sleep ${needsMs / 500 / 1000}; echo ok`],
    { env, encoding: "utf8", timeout: Math.ceil(granted / 500) });
  return { timedOut: (run.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT", stdout: run.stdout };
}

async function launch(t: TestContext, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w1-t19190-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  let env: NodeJS.ProcessEnv | undefined;
  try {
    await spawnWorker({
    cwd: dir, prompt: "timeout fixture", permissionMode: "bypassPermissions", settingsFile,
    config: { root: dir, claudeBin: "/bin/bash" }, env: extraEnv,
    claudeExecutable: { cache: createClaudeExecutableCache(), deps: {
      env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/bin/bash" }, home: dir, exists: () => true, canExecute: () => true, locations: [],
    } },
    keychain: { platform: "linux", readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "fixture", expiresAt: 4_102_444_800_000 } }) },
    queryFn: (({ options }) => (async function* () {
      assert.ok(options?.spawnClaudeCodeProcess);
      env = { ...options.env, ...extraEnv };
      const child = options.spawnClaudeCodeProcess({ command: "/bin/bash", args: ["-c", "echo ok"], cwd: dir,
        env, signal: new AbortController().signal });
      // The final spawn hook mutates the SDK's launch env, which may be a fresh object.
      await new Promise<void>((resolve, reject) => { child.on("error", reject); child.on("exit", () => resolve()); });
      yield { type: "result", subtype: "success", is_error: false, result: "ok", session_id: "timeout-fixture", total_cost_usd: 0, num_turns: 1 };
    })()) as Parameters<typeof spawnWorker>[0]["queryFn"],
  });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
  assert.ok(env);
  return env;
}

test("W1-T19190: reproduces and resolves the recurring bash problem (timed-out)", async (t) => {
  const before = { PATH: process.env.PATH };
  assert.equal(bashCall(before, 771_000).timedOut, true);
  assert.equal(bashCall(before, 771_000, 1_800_000).timedOut, true);
  const env = await launch(t);
  assert.equal(env.BASH_MAX_TIMEOUT_MS, "1800000");
  assert.equal(env.BASH_DEFAULT_TIMEOUT_MS, "1800000");
  assert.deepEqual(bashCall(env, 771_000), { timedOut: false, stdout: "ok\n" });
  assert.deepEqual(bashCall(env, 771_000, 1_800_000), { timedOut: false, stdout: "ok\n" });
});

test("W1-T19190: existing successful use of bash is preserved", async (t) => {
  const env = await launch(t);
  assert.deepEqual(bashCall(env, 1_000), { timedOut: false, stdout: "ok\n" });
  assert.equal(bashCall(env, 771_000, 120_000).timedOut, true);
  const own = await launch(t, { BASH_MAX_TIMEOUT_MS: "5000" });
  assert.equal(own.BASH_MAX_TIMEOUT_MS, "5000");
  assert.equal(own.BASH_DEFAULT_TIMEOUT_MS, "5000");
  const both = await launch(t, { BASH_DEFAULT_TIMEOUT_MS: "3000" });
  assert.equal(both.BASH_DEFAULT_TIMEOUT_MS, "3000");
});
