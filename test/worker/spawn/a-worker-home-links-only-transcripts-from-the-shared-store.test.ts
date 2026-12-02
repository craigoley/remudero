/**
 * W1-T15510: a worker HOME links only `projects/` from the shared Claude store.
 *
 * Claude Code 2.1.330 keeps `.claude.json` in `$HOME`, and its `.claude.json` backups, remote settings,
 * policy limits, session and plugin state in `$HOME/.claude`. Linking the whole `$HOME/.claude` to the
 * shared store put every worker's backups and state into that store. Off darwin, the slot is now a private
 * directory holding one link, `projects` -> `<store>/projects`, and the CLI reads and writes the store's
 * credential through `CLAUDE_SECURESTORAGE_CONFIG_DIR`. Criterion 4, the spawn and usage-probe env, lives
 * in test/worker-home.test.ts, which already imports the spawn path.
 */
import assert from "node:assert/strict";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  CLAUDE_SECURESTORAGE_ENV,
  gitWorkTreeAncestor,
  materializeWorkerHome,
  sharedClaudeCredentialDir,
  workerClaudeStoreEnv,
} from "#src/lib/worker-home.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const CREDENTIAL = JSON.stringify({ claudeAiOauth: { accessToken: "stub", refreshToken: "stub", expiresAt: 4_102_444_800_000 } });
const LOCK = ".rmd-transcript-writers.lock";

function fixtureRoot(prefix: string): string {
  const parent = [tmpdir(), dirname(REPO_ROOT)].find((candidate) => gitWorkTreeAncestor(candidate) === undefined);
  assert.ok(parent, "the test host must provide a scratch parent outside every Git work tree");
  return mkdtempSync(join(parent, prefix));
}

/** A real home whose shared store holds a credential and the writer lock files the janitor checks. */
function realHomeWithStore(root: string): { realHome: string; store: string } {
  const realHome = join(root, "real-home");
  const store = sharedClaudeCredentialDir(realHome);
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, ".credentials.json"), CREDENTIAL, { mode: 0o600 });
  writeFileSync(join(store, LOCK), "");
  writeFileSync(join(store, `${LOCK}-id`), "1:2 3:4\n");
  return { realHome, store };
}

/** Write as the CLI does: a backup under `$HOME/.claude/backups`, a transcript under `$HOME/.claude/projects`. */
function writeLikeTheCli(workerHome: string): void {
  mkdirSync(join(workerHome, ".claude", "backups"), { recursive: true });
  writeFileSync(join(workerHome, ".claude", "backups", ".claude.json.backup.1796136284949"), "{}");
  writeFileSync(join(workerHome, ".claude", "remote-settings.json"), "{}");
  mkdirSync(join(workerHome, ".claude", "projects", "-w"), { recursive: true });
  writeFileSync(join(workerHome, ".claude", "projects", "-w", "s1.jsonl"), '{"type":"user"}\n');
}

test("W1-T15510 criterion 1: off darwin the worker .claude is private and links only projects to the shared store", () => {
  const root = fixtureRoot("rmd-15510-private-");
  try {
    const { realHome, store } = realHomeWithStore(root);
    const workerHome = join(root, "worker-home-run");
    const plan = materializeWorkerHome({ workerHome, realHome, platform: "linux" });
    const slot = join(workerHome, ".claude");
    assert.equal(lstatSync(slot).isDirectory(), true, "the slot is a real directory");
    assert.equal(lstatSync(slot).isSymbolicLink(), false, "never a link to the store");
    assert.deepEqual(readdirSync(slot), ["projects"], "the one shared child");
    assert.equal(readlinkSync(join(slot, "projects")), join(store, "projects"));
    assert.equal(plan.outcomes?.find((o) => o.relFrom === join(".claude", "projects"))?.state, "linked");
    assert.deepEqual(workerClaudeStoreEnv(plan), { [CLAUDE_SECURESTORAGE_ENV]: store });

    writeLikeTheCli(workerHome);
    assert.deepEqual(readdirSync(store).sort(), [".credentials.json", LOCK, `${LOCK}-id`, "projects"].sort(),
      "no backup or CLI state reaches the store");
    assert.equal(readFileSync(join(store, "projects", "-w", "s1.jsonl"), "utf8"), '{"type":"user"}\n',
      "a transcript lands in the store, where resume and the janitor read it");
    assert.equal(lstatSync(join(slot, "backups")).isDirectory(), true, "the backup stays in the worker home");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15510 criterion 2: a slot an earlier wholesale grant linked is replaced without writing into the store", () => {
  const root = fixtureRoot("rmd-15510-reused-");
  try {
    const { realHome, store } = realHomeWithStore(root);
    const workerHome = join(root, "worker-home-run");
    mkdirSync(workerHome, { recursive: true });
    symlinkSync(store, join(workerHome, ".claude"));
    const plan = materializeWorkerHome({ workerHome, realHome, platform: "linux" });
    assert.equal(lstatSync(join(workerHome, ".claude")).isSymbolicLink(), false);
    assert.equal(lstatSync(join(store, "projects")).isSymbolicLink(), false, "no link was made inside the store");
    assert.equal(readlinkSync(join(workerHome, ".claude", "projects")), join(store, "projects"));
    assert.deepEqual(readdirSync(store).sort(), [".credentials.json", LOCK, `${LOCK}-id`, "projects"].sort());
    assert.equal(readFileSync(join(store, `${LOCK}-id`), "utf8"), "1:2 3:4\n", "the enrollment pin is untouched");

    // A private `projects` directory the CLI made while the store had none is displaced, never deleted.
    rmSync(join(workerHome, ".claude", "projects"));
    mkdirSync(join(workerHome, ".claude", "projects", "-w"), { recursive: true });
    const again = materializeWorkerHome({ workerHome, realHome, platform: "linux" });
    const outcome = again.outcomes?.find((o) => o.relFrom === join(".claude", "projects"));
    assert.equal(outcome?.state, "displaced");
    assert.equal(readlinkSync(join(workerHome, ".claude", "projects")), join(store, "projects"));
    assert.equal(plan.claudeSecureStorageDir, store);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T15510 criterion 3: darwin keeps the whole .claude grant and sets no secure storage directory", () => {
  const root = fixtureRoot("rmd-15510-darwin-");
  try {
    const { realHome, store } = realHomeWithStore(root);
    const workerHome = join(root, "worker-home-run");
    const plan = materializeWorkerHome({ workerHome, realHome, platform: "darwin" });
    assert.equal(readlinkSync(join(workerHome, ".claude")), store);
    assert.equal(plan.claudeSecureStorageDir, undefined);
    assert.deepEqual(workerClaudeStoreEnv(plan), {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
