import assert from "node:assert/strict";
import fs from "node:fs";
import { hostname } from "node:os";
import { describe, test, type TestContext } from "node:test";
import { systemClock } from "#src/lib/clock.js";
import { isHolderStale } from "#src/lib/fs-race-safe.js";
import { acquireInflightLock, InflightLockError, readInflightLock, sweepStaleInflightLocks } from "#src/lib/inflight-lock.js";
import { withTempDir } from "#src/lib/tmp.js";
import { requiresLinux } from "#test/helpers/host-requirement.js";

const PID = 4242;
const OPERATOR_ORPHAN_LOCK_MS = 6 * 60 * 60_000;
const CLAIM = "fix-branch--owner--repo--run-W1-T11028-1";
const proof = "test/dispatch/an-orphaned-operator-run-releases-its-fix-branch-lock.test.ts";

function procStat(parent: number): string {
  const fields = Array<string>(50).fill("0");
  fields[0] = "S";
  fields[1] = String(parent);
  fields[19] = "100";
  return `${PID} (operator ) (run) ${fields.join(" ")}\n`;
}

function fixture(t: TestContext, opts: {
  parent?: number; ageMs?: number; runId?: string; host?: string; stat?: string;
  children?: string; unreadable?: "stat" | "tasks" | "children"; tasks?: string[];
} = {}) {
  const now = systemClock.now();
  t.mock.method(systemClock, "now", () => now);
  const holder = {
    pid: PID, host: opts.host ?? hostname(), run_id: opts.runId ?? "OPERATOR-fix-11028",
    startedAt: new Date(now - (opts.ageMs ?? OPERATOR_ORPHAN_LOCK_MS + 1)).toISOString(),
  };
  const reads: string[] = [];
  const read = fs.readFileSync;
  t.mock.method(fs, "readFileSync", ((path: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    const name = String(path);
    if (!name.startsWith(`/proc/${PID}/`)) return Reflect.apply(read, fs, [path, ...args]);
    reads.push(name);
    if (name === `/proc/${PID}/stat`) {
      if (opts.unreadable === "stat") throw new Error("EACCES: stat");
      return opts.stat ?? procStat(opts.parent ?? 1);
    }
    if (/\/task\/\d+\/children$/.test(name)) {
      if (opts.unreadable === "children") throw new Error("EACCES: children");
      return name.includes("/4243/") ? opts.children ?? "" : "";
    }
    assert.fail(`unexpected proc read: ${name}`);
  }) as typeof fs.readFileSync);
  const readdir = fs.readdirSync;
  t.mock.method(fs, "readdirSync", ((path: fs.PathLike, ...args: unknown[]) => {
    if (String(path) !== `/proc/${PID}/task`) return Reflect.apply(readdir, fs, [path, ...args]);
    reads.push(String(path));
    if (opts.unreadable === "tasks") throw new Error("EACCES: tasks");
    return opts.tasks ?? [String(PID), "4243"];
  }) as typeof fs.readdirSync);
  const logs: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => logs.push(args.join(" ")));
  return { holder, reads, logs };
}

const probes = { isPidAlive: () => true, getProcessStartTime: () => null };

describe(proof, { skip: requiresLinux("operator orphan detection reads Linux procfs") }, () => {
  test("W1-T11028 criterion a: next acquire reclaims an old childless operator adopted by init and records its identity and age", async (t) => {
    const { holder, reads, logs } = fixture(t);
    await withTempDir("operator-orphan", (dir) => {
      acquireInflightLock(dir, CLAIM, { run_id: holder.run_id, info: holder });
      const acquired = acquireInflightLock(dir, CLAIM, { run_id: "replacement", ...probes });
      try {
        assert.equal(readInflightLock(dir, CLAIM)?.run_id, "replacement");
        assert.equal(logs.length, 1);
        assert.match(logs[0], /reclaiming stale holder before unlink/);
        assert.ok(logs[0].includes(holder.run_id));
        assert.ok(logs[0].includes(`"pid": ${PID}`));
        assert.ok(logs[0].includes(`ageMs=${OPERATOR_ORPHAN_LOCK_MS + 1}`));
        assert.deepEqual(reads, [`/proc/${PID}/stat`, `/proc/${PID}/task`,
          `/proc/${PID}/task/${PID}/children`, `/proc/${PID}/task/4243/children`]);
      } finally { acquired.release(); }
    });
  });

  for (const [name, opts] of Object.entries({
    "parent other than init": { parent: 20 },
    "parent outside the visible namespace": { parent: 0 },
    "child owned by a nonleader thread": { children: "8181 \n" },
    "younger than six hours": { ageMs: OPERATOR_ORPHAN_LOCK_MS - 1 },
    "exactly six hours": { ageMs: OPERATOR_ORPHAN_LOCK_MS },
    "nonoperator run": { runId: "SWEEP-123" },
    "operator marker inside another run id": { runId: "run-OPERATOR-123" },
    "foreign host": { host: "another-operator-host" },
    "unreadable stat": { unreadable: "stat" as const },
    "unreadable task list": { unreadable: "tasks" as const },
    "unreadable children": { unreadable: "children" as const },
    "malformed stat": { stat: `${PID} (operator) S 1\n` },
    "empty task list": { tasks: [] },
    "missing leader": { tasks: ["4243"] },
  })) {
    test(`W1-T11028 criterion a: ${name} keeps the holder live`, async (t) => {
      const { holder, logs } = fixture(t, opts);
      await withTempDir("operator-orphan", (dir) => {
        const original = acquireInflightLock(dir, CLAIM, { run_id: holder.run_id, info: holder });
        try {
          assert.throws(() => acquireInflightLock(dir, CLAIM, { run_id: "replacement", ...probes }), InflightLockError);
          assert.deepEqual(readInflightLock(dir, CLAIM), holder);
          assert.deepEqual(sweepStaleInflightLocks(dir, probes).reaped, []);
          assert.equal(logs.some((row) => row.includes("reclaiming")), false);
          if ("unreadable" in opts) assert.ok(logs.some((row) => row.includes(`EACCES: ${opts.unreadable}`)));
        } finally { original.release(); }
      });
    });
  }

  test("the periodic sweep reclaims the same operator orphan and logs its age", async (t) => {
    const { holder, logs } = fixture(t);
    await withTempDir("operator-orphan", (dir) => {
      acquireInflightLock(dir, CLAIM, { run_id: holder.run_id, info: holder });
      assert.deepEqual(sweepStaleInflightLocks(dir, probes).reaped, [CLAIM]);
      assert.equal(readInflightLock(dir, CLAIM), null);
      assert.ok(logs[0].includes(`ageMs=${OPERATOR_ORPHAN_LOCK_MS + 1}`));
    });
  });

  test("strict acquisition preserves an orphaned holder", async (t) => {
    const { holder, reads } = fixture(t);
    await withTempDir("operator-orphan", (dir) => {
      const original = acquireInflightLock(dir, CLAIM, { run_id: holder.run_id, info: holder });
      try {
        assert.throws(() => acquireInflightLock(dir, CLAIM, { run_id: "replacement", reclaim: false }), { code: "EEXIST" });
        assert.deepEqual(reads, []);
        assert.deepEqual(readInflightLock(dir, CLAIM), holder);
      } finally { original.release(); }
    });
  });

  test("the real proc probe keeps the running test process with its actual parent live", () => {
    assert.ok(process.ppid > 1);
    assert.equal(isHolderStale({ pid: process.pid, run_id: "OPERATOR-real-proc",
      startedAt: new Date(systemClock.now() - 7 * 60 * 60_000).toISOString() }, probes), false);
  });
});
