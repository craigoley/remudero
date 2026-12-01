import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
  realSharedPauseGitDeps,
  sharedPauseCacheDir,
  sharedPauseReadCache,
  sharedPauseRef,
  SHARED_PAUSE_CACHE_DIR_ENV,
  SHARED_PAUSE_REFRESH_MS,
} from "#src/lib/fleet-control.js";
import { fixedClock } from "#src/lib/clock.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { withTempDir } from "#src/lib/tmp.js";

const ORIGIN = "https://example.invalid/fleet/core.git";

/** A fake git on PATH that logs each argv and answers ls-remote with `status` and `stdout`. */
async function withFakeGit(
  status: number,
  stdout: string,
  body: (ctx: { root: string; dir: string; calls: () => string[] }) => Promise<void> | void,
): Promise<void> {
  await withTempDir("one-pause-read", async (root) => {
    const log = join(root, "calls.log");
    const bin = join(root, "bin");
    writeFileSync(join(root, "out"), stdout);
    const script = `#!/bin/sh\nshift 2\necho "$*" >> "${log}"\ncase "$1" in ls-remote) cat "${root}/out"; exit ${status};; esac\nexit 0\n`;
    const { mkdirSync } = await import("node:fs");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), script);
    chmodSync(join(bin, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      await body({
        root,
        dir: join(root, "verdicts"),
        calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []),
      });
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
  });
}

const read = (): string[] => ["ls-remote", "origin", sharedPauseRef()];
const reads = (calls: string[]): number => calls.filter((c) => c.startsWith("ls-remote")).length;

test("W1-T15526 criterion 1: a second process on the host reading the pause ref within one refresh spawns no git ls-remote", async () => {
  await withFakeGit(0, `held-sha\t${sharedPauseRef()}\n`, async ({ root, dir, calls }) => {
    let clock = 1_000_000;
    const now = () => clock;
    const first = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: ORIGIN }));
    const second = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: ORIGIN }));
    const a = first.run(read());
    assert.equal(reads(calls()), 1, "positive control: the first reader really ran git");
    clock += SHARED_PAUSE_REFRESH_MS - 1;
    const b = second.run(read());
    const c = await second.runAsync!(read());
    assert.equal(reads(calls()), 1, "the second process answered from the host verdict");
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
    clock += 1;
    second.run(read());
    assert.equal(reads(calls()), 2, "a verdict one refresh old is read again");
  });
});

test("W1-T15526 criterion 2: an unreachable read is shared and still holds every reader", async () => {
  await withFakeGit(128, "", async ({ root, dir, calls }) => {
    const now = () => 5_000;
    const first = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: ORIGIN }));
    const second = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: ORIGIN }));
    assert.equal(first.run(read()).status, 128);
    assert.equal(second.run(read()).status, 128, "the failed read reaches the second reader, so it fails closed");
    assert.equal(reads(calls()), 1);
  });
});

test("W1-T15526 criterion 3: a push through the deps drops the verdict, and only the pause read is shared", async () => {
  await withFakeGit(0, "", async ({ root, dir, calls }) => {
    const now = () => 9_000;
    const deps = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: ORIGIN }));
    deps.run(read());
    // The push lands on the PATH-stubbed git in a temp dir, never a live origin.
    withLiveWritesAllowed(() => deps.run(["push", "origin", `abc:${sharedPauseRef()}`]));
    deps.run(read());
    assert.equal(reads(calls()), 2, "a pause just pushed is read again, never answered from the old verdict");
    deps.run(["ls-remote", "origin", "refs/heads/main"]);
    deps.run(["ls-remote", "origin", "refs/heads/main"]);
    assert.equal(reads(calls()), 4, "another ref is never shared");
  });
});

test("W1-T15526 criterion 4: a verdict for another origin, a malformed one, or a future one is read again", async () => {
  await withFakeGit(0, "", async ({ root, dir, calls }) => {
    const now = () => 20_000;
    const cache = sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: ORIGIN })!;
    const other = sharedPauseReadCache(root, { dir, clock: { ...fixedClock(0), now }, originUrl: "https://example.invalid/other.git" })!;
    other.write({ status: 0, stdout: "" });
    assert.equal(cache.read(), undefined, "another origin's verdict never answers");
    const deps = realSharedPauseGitDeps(root, cache);
    deps.run(read());
    const { readdirSync } = await import("node:fs");
    const file = readdirSync(dir).map((f) => join(dir, f)).find((f) => readFileSync(f, "utf8").includes(ORIGIN))!;
    writeFileSync(file, "{not json");
    deps.run(read());
    writeFileSync(file, JSON.stringify({ url: ORIGIN, readAtMs: 99_999, status: 0, stdout: "" }));
    deps.run(read());
    assert.equal(reads(calls()), 3);
    // A link to a fresh verdict, or a directory in its place, is never followed or read.
    const { mkdirSync, rmSync, symlinkSync } = await import("node:fs");
    const elsewhere = join(root, "elsewhere.json");
    writeFileSync(elsewhere, JSON.stringify({ url: ORIGIN, readAtMs: 20_000, status: 0, stdout: "" }));
    rmSync(file);
    symlinkSync(elsewhere, file);
    assert.equal(cache.read(), undefined, "a symlinked verdict answers nothing");
    rmSync(file);
    mkdirSync(file);
    assert.equal(cache.read(), undefined, "a directory answers nothing");
  });
});

test("W1-T15526 criterion 5: the test runner has no default verdict directory, and the env names one", () => {
  assert.equal(sharedPauseCacheDir({ NODE_TEST_CONTEXT: "child" }), undefined);
  assert.equal(sharedPauseCacheDir({ [SHARED_PAUSE_CACHE_DIR_ENV]: "/x", NODE_TEST_CONTEXT: "child" }), "/x");
  assert.equal(sharedPauseCacheDir({}, "/repo/.git"), "/repo/.git/rmd-shared-pause", "the default lives in the checkout's git dir");
  assert.equal(sharedPauseCacheDir({}), undefined, "no git dir, no default");
  assert.equal(sharedPauseCacheDir({ NODE_TEST_CONTEXT: "child" }, "/repo/.git"), undefined);
});

test("W1-T15526 criterion 5: outside the test runner the verdict lives in the checkout's git dir, shared by its worktrees", async () => {
  await withTempDir("pause-verdict-home", async (root) => {
    const { execFileSync } = await import("node:child_process");
    const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    const main = join(root, "main");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(main);
    run(main, "init", "-q");
    run(main, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "seed");
    run(main, "remote", "add", "origin", ORIGIN);
    run(main, "worktree", "add", "-q", join(root, "wt"));
    const now = () => 7_000;
    const fromMain = sharedPauseReadCache(main, { env: {}, clock: { ...fixedClock(0), now } })!;
    const fromWorktree = sharedPauseReadCache(join(root, "wt"), { env: {}, clock: { ...fixedClock(0), now } })!;
    assert.ok(fromMain && fromWorktree, "a checkout with an origin gets a shared verdict");
    fromMain.write({ status: 0, stdout: "held\n" });
    assert.ok(existsSync(join(main, ".git", "rmd-shared-pause")), "the verdict lives in the git common dir");
    assert.deepEqual(fromWorktree.read(), { status: 0, stdout: "held\n" }, "a worktree of the checkout reads the same verdict");
    assert.equal(sharedPauseReadCache(root, { env: {} }), undefined, "outside a checkout every read stays direct");
    const bare = join(root, "no-config");
    mkdirSync(join(bare, ".git"), { recursive: true });
    assert.equal(sharedPauseReadCache(bare, { env: {} }), undefined, "a checkout with no readable origin stays direct");
    run(main, "remote", "remove", "origin");
    assert.equal(sharedPauseReadCache(main, { env: {} }), undefined, "a checkout with no origin stays direct");
    assert.equal(sharedPauseReadCache(main, { env: { NODE_TEST_CONTEXT: "child" } }), undefined, "under the test runner there is no default");
  });
});
