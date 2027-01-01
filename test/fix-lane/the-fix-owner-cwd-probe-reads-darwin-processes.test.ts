import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  describeProcessCwdProbe, readBoundedProcessCwdCensus,
  type ProcessCwdCensusDeps, type UnreadableCwdDetail,
} from "#src/lib/process-cwd-census.js";
import { requiresDarwin, requiresPosix } from "#test/helpers/host-requirement.js";

const OWNER = "/var/fix-owner";
const UID = 501;
const OTHER = process.pid + 100_000;
const SELF = `${process.pid} 1 ${UID}\n`;
const CONTROL = `p${process.pid}\nn${process.cwd()}\n`;
type CommandResult = Awaited<ReturnType<NonNullable<ProcessCwdCensusDeps["runDarwinCommand"]>>>;

function output(stdout: string, status = 0): CommandResult {
  return { stdout, stderr: "", status, signal: null };
}

function world(ps = SELF, lsof = CONTROL, recheck = output("", 1)) {
  const calls: Array<{ file: string; args: string[]; timeout: number | undefined }> = [];
  const deps: ProcessCwdCensusDeps = {
    platform: "darwin", ownUid: UID, clock: { now: () => 0 },
    realpath: (path) => path.replace(/^\/var\//, "/private/var/"),
    runDarwinCommand: (file, args, options) => {
      calls.push({ file, args, timeout: options.timeout });
      assert.deepEqual(options.env, { LC_ALL: "C" });
      assert.equal(options.encoding, "utf8");
      assert.equal(options.killSignal, "SIGKILL");
      assert.ok(options.timeout! > 0);
      if (file === "/usr/sbin/lsof") {
        assert.deepEqual(args, ["-a", "-u", String(UID), "-d", "cwd", "-n", "-P", "-F", "pn"]);
        return output(lsof);
      }
      assert.equal(file, "/bin/ps");
      if (args[0] === "-axo") {
        assert.deepEqual(args, ["-axo", "pid=,ppid=,uid="]);
        return output(ps);
      }
      assert.deepEqual(args, ["-p", String(OTHER), "-o", "pid=,ppid=,uid="]);
      return recheck;
    },
  };
  return { deps, calls };
}

describe("test/fix-lane/the-fix-owner-cwd-probe-reads-darwin-processes.test.ts", () => {
  test("W1-T11753 criterion a: the Apple tool proof runs on Darwin and declares its requirement elsewhere", () => {
    for (const platform of ["darwin", "linux", "win32", "freebsd"] as const) {
      assert.equal(requiresDarwin("Apple ps and lsof", { platform }),
        platform === "darwin" ? false : "Darwin-only: Apple ps and lsof");
    }
    assert.equal(requiresDarwin("Apple ps and lsof"),
      requiresDarwin("Apple ps and lsof", { platform: process.platform }));
  });

  test("W1-T11753 criterion a: clear requires the self pid at its realpath cwd", async () => {
    const { deps, calls } = world();
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), { state: "clear", scanned: 1 });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].timeout, 10_000);
  });

  test("W1-T11753 criterion a: the production reader returns a census synchronously on Darwin", () => {
    const { deps } = world();
    assert.deepEqual(readBoundedProcessCwdCensus(OWNER, deps), { state: "clear", scanned: 1 });
  });

  test("W1-T11753 criterion a: Linux keeps its synchronous proc occupancy and namespace decisions", () => {
    const { deps, calls } = world();
    deps.platform = "linux";
    deps.readNextPid = () => String(OTHER);
    deps.readCwd = () => `${OWNER}/src`;
    assert.deepEqual(readBoundedProcessCwdCensus(OWNER, deps), { state: "occupied", scanned: 1, pid: OTHER });
    deps.readOwnerPidNs = () => ({ kind: "namespace", pidNs: "pid:[111]" });
    deps.readOwnPidNs = () => "pid:[222]";
    deps.readOwnContainerId = () => undefined;
    assert.deepEqual(readBoundedProcessCwdCensus(OWNER, deps),
      { state: "unknown", scanned: 0, reason: "foreign_pid_namespace", ownerPidNs: "pid:[111]" });
    assert.equal(calls.length, 0);
  });

  test("W1-T11753 criterion a: the default runner executes the Apple tools with the bounded options", (t) => {
    const { deps, calls } = world();
    const run = deps.runDarwinCommand!;
    t.mock.method(childProcess, "spawnSync", run);
    deps.runDarwinCommand = undefined;
    assert.deepEqual(readBoundedProcessCwdCensus(OWNER, deps), { state: "clear", scanned: 1 });
    assert.deepEqual(calls.map(({ file }) => file), ["/bin/ps", "/usr/sbin/lsof"]);
  });

  test("W1-T11753 criterion a: the host platform selects Darwin without a platform input from callers", {
    skip: requiresPosix("the Darwin reader uses the host uid"),
  }, (t) => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    t.after(() => Object.defineProperty(process, "platform", platform));
    const owner = mkdtempSync(join(tmpdir(), "rmd-w1t11753-defaults-"));
    t.after(() => rmSync(owner, { recursive: true, force: true }));
    const run = t.mock.method(childProcess, "spawnSync", (file: string) => output(file === "/bin/ps"
      ? `${process.pid} 1 ${process.getuid!()}\n` : CONTROL));
    assert.deepEqual(readBoundedProcessCwdCensus(owner), { state: "clear", scanned: 1 });
    assert.deepEqual(run.mock.calls.map(({ arguments: args }) => args[0]), ["/bin/ps", "/usr/sbin/lsof"]);
  });

  test("W1-T11753 criterion a: occupied below a /private/var alias, including a process born after ps", async () => {
    for (const ps of [SELF, `${SELF}${OTHER} 1 ${UID}\n`]) {
      const { deps } = world(ps, `${CONTROL}p${OTHER}\nn/private/var/fix-owner/src\n`);
      assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), {
        state: "occupied", scanned: ps === SELF ? 1 : 2, pid: OTHER,
      });
    }
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, world(SELF, `${CONTROL}p${OTHER}\nn/var/fix-owner-other\n`).deps),
      { state: "clear", scanned: 1 });
  });

  test("W1-T11753 criterion a: absent or mismatched positive controls fail closed", async () => {
    for (const lsof of ["", `p${OTHER}\nn/tmp\n`, `p${process.pid}\nn/wrong\n`, `p${process.pid}\n`]) {
      assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, world(SELF, lsof).deps),
        { state: "unknown", scanned: 1, reason: "darwin_control_failed" });
    }
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, world(`${OTHER} 1 ${UID}\n`).deps),
      { state: "unknown", scanned: 1, reason: "darwin_control_failed" });
  });

  test("W1-T11753 criterion a: missing tools, unsuccessful exits, signals and runner errors fail closed", async () => {
    for (const file of ["/bin/ps", "/usr/sbin/lsof"]) {
      for (const failure of [
        { result: output("", 1), reason: file === "/bin/ps" ? "darwin_ps_failed" : "darwin_lsof_failed" },
        { result: { ...output(""), status: null, error: Object.assign(new Error("missing"), { code: "ENOENT" }) }, reason: "darwin_tool_unavailable" },
        { result: { ...output(""), status: null, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }, reason: "wall_bound" },
        { result: { ...output(""), status: null, signal: "SIGKILL" as const }, reason: file === "/bin/ps" ? "darwin_ps_failed" : "darwin_lsof_failed" },
      ]) {
        const { deps } = world();
        const run = deps.runDarwinCommand!;
        deps.runDarwinCommand = (tool, args, options) => tool === file ? failure.result : run(tool, args, options);
        assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), {
          state: "unknown", scanned: file === "/bin/ps" ? 0 : 1, reason: failure.reason,
        });
      }
      for (const code of ["ENOENT", "ETIMEDOUT", "EACCES"]) {
        const { deps } = world();
        const run = deps.runDarwinCommand!;
        deps.runDarwinCommand = (tool, args, options) => {
          if (tool === file) throw Object.assign(new Error(code), { code });
          return run(tool, args, options);
        };
        const reason = code === "ENOENT" ? "darwin_tool_unavailable" : code === "ETIMEDOUT" ? "wall_bound"
          : file === "/bin/ps" ? "darwin_ps_failed" : "darwin_lsof_failed";
        assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), { state: "unknown", scanned: file === "/bin/ps" ? 0 : 1, reason });
      }
    }
  });

  test("W1-T11753 criterion a: a live same-uid pid without a cwd is reported, with no ancestor attribution", async () => {
    const { deps } = world(`${SELF}${OTHER} ${process.pid} ${UID}\n`, CONTROL, output(`${OTHER} ${process.pid} ${UID}\n`));
    let detail: UnreadableCwdDetail | undefined;
    deps.onUnreadable = (value) => { detail = value; };
    const census = await readBoundedProcessCwdCensus(OWNER, deps);
    assert.deepEqual(census, { state: "unknown", scanned: 2, reason: "cwd_unreadable" });
    assert.deepEqual(detail, { pid: OTHER, errno: "darwin_cwd_missing", uid: "same" });
    assert.equal(describeProcessCwdProbe(census, detail), `cwd_unreadable pid=${OTHER} errno=darwin_cwd_missing uid=same`);
  });

  test("W1-T11753 criterion a: a missing cwd is skipped only after ps proves the pid exited", async () => {
    for (const ps of [SELF, `${SELF}${OTHER} 1 ${UID}\n`]) {
      const { deps, calls } = world(ps, `${CONTROL}p${OTHER}\n`, output("", 1));
      assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), { state: "clear", scanned: ps === SELF ? 1 : 2 });
      assert.equal(calls.length, 3);
    }
    for (const recheck of [output("bad"), output(""), output("", 2), { ...output("", 1), stderr: "ps: denied" }]) {
      const census = await readBoundedProcessCwdCensus(OWNER, world(`${SELF}${OTHER} 1 ${UID}\n`, CONTROL, recheck).deps);
      assert.equal(census.state, "unknown");
    }
  });

  test("W1-T11753 criterion a: foreign uids are skipped and counted even if lsof lists their cwd", async () => {
    const { deps, calls } = world(`${SELF}${OTHER} 0 0\n`, `${CONTROL}p${OTHER}\nn/var/fix-owner\n`);
    const census = await readBoundedProcessCwdCensus(OWNER, deps);
    assert.deepEqual(census, { state: "clear", scanned: 2, skippedForeign: 1 });
    assert.equal(describeProcessCwdProbe(census), "clear skipped_foreign=1");
    assert.equal(calls.length, 2);
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, world(`${SELF}${OTHER} 0 0\n`).deps), census);
  });

  test("W1-T11753 criterion a: unparseable fields and ambiguous escaped paths never read clear", async () => {
    for (const ps of ["", "pid ppid uid\n", `${process.pid} ? ${UID}\n`, `${process.pid} 1 9007199254740992\n`, `${SELF}${SELF}`]) {
      const census = await readBoundedProcessCwdCensus(OWNER, world(ps).deps);
      assert.equal(census.state === "unknown" && census.reason, "darwin_output_unparseable");
    }
    for (const lsof of [`n/tmp\n${CONTROL}`, `${CONTROL}qbad\n`, `${CONTROL}pNaN\n`, `${CONTROL}${CONTROL}`,
      `${CONTROL}p${OTHER}\nn/var/a\\x20b\n`, `${CONTROL}p${OTHER}\nnrelative\n`, `${CONTROL}p${OTHER}\nn/tmp\nn/other\n`]) {
      assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, world(SELF, lsof).deps),
        { state: "unknown", scanned: 1, reason: "darwin_output_unparseable" });
    }
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, world(SELF, CONTROL.replace("\nn", "\nfcwd\nn")).deps),
      { state: "clear", scanned: 1 });
  });

  test("W1-T11753 criterion a: entry and total wall bounds fail closed and each spawn uses the remaining budget", async () => {
    const bounded = world(`${SELF}${OTHER} 1 ${UID}\n`);
    bounded.deps.maxEntries = 1;
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, bounded.deps), { state: "unknown", scanned: 1, reason: "entry_bound" });
    assert.equal(bounded.calls.length, 1);
    const { deps, calls } = world();
    let now = 0;
    deps.clock = { now: () => now };
    deps.wallMs = 500;
    const run = deps.runDarwinCommand!;
    deps.runDarwinCommand = (file, args, options) => {
      const result = run(file, args, options);
      now += 300;
      return result;
    };
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), { state: "unknown", scanned: 1, reason: "wall_bound" });
    assert.deepEqual(calls.map((call) => call.timeout), [500, 200]);
    deps.wallMs = 0;
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), { state: "unknown", scanned: 0, reason: "wall_bound" });
  });

  test("W1-T11753 criterion a: canonicalization failures retain the owner and name an unreadable process", async () => {
    for (const path of [OWNER, process.cwd(), "/unreadable-self", "/unreadable-child"]) {
      const { deps } = world(SELF, `p${process.pid}\nn${path === "/unreadable-self" ? path : process.cwd()}\np${OTHER}\nn/unreadable-child\n`);
      const canonical = deps.realpath!;
      let detail: UnreadableCwdDetail | undefined;
      deps.onUnreadable = (value) => { detail = value; };
      deps.realpath = (value) => {
        if (value === path) throw Object.assign(new Error("denied"), { code: "EACCES" });
        return canonical(value);
      };
      const census = await readBoundedProcessCwdCensus(OWNER, deps);
      const reason = path === OWNER || path === process.cwd() ? "darwin_realpath_failed"
        : path === "/unreadable-self" ? "darwin_control_failed" : "cwd_unreadable";
      assert.equal(census.state === "unknown" && census.reason, reason);
      if (path === "/unreadable-child") assert.deepEqual(detail, { pid: OTHER, errno: "EACCES", uid: "same" });
    }
  });

  test("W1-T11753 criterion a: the default realpath reader resolves a real directory alias", async () => {
    const root = mkdtempSync(join(tmpdir(), "rmd-w1t11753-"));
    try {
      const owner = join(root, "owner");
      mkdirSync(join(owner, "src"), { recursive: true });
      const alias = join(root, "alias");
      symlinkSync(owner, alias, "dir");
      const { deps } = world(SELF, `${CONTROL}p${OTHER}\nn${join(alias, "src")}\n`);
      deps.realpath = undefined;
      assert.deepEqual(await readBoundedProcessCwdCensus(owner, deps), { state: "occupied", scanned: 1, pid: OTHER });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("W1-T11753 criterion a: an injected pid table keeps the existing proc reader even on Darwin", async () => {
    const { deps, calls } = world();
    const pids = [String(OTHER)];
    deps.readNextPid = () => pids.shift() ?? null;
    deps.readCwd = () => `${OWNER}/src`;
    assert.deepEqual(await readBoundedProcessCwdCensus(OWNER, deps), { state: "occupied", scanned: 1, pid: OTHER });
    assert.equal(calls.length, 0);
  });

  test("W1-T11753 criterion a: real Darwin tools pass the control for a fresh temp dir over twenty runs", {
    skip: requiresDarwin("Apple ps and lsof"),
    timeout: 240_000,
  }, async (t) => {
    const fields = spawnSync("/usr/sbin/lsof", ["-F?"], { encoding: "utf8", env: { LC_ALL: "C" }, timeout: 10_000, killSignal: "SIGKILL" });
    assert.ifError(fields.error);
    assert.match(fields.stdout + fields.stderr, /^\s*p\s+(?:PID|process (?:ID|id|identifier))/m);
    assert.match(fields.stdout + fields.stderr, /^\s*n\s+(?:file\s+)?name/m);
    const owner = mkdtempSync(join(tmpdir(), "rmd-w1t11753-host-"));
    try {
      const samples: number[] = [];
      for (let i = 0; i < 20; i += 1) {
        const started = performance.now();
        const census = await readBoundedProcessCwdCensus(realpathSync(owner));
        samples.push(performance.now() - started);
        assert.ok(census.state === "clear" || census.state === "occupied", JSON.stringify(census));
      }
      t.diagnostic(`Apple lsof -F?: p=PID, n=name; ps+lsof census wall ms: ${JSON.stringify(samples)}`);
    } finally {
      rmSync(owner, { recursive: true, force: true });
    }
  });
});
