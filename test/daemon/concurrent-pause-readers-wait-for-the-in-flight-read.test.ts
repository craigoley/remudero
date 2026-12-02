// W1-T15603. OBSERVED 2026-12-01 on the Azure host after W1-T15526 went live: pause-ref `git ls-remote` processes fell
// from 594 to 142-223 per 60 s, timed at p50 0.43 s. A verdict is shared only once a read completes, so every reader
// that missed while a read was in flight started its own. One in-flight marker per host now makes them wait for it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import {
  realSharedPauseGitDeps,
  sharedPauseReadCache,
  sharedPauseRef,
  SHARED_PAUSE_GIT_TIMEOUT_MS,
  type SharedPauseReadCache,
} from "#src/lib/fleet-control.js";
import { withTempDir } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const ORIGIN = "https://example.invalid/fleet/core.git";
const HELD = `held-sha\t${sharedPauseRef()}\n`;

/** A fake git on PATH that logs each argv, sleeps `delayS`, and answers ls-remote with `status` and `stdout`. */
async function withFakeGit(
  opts: { status?: number; stdout?: string; delayS?: number },
  body: (ctx: { root: string; dir: string; bin: string; reads: () => number }) => Promise<void> | void,
): Promise<void> {
  await withTempDir("pause-in-flight", async (root) => {
    const log = join(root, "calls.log");
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(root, "out"), opts.stdout ?? HELD);
    writeFileSync(join(bin, "git"), `#!/bin/sh\nshift 2\necho "$*" >> "${log}"\ncase "$1" in ls-remote) sleep ${opts.delayS ?? 0}; ` +
      `cat "${root}/out"; exit ${opts.status ?? 0};; esac\nexit 0\n`);
    chmodSync(join(bin, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath ?? ""}`;
    try {
      await body({ root, dir: join(root, "verdicts"), bin,
        reads: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((c) => c.startsWith("ls-remote")).length : 0) });
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
    }
  });
}

const read = (): string[] => ["ls-remote", "origin", sharedPauseRef()];
const markerPath = (dir: string): string => join(dir, `${createHash("sha256").update(ORIGIN).digest("hex").slice(0, 24)}.json.inflight`);
const markers = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir).filter((n) => n.endsWith(".inflight")) : []);
/** Another process's claim, made `ageMs` before `now`. */
function claimAs(dir: string, now: number, ageMs: number): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(markerPath(dir), JSON.stringify({ claimedAtMs: now - ageMs, pid: 1 }), { mode: 0o600 });
}
/** An in-process reader on a fake clock whose waits run `onSleep` (the other process's work) instead of sleeping. */
function fakeReader(ctx: { root: string; dir: string }, onSleep: (clock: { now: number; sleeps: number }) => void, wrap?: (c: SharedPauseReadCache) => SharedPauseReadCache) {
  const clock = { now: 1_000_000, sleeps: 0 };
  const opts = { dir: ctx.dir, originUrl: ORIGIN, clock: { ...fixedClock(0), now: () => clock.now } };
  const cache = sharedPauseReadCache(ctx.root, { ...opts, sleepAsync: async () => { clock.sleeps += 1; onSleep(clock); } })!;
  const peer = sharedPauseReadCache(ctx.root, opts)!;
  return { clock, peer, deps: realSharedPauseGitDeps(ctx.root, wrap ? wrap(cache) : cache) };
}

/** A process on the host: waits for `go`, then reads the pause ref once through the real deps and prints the result. */
function reader(ctx: { root: string; dir: string; bin: string }, mode: "sync" | "async", name: string): Promise<{ status: number; stdout: string }> {
  const src = join(REPO_ROOT, "src", "lib", "fleet-control.ts");
  const script = `import { realSharedPauseGitDeps, sharedPauseReadCache, sharedPauseRef } from ${JSON.stringify(src)};
import { existsSync, writeFileSync } from "node:fs";
const root = ${JSON.stringify(ctx.root)};
const deps = realSharedPauseGitDeps(root, sharedPauseReadCache(root, { dir: ${JSON.stringify(ctx.dir)}, originUrl: ${JSON.stringify(ORIGIN)} }));
writeFileSync(root + "/ready-" + ${JSON.stringify(name)}, "");
while (!existsSync(root + "/go")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
const args = ["ls-remote", "origin", sharedPauseRef()];
const r = ${mode === "sync" ? "deps.run(args)" : "await deps.runAsync(args)"};
process.stdout.write(JSON.stringify(r));`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: REPO_ROOT, env: { ...process.env, PATH: `${ctx.bin}:${process.env.PATH ?? ""}` }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`${name} exited ${code}: ${err}`))));
  });
}

async function untilReady(root: string, names: string[]): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!names.every((n) => existsSync(join(root, `ready-${n}`)))) {
    if (Date.now() > deadline) throw new Error("readers never became ready");
    await new Promise((r) => setTimeout(r, 20));
  }
}

{
  const mode = "async";
  test("W1-T15603 criterion 1: two processes missing the verdict together run one git ls-remote", { timeout: 120_000 }, async () => {
    await withFakeGit({ delayS: 1 }, async (ctx) => {
      const names = [`${mode}-a`, `${mode}-b`];
      const results = names.map((n) => reader(ctx, mode, n));
      await untilReady(ctx.root, names);
      writeFileSync(join(ctx.root, "go"), "");
      const [a, b] = await Promise.all(results);
      assert.deepEqual(a, { status: 0, stdout: HELD }, "positive control: a reader got the origin's answer");
      assert.deepEqual(b, a, "both processes got the one read's result");
      assert.equal(ctx.reads(), 1, "the reader behind the in-flight read started no ls-remote of its own");
      assert.deepEqual(markers(ctx.dir), [], "the holder removed its marker");
    });
  });
}

test("W1-T15603 criterion 2: a reader behind a fresh in-flight marker answers from the holder's verdict", async () => {
  await withFakeGit({}, async (ctx) => {
    {
      const holderResult = { status: 0, stdout: "from-holder\n" };
      const r = fakeReader(ctx, (clock) => { if (clock.sleeps === 2) { r.peer.write(holderResult); rmMarker(ctx.dir); } });
      claimAs(ctx.dir, r.clock.now, 0);
      const got = await r.deps.runAsync!(read());
      assert.ok(r.clock.sleeps >= 2, "positive control: the reader really waited on the marker");
      assert.deepEqual(got, holderResult, "the reader returned the holder's verdict");
      assert.equal(ctx.reads(), 0, "the reader started no ls-remote");
      r.peer.drop();
    }
    // The holder finished and released between this reader's miss and its claim: its fresh verdict is the answer.
    for (const mode of ["sync", "async"] as const) {
      const landed = { status: 0, stdout: `landed-${mode}\n` };
      let misses = 0;
      const r = fakeReader(ctx, () => assert.fail("a free claim is never waited on"), (c) => ({ ...c,
        read: () => (misses++ === 0 ? undefined : c.read()),
        claim: (m) => { r.peer.write(landed); return c.claim(m); } }));
      const got = mode === "sync" ? r.deps.run(read()) : await r.deps.runAsync!(read());
      assert.deepEqual(got, landed, `a ${mode} reader took the verdict that landed before its claim`);
      assert.equal(ctx.reads(), 0, "and started no ls-remote");
      assert.deepEqual(markers(ctx.dir), [], "and released its claim");
      r.peer.drop();
    }
  });
});

test("W1-T15603 criterion 3: a stale marker, a lost verdict or a timed-out wait still reads the origin", async () => {
  await withFakeGit({ status: 128, stdout: "" }, async (ctx) => {
    // A marker claimed one git timeout ago is abandoned: it is replaced, read through, and removed.
    let r = fakeReader(ctx, () => assert.fail("a stale marker is never waited on"));
    claimAs(ctx.dir, r.clock.now, SHARED_PAUSE_GIT_TIMEOUT_MS);
    assert.equal(r.deps.run(read()).status, 128, "the unreachable origin still holds this reader");
    assert.equal(ctx.reads(), 1);
    assert.deepEqual(markers(ctx.dir), [], "the replaced marker was removed after the read");
    r.peer.drop();

    // The holder goes away without a verdict: its waiter reads the origin itself.
    r = fakeReader(ctx, () => { rmMarker(ctx.dir); });
    claimAs(ctx.dir, r.clock.now, 0);
    assert.equal((await r.deps.runAsync!(read())).status, 128);
    assert.equal(r.clock.sleeps, 1, "the waiter waited, then read once the marker was gone");
    assert.equal(ctx.reads(), 2);
    r.peer.drop();

    // The holder never finishes: the waiter stops at the git timeout and reads the origin itself.
    r = fakeReader(ctx, (clock) => { clock.now += SHARED_PAUSE_GIT_TIMEOUT_MS / 4; });
    claimAs(ctx.dir, r.clock.now, 0);
    assert.equal((await r.deps.runAsync!(read())).status, 128);
    assert.equal(r.clock.sleeps, 4, "the waiter stopped at the git timeout");
    assert.equal(ctx.reads(), 3);
    rmMarker(ctx.dir);
    r.peer.drop();

    // A synchronous reader never waits (a blocking wait would freeze its event loop): behind a live claim it reads itself.
    r = fakeReader(ctx, () => assert.fail("a sync reader never waits"));
    claimAs(ctx.dir, r.clock.now, 0);
    assert.equal(r.deps.run(read()).status, 128);
    assert.equal(ctx.reads(), 4);
    rmMarker(ctx.dir);
    r.peer.drop();

    // A marker this process must not judge (a link) is left alone, and the read goes to the origin unclaimed.
    r = fakeReader(ctx, () => assert.fail("a foreign marker is never waited on"));
    mkdirSync(ctx.dir, { recursive: true });
    symlinkSync(join(ctx.root, "elsewhere"), markerPath(ctx.dir));
    assert.equal(r.deps.run(read()).status, 128);
    assert.equal(ctx.reads(), 5);
    assert.deepEqual(markers(ctx.dir), [markerPath(ctx.dir).split("/").at(-1)], "the foreign marker is untouched");
    rmMarker(ctx.dir);
    r.peer.drop();

    // A marker of ours with no readable claim time is abandoned too, and replaced.
    r = fakeReader(ctx, () => assert.fail("a malformed marker is never waited on"));
    writeFileSync(markerPath(ctx.dir), "{", { mode: 0o600 });
    assert.equal(r.deps.run(read()).status, 128);
    assert.equal(ctx.reads(), 6);
    assert.deepEqual(markers(ctx.dir), []);
  });
});

test("W1-T15603 criterion 4: the holder removes its marker after a good, failed or thrown read", async () => {
  for (const status of [0, 128]) {
    await withFakeGit({ status }, async (ctx) => {
      const r = fakeReader(ctx, () => assert.fail("a lone reader never waits"));
      let seen: string[] = [];
      const peek = (c: SharedPauseReadCache): SharedPauseReadCache => ({ ...c, write: (v) => { seen = markers(ctx.dir); c.write(v); } });
      const watched = realSharedPauseGitDeps(ctx.root, peek(sharedPauseReadCache(ctx.root, { dir: ctx.dir, originUrl: ORIGIN,
        clock: { ...fixedClock(0), now: () => r.clock.now } })!));
      assert.equal((await watched.runAsync!(read())).status, status);
      assert.equal(seen.length, 1, "positive control: the marker was held during the read");
      assert.deepEqual(markers(ctx.dir), [], `the marker is gone after a status ${status} read`);
    });
  }
  await withFakeGit({}, async (ctx) => {
    const r = fakeReader(ctx, () => undefined, (c) => ({ ...c, write: () => { throw new Error("disk gone"); } }));
    assert.throws(() => r.deps.run(read()), /disk gone/);
    assert.deepEqual(markers(ctx.dir), [], "the marker is gone after a thrown read");
  });
});

function rmMarker(dir: string): void {
  try {
    unlinkSync(markerPath(dir));
  } catch {
    // deliberate: the marker may already be gone
  }
}
