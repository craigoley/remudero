import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixture } from "#test/helpers/host-cleanup-fixture.js";

const writer = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");

const linux = { skip: process.platform !== "linux" };

function writerFixture() {
  const fx = fixture();
  const { root, home } = fx;
  const lock = join(home, ".rmd-transcript-writers.lock");
  const pin = join(home, ".rmd-transcript-writers.lock-id");
  const bin = join(root, "writer-tools");
  mkdirSync(bin);
  writeFileSync(lock, "", { mode: 0o444 });
  const config = statSync(home);
  const inode = statSync(lock);
  writeFileSync(pin, `${config.dev}:${config.ino} ${inode.dev}:${inode.ino}\n`, { mode: 0o444 });
  const useCommand = (name: string, code: string): void => {
    writeFileSync(join(bin, name), "#!/bin/bash\n" + code + "\n", { mode: 0o700 });
  };
  // Model only the root-owned and immutable metadata. Locking and inode checks use the kernel.
  useCommand("stat", [
    'if [ "$1" = -c ] && [ "$2" = %u:%a ] && { [ "$4" -ef "$TEST_LOCK" ] || [ "$4" -ef "$TEST_PIN" ]; }; then',
    '  echo 0:444',
    'else PATH="$TEST_HOST_PATH" exec stat "$@"; fi',
  ].join("\n"));
  useCommand("lsattr", [
    'if [ "$3" -ef "$TEST_PIN" ] || { [ "$3" -ef "$TEST_LOCK" ] && [ "${TEST_MUTABLE_LOCK:-0}" != 1 ]; }; then',
    '  echo "----i $3"',
    'else exit 1; fi',
  ].join("\n"));
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_HOST_PATH: process.env.PATH,
    TEST_LOCK: lock, TEST_PIN: pin };
  return { ...fx, lock, pin, env, useCommand };
}

test("W1-T15446 criterion 1: the shared store lock spans the writer process lifetime", linux, async () => {
  const { home: config, flock, lock, env } = writerFixture();
  const child = spawn(writer, [config, "bash", "-c", [
    "exec 8<&-",
    "printf ready",
    "read -r _",
    'printf "%s" "$CLAUDE_CONFIG_DIR" > "$CLAUDE_CONFIG_DIR/result"',
  ].join("\n")], { env });
  const closed = once(child, "close");
  try {
    const [ready] = await Promise.race([once(child.stdout, "data"), closed]);
    assert.equal(String(ready), "ready");
    assert.equal(spawnSync(flock, ["-n", "-E", "73", lock, "true"]).status, 73);
  } finally {
    child.stdin.end("continue\n");
    assert.deepEqual(await closed, [0, null]);
  }
  assert.equal(readFileSync(join(config, "result"), "utf8"), config);
  assert.equal(spawnSync(flock, ["-n", lock, "true"]).status, 0);
});

test("W1-T15446 criterion 1: cancellation reaches the writer before its lock is released", linux, async () => {
  const { home, flock, lock, env } = writerFixture();
  const child = spawn(writer, [home, "bash", "-c", "trap 'exit 37' TERM; printf ready; read -r _"], { env });
  const closed = once(child, "close");
  try {
    const [ready] = await Promise.race([once(child.stdout, "data"), closed]);
    assert.equal(String(ready), "ready");
    assert.equal(spawnSync(flock, ["-n", "-E", "73", lock, "true"]).status, 73);
  } finally {
    child.kill("SIGTERM");
    assert.deepEqual(await closed, [37, null]);
  }
  assert.equal(spawnSync(flock, ["-n", lock, "true"]).status, 0);
});

test("W1-T15446 criterion 1: a wrapped SIGINT preserves the writer's direct exit status", linux, async () => {
  const { home, env } = writerFixture();
  const args = ["-c", "trap 'exit 46' INT; printf ready; read -r _"];
  for (const [command, argv] of [["bash", args], [writer, [home, "bash", ...args]]] as const) {
    const child = spawn(command, argv, { env });
    const closed = once(child, "close");
    const [ready] = await Promise.race([once(child.stdout, "data"), closed]);
    assert.equal(String(ready), "ready");
    child.kill("SIGINT");
    assert.deepEqual(await closed, [46, null]);
  }
});

test("W1-T15446 criterion 1: a SIGINT death and an explicit exit 130 stay distinguishable", linux, async () => {
  const { home, env } = writerFixture();
  const payload = ["perl", "-e", '$|=1; $SIG{INT}="DEFAULT"; print "ready"; scalar <STDIN>; exit 130;'];
  for (const [command, argv] of [[payload[0]!, payload.slice(1)], [writer, [home, ...payload]]] as const) {
    for (const signal of [true, false]) {
      const child = spawn(command, argv, { env });
      const closed = once(child, "close");
      const [ready] = await Promise.race([once(child.stdout, "data"), closed]);
      assert.equal(String(ready), "ready");
      if (signal) child.kill("SIGINT");
      else child.stdin.end();
      assert.deepEqual(await closed, signal ? [null, "SIGINT"] : [130, null]);
    }
  }
});

test("W1-T15446 criterion 2: the exclusive owner blocks a writer opened through a store alias", linux, () => {
  const { root, home, flock, lock, env } = writerFixture();
  const alias = join(root, "container-store");
  const marker = join(home, "written");
  symlinkSync(home, alias);
  const command = [writer, alias, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'];
  const held = spawnSync(flock, ["-x", lock, "timeout", "0.3", ...command], { encoding: "utf8", env });
  assert.equal(held.status, 124, held.stderr);
  assert.equal(existsSync(marker), false);
  assert.equal(spawnSync(command[0]!, command.slice(1), { env }).status, 0);
  assert.equal(existsSync(marker), true);
});

test("W1-T15446 criterion 2: the SDK resume reader shares the native writer's physical store lock", linux, async () => {
  const { root, home, flock, lock, env } = writerFixture();
  const alias = join(root, "managed-claude");
  symlinkSync(home, alias);
  mkdirSync(join(home, "projects"));
  writeFileSync(join(home, "projects", "resume.jsonl"), "fixture transcript\n");
  const managed = spawn(writer, ["-c", 'cat "$CLAUDE_CONFIG_DIR/projects/resume.jsonl"; read -r _'], {
    env: { ...env, CLAUDE_CONFIG_DIR: alias, RMD_CLAUDE_TRANSCRIPT_EXECUTABLE: "/bin/bash" },
  });
  const closed = once(managed, "close");
  try {
    const [ready] = await Promise.race([once(managed.stdout, "data"), closed]);
    assert.equal(String(ready), "fixture transcript\n");
    assert.equal(spawnSync(flock, ["-n", "-E", "73", lock, "true"]).status, 73);
    assert.equal(spawnSync(writer, [home, "true"], { env }).status, 0);
  } finally {
    managed.stdin.end("done\n");
    assert.deepEqual(await closed, [0, null]);
  }
  assert.equal(spawnSync(flock, ["-n", lock, "true"]).status, 0);
});

test("W1-T15446 criterion 3: absent, mutable and unpinned locks are refused", linux, () => {
  const { root, home, flock, lock, pin, env } = writerFixture();
  const marker = join(home, "written");
  const command = [home, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'];
  assert.equal(spawnSync(writer, command, { env: { ...env, TEST_MUTABLE_LOCK: "1" } }).status, 75);
  const savedPin = readFileSync(pin, "utf8");
  unlinkSync(pin);
  assert.equal(spawnSync(writer, command, { env }).status, 75);
  writeFileSync(pin, savedPin, { mode: 0o444 });
  renameSync(lock, `${lock}.old`);
  assert.equal(spawnSync(writer, command, { env }).status, 75);
  const other = join(root, "other-lock");
  writeFileSync(other, "");
  symlinkSync(other, lock);
  assert.equal(spawnSync(writer, command, { env }).status, 75);
  assert.equal(existsSync(marker), false);
  unlinkSync(lock);
  // The new inode looks immutable and root-owned to the fixture probes, but the provisioned pin still names the old inode.
  writeFileSync(lock, "", { mode: 0o444 });
  assert.equal(spawnSync(writer, command, { env }).status, 75);
  assert.equal(existsSync(marker), false);
  assert.equal(spawnSync(flock, ["-x", lock, "bash", "-c", ': > "$1"', "fixture", marker]).status, 0);
  assert.equal(existsSync(marker), true, "a raw opener is not evidence of enrollment");
});

test("W1-T15446 criterion 3: a lock replaced during acquisition cannot reach the payload", linux, () => {
  const { home, env, useCommand } = writerFixture();
  useCommand("flock", 'PATH="$TEST_HOST_PATH" flock "$@" || exit\nmv "$TEST_LOCK" "$TEST_LOCK.old"\n: > "$TEST_LOCK"');
  const result = spawnSync(writer, [home, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'], { env });
  assert.equal(result.status, 75);
  assert.equal(existsSync(join(home, "written")), false);
});
