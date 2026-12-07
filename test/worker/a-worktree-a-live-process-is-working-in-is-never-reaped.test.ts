import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readBoundedProcessCwdCensus, type ProcessCwdCensus } from "#src/lib/process-cwd-census.js";
import {
  reapStaleWorktrees, reapStaleWorktreesAsync, runLockPath, type WorktreeReapOpts,
} from "#src/lib/worker.js";

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-live-cwd-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const name = "run-W1-T15026-1";
  const entry = join(root, name);
  mkdirSync(join(entry, "src"), { recursive: true });
  writeFileSync(runLockPath(entry), JSON.stringify({
    pid: 999999, run_id: "W1-T15026", startedAt: new Date().toISOString(), pidNs: "pid:[123]",
  }));
  const opts: WorktreeReapOpts = {
    isPidAlive: () => false,
    pidNamespace: () => "pid:[123]",
    newestActivity: () => ({ mtimeMs: 0, complete: true }),
    maxAgeMs: 0,
  };
  return { root, name, entry, opts };
}

test("W1-T15026 a tree a live process works in is kept as live-cwd", (t) => {
  const f = fixture(t);
  for (const cwd of [f.entry, join(f.entry, "src")]) {
    const summary = reapStaleWorktrees(f.root, {
      ...f.opts,
      processCwdCensus: (path) => {
        assert.equal(path, f.entry);
        const pids = ["1234"];
        return readBoundedProcessCwdCensus(path, {
          readNextPid: () => pids.shift() ?? null, readCwd: () => cwd,
        });
      },
    });
    assert.deepEqual(summary.reaped, []);
    assert.deepEqual(summary.keptReasons, [{ name: f.name, reason: "live-cwd" }]);
    assert.equal(existsSync(f.entry), true);
    assert.equal(existsSync(runLockPath(f.entry)), true);
  }
});

test("W1-T15026 a terminal tree no process works in is still reaped", (t) => {
  const f = fixture(t);
  const probes: string[] = [];
  const summary = reapStaleWorktrees(f.root, {
    ...f.opts,
    processCwdCensus: (path) => {
      probes.push(path);
      const pids = ["1234"];
      return readBoundedProcessCwdCensus(path, {
        readNextPid: () => pids.shift() ?? null, readCwd: () => `${f.entry}-sibling`,
      });
    },
  });
  assert.deepEqual(probes, [f.entry], "removal requires a completed cwd check");
  assert.deepEqual(summary.reaped, [f.name]);
  assert.deepEqual(summary.kept, []);
  assert.equal(existsSync(f.entry), false);
  assert.equal(existsSync(runLockPath(f.entry)), false);
});

test("W1-T15026 an undecidable census keeps the tree as cwd-unknown", (t) => {
  const f = fixture(t);
  for (const reason of ["cwd_unreadable", "entry_bound", "wall_bound", "proc_unavailable"] as const) {
    const summary = reapStaleWorktrees(f.root, {
      ...f.opts, processCwdCensus: () => ({ state: "unknown", scanned: 1, reason }),
    });
    assert.deepEqual(summary.reaped, []);
    assert.deepEqual(summary.keptReasons, [{ name: f.name, reason: "cwd-unknown" }]);
    assert.equal(existsSync(f.entry), true);
    assert.equal(existsSync(runLockPath(f.entry)), true);
  }
});

test("a host with no process table still removes a terminal tree", (t) => {
  const f = fixture(t);
  const summary = reapStaleWorktrees(f.root, {
    ...f.opts, processCwdCensus: () => ({ state: "unknown", scanned: 0, reason: "proc_absent" }),
  });
  assert.deepEqual(summary.reaped, [f.name]);
  assert.equal(existsSync(f.entry), false);
});

test("a configured root reached through a symlink uses the kernel's canonical cwd identity", (t) => {
  const f = fixture(t);
  const alias = join(f.root, "aliased-root");
  symlinkSync(f.root, alias, "dir");
  const candidate = join(alias, f.name);
  const summary = reapStaleWorktrees(alias, {
    ...f.opts, candidatePaths: [candidate],
    processCwdCensus: (path) => {
      assert.equal(path, f.entry);
      const pids = ["1234"];
      return readBoundedProcessCwdCensus(path, {
        readNextPid: () => pids.shift() ?? null, readCwd: () => join(f.entry, "src"),
      });
    },
  });
  assert.deepEqual(summary.reaped, []);
  assert.deepEqual(summary.keptReasons, [{ name: candidate, reason: "live-cwd" }]);
  assert.equal(existsSync(f.entry), true);
});

test("existing keeps and a pass with no candidates do not read the process table", (t) => {
  const f = fixture(t);
  let probes = 0;
  const processCwdCensus = (): ProcessCwdCensus => {
    probes += 1;
    return { state: "clear", scanned: 0 };
  };
  const summary = reapStaleWorktrees(f.root, {
    ...f.opts, isPidAlive: () => true, processCwdCensus,
  });
  assert.deepEqual(summary.keptReasons, [{ name: f.name, reason: "live-pid" }]);
  rmSync(f.entry, { recursive: true });
  reapStaleWorktrees(f.root, { processCwdCensus });
  assert.equal(probes, 0);
});

test("survey and async removal use the same cwd guard after observing the candidate", async (t) => {
  const f = fixture(t);
  for (const dryRun of [true, false]) {
    let observed = false;
    const summary = await reapStaleWorktreesAsync(f.root, {
      ...f.opts, dryRun,
      onCandidate: async () => { await Promise.resolve(); observed = true; },
      processCwdCensus: () => {
        assert.equal(observed, true);
        return { state: "occupied", scanned: 1, pid: 1234 };
      },
    });
    assert.deepEqual(summary.reaped, []);
    assert.deepEqual(summary.keptReasons, [{ name: f.name, reason: "live-cwd" }]);
  }
});

/** Drive the reaper's DEFAULT census over a synthetic /proc whose cwd links are all unreadable. */
function reapOverUnreadable(t: TestContext, pid: string, uid: number, ppid: number) {
  const f = fixture(t);
  let pending = true;
  const readFile = fs.readFileSync;
  t.mock.method(fs, "opendirSync", () => ({
    readSync: () => {
      if (!pending) return null;
      pending = false;
      return { name: pid };
    },
    closeSync: () => {},
  }));
  t.mock.method(fs, "readlinkSync", () => { throw Object.assign(new Error("denied cwd"), { code: "EACCES" }); });
  t.mock.method(fs, "readFileSync", (path: fs.PathOrFileDescriptor, options?: Parameters<typeof readFile>[1]) => {
    if (path === `/proc/${pid}/status`) return `Uid:\t${uid}\nPPid:\t${ppid}\n`;
    if (String(path).startsWith("/proc/")) throw Object.assign(new Error("denied"), { code: "EACCES" });
    return Reflect.apply(readFile, fs, [path, options]);
  });
  syncBuiltinESMExports();
  try {
    return { f, summary: reapStaleWorktrees(f.root, f.opts) };
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
}

test("the default reaper still reaps past an unreadable foreign process or namespace init", (t) => {
  if (!process.getuid) return t.skip("host has no process uids");
  const own = process.getuid();
  for (const [pid, uid, ppid] of [["1234", own + 1, 1], ["1", own, 0]] as const) {
    const { f, summary } = reapOverUnreadable(t, pid, uid, ppid);
    assert.deepEqual(summary.reaped, [f.name], `pid ${pid} uid ${uid}`);
    assert.equal(existsSync(f.entry), false);
  }
});

test("the default reaper keeps the tree when an unreadable process of its own cannot be placed", (t) => {
  if (!process.getuid) return t.skip("host has no process uids");
  const { f, summary } = reapOverUnreadable(t, "1234", process.getuid(), 0);
  assert.deepEqual(summary.keptReasons, [{ name: f.name, reason: "cwd-unknown" }]);
  assert.equal(existsSync(f.entry), true);
});

test("a tree that cannot be canonicalised is reaped only when it has vanished", (t) => {
  for (const code of ["ENOENT", "EACCES"]) {
    const f = fixture(t);
    let probes = 0;
    t.mock.method(fs, "realpathSync", () => { throw Object.assign(new Error(`${code} realpath`), { code }); });
    syncBuiltinESMExports();
    try {
      const summary = reapStaleWorktrees(f.root, {
        ...f.opts, processCwdCensus: () => { probes += 1; return { state: "clear", scanned: 0 }; },
      });
      assert.equal(probes, 0);
      assert.deepEqual(summary.reaped, code === "ENOENT" ? [f.name] : []);
      assert.deepEqual(summary.keptReasons?.map((kept) => kept.reason), code === "ENOENT" ? [] : ["removal-failed"]);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  }
});

test("the default census protects a real child working inside a terminal-looking tree", async (t) => {
  if (!existsSync("/proc/self/cwd")) return t.skip("host has no process table");
  const f = fixture(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    cwd: join(f.entry, "src"), stdio: "ignore",
  });
  try {
    await once(child, "spawn");
    const pids = [String(child.pid)];
    assert.deepEqual(readBoundedProcessCwdCensus(f.entry, {
      readNextPid: () => pids.shift() ?? null,
    }), { state: "occupied", scanned: 1, pid: child.pid });
    const summary = reapStaleWorktrees(f.root, f.opts);
    assert.deepEqual(summary.reaped, []);
    assert.equal(summary.keptReasons?.length, 1);
    assert.ok(["live-cwd", "cwd-unknown"].includes(summary.keptReasons![0].reason),
      "unrelated unreadable host processes may prevent the default census from deciding");
    assert.equal(existsSync(f.entry), true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
});
