import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { fixture } from "#test/helpers/host-cleanup-fixture.js";

const writer = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");

const linux = { skip: process.platform !== "linux" };

test("W1-T15446 criterion 1: the shared store lock spans the writer process lifetime", linux, async () => {
  const { home: config, flock } = fixture();
  const lock = join(config, ".rmd-transcript-writers.lock");
  writeFileSync(lock, "");
  const child = spawn(writer, [config, "bash", "-c", [
    "exec 8<&-",
    "printf ready",
    "read -r _",
    'printf "%s" "$CLAUDE_CONFIG_DIR" > "$CLAUDE_CONFIG_DIR/result"',
  ].join("\n")]);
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
  const { home, flock } = fixture();
  const lock = join(home, ".rmd-transcript-writers.lock");
  writeFileSync(lock, "");
  const child = spawn(writer, [home, "bash", "-c", "trap 'exit 37' TERM; printf ready; read -r _"]);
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

test("W1-T15446 criterion 2: the exclusive owner blocks a writer opened through a store alias", linux, () => {
  const { root, home, flock } = fixture();
  const alias = join(root, "container-store");
  const lock = join(home, ".rmd-transcript-writers.lock");
  const marker = join(home, "written");
  writeFileSync(lock, "");
  symlinkSync(home, alias);
  const command = [writer, alias, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'];
  const held = spawnSync(flock, ["-x", lock, "timeout", "0.3", ...command], { encoding: "utf8" });
  assert.equal(held.status, 124, held.stderr);
  assert.equal(existsSync(marker), false);
  assert.equal(spawnSync(command[0]!, command.slice(1)).status, 0);
  assert.equal(existsSync(marker), true);
});

test("W1-T15446 criterion 3: absent or replaced locks refuse and raw writers are outside the protocol", linux, () => {
  const { root, home, flock } = fixture();
  const lock = join(home, ".rmd-transcript-writers.lock");
  const marker = join(home, "written");
  const command = [home, "bash", "-c", ': > "$CLAUDE_CONFIG_DIR/written"'];
  assert.equal(spawnSync(writer, command).status, 75);
  const other = join(root, "other-lock");
  writeFileSync(other, "");
  symlinkSync(other, lock);
  assert.equal(spawnSync(writer, command).status, 75);
  assert.equal(existsSync(marker), false);
  unlinkSync(lock);
  writeFileSync(lock, "");
  const bin = join(root, "replacement-bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "flock"), '#!/bin/bash\n/usr/bin/flock "$@" || exit\nmv "$TEST_LOCK" "$TEST_LOCK.old"\n: > "$TEST_LOCK"\n', { mode: 0o700 });
  assert.equal(spawnSync(writer, command, { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_LOCK: lock } }).status, 75);
  assert.equal(existsSync(marker), false);
  assert.equal(spawnSync(flock, ["-x", lock, "bash", "-c", ': > "$1"', "fixture", marker]).status, 0);
  assert.equal(existsSync(marker), true, "a raw opener is not evidence of enrollment");
});
