import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, openUsageProbeSession, spawnWorker, type SpawnWorkerArgs } from "#src/lib/worker.js";
import { fixture } from "#test/helpers/host-cleanup-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const writer = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");

test("W1-T15446 criterion 1: the worker and usage SDK routes select the guarded executable", {
  skip: process.platform !== "linux" ? "the writer-lock assertion requires GNU stat, lsattr and flock" : false,
}, async (t) => {
  const { root, home } = fixture();
  const config = join(home, ".claude");
  mkdirSync(config);
  const lock = join(config, ".rmd-transcript-writers.lock");
  const pin = join(config, ".rmd-transcript-writers.lock-id");
  writeFileSync(lock, "", { mode: 0o444 });
  const configStat = statSync(config);
  const lockStat = statSync(lock);
  writeFileSync(pin, `${configStat.dev}:${configStat.ino} ${lockStat.dev}:${lockStat.ino}\n`, { mode: 0o444 });
  // CI runs unprivileged. Simulate only immutable, root-owned fixture metadata.
  // The launcher still validates the actual directory and lock inode and takes the kernel lock.
  const probes = join(root, "writer-metadata");
  mkdirSync(probes);
  writeFileSync(join(probes, "stat"), [
    "#!/bin/bash",
    'if [ "$1" = -c ] && [ "$2" = %u:%a ] && { [ "$4" = "$TEST_WRITER_LOCK" ] || [ "$4" = "$TEST_WRITER_PIN" ]; }; then',
    '  echo 0:444',
    'else PATH="$TEST_WRITER_HOST_PATH" exec stat "$@"; fi',
  ].join("\n"), { mode: 0o700 });
  writeFileSync(join(probes, "lsattr"), [
    "#!/bin/bash",
    'if [ "$3" = "$TEST_WRITER_LOCK" ] || [ "$3" = "$TEST_WRITER_PIN" ]; then echo "----i $3"; else exit 1; fi',
  ].join("\n"), { mode: 0o700 });
  const credential = JSON.stringify({ claudeAiOauth: { accessToken: "fixture", expiresAt: 4_102_444_800_000 } });
  writeFileSync(join(config, ".credentials.json"), credential, { mode: 0o600 });
  const previous = process.env.RMD_CLAUDE_TRANSCRIPT_WRITER;
  process.env.RMD_CLAUDE_TRANSCRIPT_WRITER = writer;
  t.after(() => {
    if (previous === undefined) delete process.env.RMD_CLAUDE_TRANSCRIPT_WRITER;
    else process.env.RMD_CLAUDE_TRANSCRIPT_WRITER = previous;
  });
  const claudeExecutable: NonNullable<SpawnWorkerArgs["claudeExecutable"]> = {
    cache: createClaudeExecutableCache(),
    deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/bin/bash" }, home, exists: () => true, canExecute: () => true, locations: [] },
  };
  const verify = (options: { pathToClaudeCodeExecutable?: string; env?: NodeJS.ProcessEnv }) => {
    assert.equal(options.pathToClaudeCodeExecutable, writer);
    assert.equal(options.env?.RMD_CLAUDE_TRANSCRIPT_EXECUTABLE, "/bin/bash");
    assert.equal(options.env?.CLAUDE_CONFIG_DIR, config);
    const path = options.env?.PATH ?? process.env.PATH;
    const command = spawnSync(writer, ["-ec", 'test -s "$CLAUDE_CONFIG_DIR/.credentials.json"; exit 37'], {
      env: { ...options.env, PATH: `${probes}:${path}`, TEST_WRITER_HOST_PATH: path, TEST_WRITER_LOCK: lock, TEST_WRITER_PIN: pin },
    });
    assert.equal(command.status, 37, command.stderr?.toString());
  };
  let usageCalls = 0;
  await openUsageProbeSession(({ options }) => {
    usageCalls++;
    verify(options);
    return {};
  }, { realHome: home, platform: "linux", claudeExecutable }).return?.();
  assert.equal(usageCalls, 1);
  assert.throws(() => openUsageProbeSession(() => assert.fail("SDK must not fall back"), {
    realHome: home, platform: "linux",
    claudeExecutable: { ...claudeExecutable, cache: createClaudeExecutableCache(), deps: {
      env: {}, home, exists: () => false, which: () => undefined, canExecute: () => false, locations: [],
    } },
  }));

  let workerCalls = 0;
  await spawnWorker({
    cwd: root, prompt: "writer route fixture", permissionMode: "bypassPermissions",
    settingsFile: join(REPO_ROOT, "settings/worker.json"), config: { root, claudeBin: "/bin/bash" },
    env: { CLAUDE_CONFIG_DIR: config }, mountProvider: "claude", claudeExecutable,
    keychain: { platform: "linux", readCredentialFile: () => credential },
    queryFn: (({ options }) => {
      workerCalls++;
      assert.ok(options);
      verify(options);
      return (async function* () { yield { type: "result", subtype: "success", is_error: false,
        result: "ok", session_id: "writer-fixture", total_cost_usd: 0, num_turns: 1 }; })();
    }) as SpawnWorkerArgs["queryFn"],
  });
  assert.equal(workerCalls, 1);
});
