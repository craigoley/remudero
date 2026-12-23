// W1-T17012 — A CODEX REVIEWER IS GRANTED ONLY A DEPENDENCY FOLDER IT MAY READ.
//
// A slot daemon runs from <state>/daemon-slots/<a|b>, whose own node_modules lies under the managed Codex deny of the
// state folder. A reviewed checkout with no install of its own borrowed that folder, the reviewer asked Codex to read it,
// and Codex exited before its first turn (84 runs in 2026-12, core #22340 among them: "invalid value for
// `permissions.filesystem` … is not in the allowed set all managed deny_read restrictions").
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { materializeReviewerSnapshot } from "#src/cli/commands/review.js";
import { codexManagedDenyReadPaths } from "#src/lib/codex-prompt-only-cwd.js";
import { hashInstallInputs } from "#src/lib/install-hash.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { ContainedSpawnOptions } from "#src/lib/worker-containment.js";
import { spawnCodexWorker } from "#src/lib/worker-provider.js";
import { gitRepo } from "#test/helpers/git-repo.js";

/** A checkout folder holding package inputs and an install, as a daemon slot, a pinned checkout or a deps tree has. */
function install(dir: string, version = "1.0.0"): string {
  mkdirSync(join(dir, "node_modules"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", version }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "fixture", version, lockfileVersion: 3 }));
  return realpathSync(join(dir, "node_modules"));
}

/** A published engine whose node_modules links `target`, as a run child's does. */
function engine(stateDir: string, sourceHash: string, builtAt: number, target: string): void {
  const root = join(stateDir, "engines", sourceHash);
  mkdirSync(root, { recursive: true });
  symlinkSync(target, join(root, "node_modules"), "dir");
  writeFileSync(join(root, "engine.json"), JSON.stringify({ sha: "c".repeat(40), sourceHash, builtAt, nodeModulesTarget: target }));
}

function slotDaemon() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}codex-readable-deps-`)));
  const stateDir = join(root, "state"), installRoot = join(stateDir, "daemon-slots", "a");
  const slotModules = install(installRoot);
  const source = gitRepo({ kind: "codex-readable-deps" });
  const snapshot = (denies: readonly string[] = [stateDir]) => materializeReviewerSnapshot(
    mkdtempSync(join(root, "review-")), source.dir, source.git("rev-parse", "HEAD"), { stateDir, denies, installRoot });
  return { root, stateDir, installRoot, slotModules, source, snapshot, done: () => rmSync(root, { recursive: true, force: true }) };
}

test("W1-T17012 criterion 1: a denied slot install is replaced by a readable install of the same lockfile", async () => {
  const f = slotDaemon();
  try {
    const pinned = install(join(f.root, "remudero"));
    const other = install(join(f.root, "older"), "0.9.0");
    engine(f.stateDir, "b".repeat(64), 2, other);
    engine(f.stateDir, "a".repeat(64), 1, pinned);
    const fromEngine = await f.snapshot();
    assert.equal(fromEngine.dependencySource, "engine");
    assert.deepEqual(fromEngine.dependencyReadRoots, [pinned], "the newest engine links another lockfile's install, so it is passed over");
    assert.equal(realpathSync(join(fromEngine.cwd, "node_modules")), pinned, "the checkout links what the reviewer may read");

    const tree = install(join(f.root, "deps", "fixture", hashInstallInputs(f.installRoot)));
    const fromDeps = await f.snapshot();
    assert.equal(fromDeps.dependencySource, "deps");
    assert.deepEqual(fromDeps.dependencyReadRoots, [tree]);
  } finally {
    f.done();
  }
});

/** The argv Codex is started with, and the read roots its review profile names. */
async function codexReviewArgs(cwd: string, sandboxReadRoots: string[], denies: readonly string[]): Promise<string> {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
  const workerHome = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}codex-readable-home-`));
  let captured: ContainedSpawnOptions | undefined;
  stdin.on("finish", () => {
    for (const event of [{ type: "thread.started", thread_id: "readable-deps" }, { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: "done" } }, { type: "turn.completed", usage: {} }]) {
      stdout.write(`${JSON.stringify(event)}\n`);
    }
    stdout.end();
    queueMicrotask(() => child.emit("exit", 0));
  });
  try {
    await spawnCodexWorker({
      workerHome, cwd, prompt: "review", settingsFile: join(process.cwd(), "settings", "worker.json"),
      tools: ["Read", "Grep", "Glob", "Bash"], sandboxIntent: "disposable-review", sandboxReadRoots,
      containment: { spawn: (options) => { captured = options; return { process: child as never, pid: 29_461 }; }, teardown: () => {} },
    }, { claudeBin: "/unused", root: cwd, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } }, undefined, denies);
  } finally {
    rmSync(workerHome, { recursive: true, force: true });
  }
  const profile = captured?.args.find((arg) => arg.startsWith("permissions.rmd_review.filesystem="));
  assert.ok(profile, "Codex starts with the disposable-review profile");
  return profile;
}

test("W1-T17012 criterion 2: with no readable install Codex is asked for no denied folder, and the snapshot names the denial", async () => {
  const f = slotDaemon();
  try {
    engine(f.stateDir, "b".repeat(64), 2, install(join(f.root, "older"), "0.9.0"));
    const snapshot = await f.snapshot();
    assert.equal(snapshot.dependencySource, "denied");
    assert.equal(realpathSync(join(snapshot.cwd, "node_modules")), f.slotModules, "the link stays for a reviewer no managed rule stops");

    const readable = install(join(f.root, "readable"));
    const profile = await codexReviewArgs(snapshot.cwd, [...snapshot.dependencyReadRoots, readable], [f.stateDir]);
    assert.equal(profile.includes(f.slotModules), false, `a denied read stops Codex at start: ${profile}`);
    assert.ok(profile.includes(`${JSON.stringify(readable)}="read"`), "every other root is still granted");
  } finally {
    f.done();
  }
});

test("W1-T17012 criterion 3: the managed denies stay, and a folder no rule covers is linked and granted as before", async () => {
  assert.deepEqual(codexManagedDenyReadPaths(join(process.cwd(), "deploy", "codex-requirements.toml")), [
    "/home/node/.codex/auth.json", "/home/node/.claude", "/home/node/.ssh", "/home/node/.aws", "/home/node/.config/gh",
    "/home/node/.config/remudero", "/home/node/Remudero/state", "/run/secrets",
  ]);
  const f = slotDaemon();
  try {
    engine(f.stateDir, "a".repeat(64), 1, install(join(f.root, "remudero")));
    const undenied = await f.snapshot([]);
    assert.equal(undenied.dependencySource, "install-root");
    assert.deepEqual(undenied.dependencyReadRoots, [f.slotModules], "no rule covers it, so a matching engine install changes nothing");
    assert.ok((await codexReviewArgs(undenied.cwd, undenied.dependencyReadRoots, [])).includes(`${JSON.stringify(f.slotModules)}="read"`));

    const own = install(f.source.dir);
    const fromCheckout = await f.snapshot();
    assert.equal(fromCheckout.dependencySource, "checkout");
    assert.deepEqual(fromCheckout.dependencyReadRoots, [own]);
    assert.ok(existsSync(dirname(own)) && readFileSync(join(dirname(own), "package.json"), "utf8").includes("fixture"));
  } finally {
    f.done();
  }
});
