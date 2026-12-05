import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeProcessCwdProbe, readBoundedProcessCwdCensus, type UnreadableCwdDetail } from "#src/lib/process-cwd-census.js";
import { reapStaleWorktrees, reapStaleWorktreesAsync, writeRunLock, type WorktreeReapOpts } from "#src/lib/worker.js";

const reapers = [reapStaleWorktrees, reapStaleWorktreesAsync];
const name = "run-W1-T15026-terminal";
const stale: WorktreeReapOpts = { newestActivity: () => ({ mtimeMs: 0, complete: true }) };

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-live-cwd-")));
  const entry = join(root, name);
  mkdirSync(join(entry, "nested"), { recursive: true });
  return { root, entry, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** The short name of a pid the census could not read, so a CI log names the process, never its argv or cwd. */
function commOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
  } catch (error) {
    return `unreadable:${(error as NodeJS.ErrnoException).code ?? "unknown"}`;
  }
}

test("W1-T15026 a tree a live process works in is kept as live-cwd", { skip: !existsSync("/proc/self/cwd") }, async (t) => {
  // Record what the host's full census answers, without asserting it: a host whose login session runs same-uid
  // processes the census cannot read (sshd sessions, sudo children) answers unknown, and the log must say which pid.
  // A verified user manager and its exactly-identified `(sd-pam)` helper are skipped, not unknown.
  let hostDetail: UnreadableCwdDetail | undefined;
  const hostCensus = readBoundedProcessCwdCensus(join(realpathSync(tmpdir()), "rmd-live-cwd-host-probe"), {
    onUnreadable: (detail) => { hostDetail = detail; },
  });
  const unreadable = hostDetail ? ` comm=${commOf(hostDetail.pid)}` : "";
  t.diagnostic(`host cwd census: ${describeProcessCwdProbe(hostCensus, hostDetail) ?? hostCensus.state}${unreadable}`);
  for (const reap of reapers) {
    const f = fixture();
    const alias = `${f.root}-alias`;
    symlinkSync(f.root, alias, "dir");
    const child = spawn(process.execPath, ["-e", "process.send('ready'); setInterval(() => {}, 1000)"], {
      cwd: join(f.entry, "nested"),
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { ...process.env, NODE_V8_COVERAGE: undefined },
    });
    const exited = once(child, "exit");
    try {
      await once(child, "message");
      const processCwdCensus: NonNullable<WorktreeReapOpts["processCwdCensus"]> = (path) => {
        let yielded = false;
        return readBoundedProcessCwdCensus(realpathSync(path), {
          readNextPid: () => {
            if (yielded) return null;
            yielded = true;
            return String(child.pid);
          },
        });
      };
      const summary = await reap(alias, { ...stale, processCwdCensus });
      assert.deepEqual(summary.reaped, []);
      assert.deepEqual(summary.keptReasons, [{ name, reason: "live-cwd" }]);
      assert.equal(existsSync(f.entry), true);
      child.kill();
      await exited;
      // The same child-scoped census, now over an exited pid: the occupant leaving is what releases the tree.
      const cleared = await reap(alias, { ...stale, processCwdCensus });
      assert.deepEqual(cleared.reaped, [name]);
      assert.equal(existsSync(f.entry), false);
    } finally {
      child.kill();
      try {
        await exited;
      } finally {
        rmSync(alias, { force: true });
        f.cleanup();
      }
    }
  }
});

test("W1-T15026 a terminal tree no process works in is still reaped", async () => {
  for (const reap of reapers) {
    const f = fixture();
    let probes = 0;
    try {
      const summary = await reap(f.root, {
        ...stale,
        processCwdCensus: (path) => {
          probes++;
          assert.equal(path, f.entry);
          return { state: "clear", scanned: 1 };
        },
      });
      assert.equal(probes, 1);
      assert.deepEqual(summary.reaped, [name]);
      assert.deepEqual(summary.kept, []);
      assert.equal(existsSync(f.entry), false);
    } finally {
      f.cleanup();
    }
  }
});

test("W1-T15026 an undecidable census keeps the tree as cwd-unknown", async () => {
  const reasons = ["cwd_unreadable", "entry_bound", "wall_bound", "proc_unavailable"] as const;
  for (const reap of reapers) {
    for (const reason of reasons) {
      const f = fixture();
      try {
        const summary = await reap(f.root, {
          ...stale,
          processCwdCensus: () => ({ state: "unknown", scanned: 0, reason }),
        });
        assert.deepEqual(summary.reaped, [], reason);
        // The keep row names the probe's own reason, so a host whose census never decides is diagnosable.
        assert.deepEqual(summary.keptReasons, [{ name, reason: "cwd-unknown", error: reason }], reason);
        assert.equal(existsSync(f.entry), true);
      } finally {
        f.cleanup();
      }
    }
  }
});

test("a terminal tree that vanishes before the default CWD census is still recorded as reaped", async () => {
  for (const reap of reapers) {
    const f = fixture();
    try {
      const summary = await reap(f.root, {
        newestActivity: (path) => {
          assert.equal(path, f.entry);
          rmSync(path, { recursive: true, force: true });
          return { mtimeMs: 0, complete: true };
        },
      });
      assert.deepEqual(summary.reaped, [name]);
      assert.deepEqual(summary.keptReasons, []);
      assert.equal(existsSync(f.entry), false);
    } finally {
      f.cleanup();
    }
  }
});

test("a default CWD census canonicalization error other than absence keeps the tree", { skip: !existsSync("/proc") }, async (t) => {
  const stat = fs.statSync;
  for (const reap of reapers) {
    const f = fixture();
    const mocked = t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === "/proc") {
        rmSync(f.entry, { recursive: true, force: true });
        symlinkSync(f.entry, f.entry, "dir");
      }
      return Reflect.apply(stat, fs, args);
    });
    try {
      const summary = await reap(f.root, stale);
      assert.deepEqual(summary.reaped, []);
      assert.ok(summary.keptReasons);
      assert.equal(summary.keptReasons.length, 1);
      assert.equal(summary.keptReasons[0].name, name);
      assert.equal(summary.keptReasons[0].reason, "removal-failed");
      assert.match(summary.keptReasons[0].error!, /ELOOP/);
      assert.equal(fs.lstatSync(f.entry).isSymbolicLink(), true);
    } finally {
      mocked.mock.restore();
      f.cleanup();
    }
  }
});

test("the default census removes on a host without a process table and keeps a failed probe", async (t) => {
  const stat = fs.statSync;
  for (const reap of reapers) {
    for (const code of ["ENOENT", "EACCES", "EIO"]) {
      const f = fixture();
      const mocked = t.mock.method(fs, "statSync", (...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === "/proc") throw Object.assign(new Error(code), { code });
        return Reflect.apply(stat, fs, args);
      });
      try {
        const summary = await reap(f.root, stale);
        assert.deepEqual(summary.reaped, code === "ENOENT" ? [name] : []);
        assert.deepEqual(summary.keptReasons, code === "ENOENT" ? [] : [{ name, reason: "cwd-unknown", error: "proc_unavailable" }]);
        assert.equal(existsSync(f.entry), code !== "ENOENT");
      } finally {
        mocked.mock.restore();
        f.cleanup();
      }
    }
  }
});

test("existing keeps and a pass without candidates never read the process table", async () => {
  for (const reap of reapers) {
    const f = fixture();
    const processCwdCensus = (): never => assert.fail("an existing keep must not read /proc");
    try {
      const recent = await reap(f.root, { processCwdCensus });
      assert.deepEqual(recent.keptReasons, [{ name, reason: "recent-activity" }]);
      writeRunLock(f.entry, { pid: process.pid, run_id: "W1-T15026", startedAt: new Date().toISOString() });
      const locked = await reap(f.root, { ...stale, processCwdCensus });
      assert.deepEqual(locked.keptReasons, [{ name, reason: "live-pid" }]);
      const empty = await reap(f.root, { candidatePaths: [], processCwdCensus });
      assert.deepEqual(empty.reaped, []);
      assert.deepEqual(empty.kept, []);
    } finally {
      f.cleanup();
    }
  }
});

test("a survey applies the CWD guard and preserves an unoccupied candidate on disk", async () => {
  for (const reap of reapers) {
    for (const state of ["occupied", "clear"] as const) {
      const f = fixture();
      try {
        const summary = await reap(f.root, {
          ...stale,
          dryRun: true,
          processCwdCensus: () => state === "occupied"
            ? { state, scanned: 1, pid: process.pid }
            : { state, scanned: 1 },
        });
        assert.deepEqual(summary.reaped, state === "clear" ? [name] : []);
        assert.deepEqual(summary.keptReasons, state === "occupied" ? [{ name, reason: "live-cwd" }] : []);
        assert.equal(existsSync(f.entry), true);
      } finally {
        f.cleanup();
      }
    }
  }
});
