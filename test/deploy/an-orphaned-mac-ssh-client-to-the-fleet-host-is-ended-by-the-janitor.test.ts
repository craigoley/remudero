import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const uid = process.getuid!();
const start = "Mon Dec 21 01:02:03 2026";
const snapshot = (pid = 41001, command = "ssh remudero TOKEN=private REGION=west echo hello", parent = 1, owner = uid, stamp = start) =>
  `${pid} ${parent} ${owner} ${stamp} 02-03:04:05 ${command}\n`;
const fd = (number: number, type: string, name?: string) =>
  `f${number}\nt${type}\n${type === "PIPE" ? "d" : "D"}0x1234\n${name === undefined ? "" : `n${name}\n`}`;
const lsof = (output = fd(1, "CHR", "/dev/null") + fd(2, "PIPE"), pid = 41001) =>
  `p${pid}\nfcwd\ntDIR\nn/\n${output}`;

function rig() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "rmd-orphan-ssh-")));
  const home = join(root, "home"), scratch = join(root, "scratch"), bin = join(root, "bin"), install = join(root, "install");
  for (const path of [home, scratch, bin, install]) mkdirSync(path);
  // An installed janitor plus its required guards; unrelated optional cleanup helpers are absent.
  for (const [source, target] of [
    ["deploy/mac/remudero-janitor.sh", "remudero-janitor.sh"],
    ["deploy/workspace-retirement-guard.sh", "workspace-retirement-guard.sh"],
    ["deploy/dependency-seed-guard.sh", "dependency-seed-guard.sh"],
  ]) copyFileSync(join(REPO_ROOT, source!), join(install, target!));
  const script = (name: string, body: string) => {
    const path = join(bin, name); writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 }); return path;
  };
  // The disk phases see an empty fixture process view. Only the new phase uses the scripted probes.
  script("ps", "exit 0"); script("lsof", "exit 1");
  const ps = script("orphan-ps", `printf 'ps %s\\n' "$*" >> "$PROBE_ROOT/calls"
case " $* " in *" -p "*) cat "$PROBE_ROOT/fresh" ;; *) cat "$PROBE_ROOT/snapshot" ;; esac`);
  const probe = script("orphan-lsof", `printf 'lsof %s\\n' "$*" >> "$PROBE_ROOT/calls"
pid=; while [ "$#" -gt 0 ]; do if [ "$1" = -p ]; then shift; pid=$1; fi; shift; done
cat "$PROBE_ROOT/fd-$pid"
[ ! -f "$PROBE_ROOT/lsof-stderr" ] || cat "$PROBE_ROOT/lsof-stderr" >&2
exit "$(cat "$PROBE_ROOT/lsof-code")"`);
  const kill = script("orphan-kill", `printf '%s\\n' "$*" >> "$PROBE_ROOT/signals"
python3 -c 'import time; print(time.monotonic_ns())' >> "$PROBE_ROOT/signal-times"
if [ -f "$PROBE_ROOT/reuse-after-term" ]; then cp "$PROBE_ROOT/reuse-after-term" "$PROBE_ROOT/fresh"; fi`);
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, TMPDIR: scratch, PATH: `${bin}:${process.env.PATH}`, PROBE_ROOT: root,
    REMUDERO_JANITOR_ACCOUNT_HOME: home, REMUDERO_JANITOR_SCAN_ROOTS: scratch,
    REMUDERO_JANITOR_DIRECTORY_ROOTS: scratch, REMUDERO_JANITOR_LOG: join(root, "janitor.log"),
    REMUDERO_JANITOR_DECISION_LOG: join(root, "decisions"), REMUDERO_JANITOR_LOCK_DIR: join(root, "lock"),
    REMUDERO_JANITOR_ORPHAN_SSH_OS: "Darwin", REMUDERO_JANITOR_ORPHAN_SSH_PS: ps,
    REMUDERO_JANITOR_ORPHAN_SSH_LSOF: probe, REMUDERO_JANITOR_ORPHAN_SSH_KILL: kill,
    REMUDERO_JANITOR_ORPHAN_SSH_GRACE_S: "0", REMUDERO_JANITOR_FLEET_SSH_HOSTS: "remudero",
    PRIVATE_ENV_SENTINEL: "must-never-be-read-or-logged",
  };
  const put = (name: string, value: string) => writeFileSync(join(root, name), value);
  put("snapshot", snapshot()); put("fresh", snapshot()); put("fd-41001", lsof()); put("lsof-code", "0");
  const state = join(home, ".local/state/remudero/janitor-orphan-ssh.tsv");
  const rows = () => readFileSync(join(root, "decisions"), "utf8").split("\n").map(line => line.split("\t"))
    .filter(row => row[3] === "orphaned_ssh_client");
  const signals = () => existsSync(join(root, "signals")) ? readFileSync(join(root, "signals"), "utf8").trim().split("\n") : [];
  const pass = (apply = true) => {
    const result = spawnSync("bash", [join(install, "remudero-janitor.sh"), apply ? "--apply" : "--dry-run"],
      { encoding: "utf8", timeout: 30_000, env });
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout;
  };
  return { root, env, put, state, rows, signals, pass, drop: () => rmSync(root, { recursive: true, force: true }) };
}

test("W1-T13978 criterion 1: two qualifying passes terminate then kill and write one bounded decision per client", () => {
  const r = rig();
  try {
    r.env.REMUDERO_JANITOR_FLEET_SSH_HOSTS = undefined; // exercise the production default alias
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_GRACE_S = "1";
    const remote = `echo 'hello world' ${"x".repeat(100)}`;
    const command = `ssh -n -p 22 -oBatchMode=yes remudero TOKEN='private value' REGION=west ${remote}`;
    r.put("snapshot", snapshot(41001, command)); r.put("fresh", snapshot(41001, command));
    r.pass();
    assert.deepEqual(r.signals(), []);
    assert.equal(readFileSync(r.state, "utf8"), `41001\t${start}\n`);
    assert.deepEqual(r.rows().map(row => row[2]), ["planned"]);
    r.pass();
    assert.deepEqual(r.signals(), ["-TERM 41001", "-KILL 41001"]);
    const times = readFileSync(join(r.root, "signal-times"), "utf8").trim().split("\n").map(BigInt);
    assert.ok(times[1]! - times[0]! >= 1_000_000_000n, "SIGKILL follows the grace period");
    assert.deepEqual(r.rows().map(row => row[2]), ["planned", "stop"]);
    const message = r.rows()[1]![4]!;
    assert.ok(message.includes("pid=41001 age=02-03:04:05 host=remudero"));
    assert.ok(message.includes(`command=${remote.slice(0, 80)}; SIGTERM sent; SIGKILL sent`));
    assert.doesNotMatch(readFileSync(join(r.root, "decisions"), "utf8"), /TOKEN|REGION|private value|must-never-be-read/);
    const calls = readFileSync(join(r.root, "calls"), "utf8");
    assert.ok(calls.includes("ps -axww -o pid=,ppid=,uid=,lstart=,etime=,command="));
    assert.ok(calls.includes("lsof -nP -a -p 41001 -d cwd,1,2 -FpfdDtn"));
    assert.equal(calls.split("\n").filter(line => line.startsWith("lsof ")).length, 2);
  } finally { r.drop(); }
});

test("W1-T13978 criterion 1: dry runs only plan; closed fds and reader-less pipes qualify; alias configuration reaches the phase", () => {
  for (const output of ["", fd(1, "PIPE", ", cnt=3") + fd(2, "CHR", "/dev/null"), fd(1, "PIPE")]) {
    const r = rig();
    try {
      r.env.REMUDERO_JANITOR_FLEET_SSH_HOSTS = "remudero fleet-two";
      r.put("snapshot", snapshot(41001, "/usr/bin/ssh fleet-two echo ok"));
      r.put("fresh", snapshot(41001, "/usr/bin/ssh fleet-two echo ok")); r.put("fd-41001", lsof(output));
      r.pass(false); r.pass(false);
      assert.deepEqual(r.signals(), []);
      assert.deepEqual(r.rows().map(row => row[2]), ["planned", "planned"]);
      r.pass(); assert.deepEqual(r.signals(), ["-TERM 41001", "-KILL 41001"]);
      r.put("snapshot", ""); r.pass(); assert.equal(readFileSync(r.state, "utf8"), "");
    } finally { r.drop(); }
  }
});

test("W1-T13978 criterion 2: a deliberate file, live tty, pipe reader or unanswerable fd probe keeps the orphan", () => {
  const r = rig();
  try {
    const file = join(r.root, "nohup output"); writeFileSync(file, "watcher output");
    const shapes: [string, string][] = [
      [fd(1, "REG", file), "regular file"],
      [fd(2, "CHR", "/dev/tty"), "live tty"],
      [fd(2, "PIPE", "->0xabc123"), "pipe reader"],
      [fd(1, "PIPE", "->0xabc123, cnt=12"), "pipe reader"],
      [fd(1, "PIPE", "unrecognized"), "unknown"],
      [fd(1, "PIPE").replace("d0x1234\n", ""), "unknown"],
      [fd(2, "sock", "unrecognized"), "unknown"],
    ];
    for (const [shape, reason] of shapes) {
      r.put("fd-41001", lsof(shape)); r.pass(); r.pass();
      assert.equal(r.rows().at(-1)![2], "keep"); assert.ok(r.rows().at(-1)![4]!.includes(reason));
      assert.equal(readFileSync(r.state, "utf8"), "");
    }
    for (const shape of ["", "garbage\n", "p41001\n", "p41002\nfcwd\ntDIR\nn/\n", "p41001\nfcwd\n"]) {
      r.put("fd-41001", shape); r.pass(); assert.ok(r.rows().at(-1)![4]!.includes("unknown"));
    }
    r.put("fd-41001", lsof());
    r.put("lsof-code", "1"); r.pass(); assert.ok(r.rows().at(-1)![4]!.includes("failed"));
    r.put("lsof-code", "0"); r.put("lsof-stderr", "permission denied"); r.pass();
    assert.ok(r.rows().at(-1)![4]!.includes("failed"));
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_LSOF = join(r.root, "missing-lsof"); r.pass();
    assert.ok(r.rows().at(-1)![4]!.includes("no lsof"));
    assert.deepEqual(r.signals(), []);
    assert.equal(r.rows().length, shapes.length * 2 + 8, "one keep decision per orphan per pass");
  } finally { r.drop(); }
});

test("W1-T13978 criterion 3: parented, foreign, non-fleet, non-ssh, reused pids and Linux are never signalled", () => {
  const r = rig();
  try {
    for (const line of [snapshot(41001, "ssh remudero echo ok", 42), snapshot(41001, "ssh remudero echo ok", 1, uid + 1),
      snapshot(41001, "ssh elsewhere echo ok"), snapshot(41001, "autossh remudero echo ok"),
      snapshot(41001, "bash ssh remudero"), snapshot(41001, "ssh -o remudero elsewhere echo ok")]) {
      r.put("snapshot", line); r.put("fresh", line); r.pass(); r.pass();
      assert.equal(readFileSync(r.state, "utf8"), "");
    }
    assert.deepEqual(r.rows(), []);
    r.put("snapshot", snapshot()); r.put("fresh", snapshot()); r.pass();
    r.put("snapshot", snapshot(41001, "ssh remudero echo ok", 1, uid, "Mon Dec 21 02:02:03 2026"));
    r.pass(); assert.equal(r.rows().at(-1)![2], "planned");
    r.put("fresh", snapshot(41001, "ssh remudero echo ok", 55));
    r.pass(); assert.ok(r.rows().at(-1)![4]!.includes("identity changed/unverified"));
    r.put("snapshot", snapshot()); r.put("fresh", snapshot());
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_OS = "Linux";
    assert.match(r.pass(), /Darwin only/); r.pass();
    assert.deepEqual(r.signals(), []);
    assert.doesNotMatch(readFileSync(join(r.root, "calls"), "utf8"), /(?:-E| e(?: |$)|environ)/m);
    assert.doesNotMatch(readFileSync(join(r.root, "decisions"), "utf8"), /must-never-be-read-or-logged/);
  } finally { r.drop(); }
});

test("the pid is rechecked before SIGKILL and losing eligibility resets the observation", () => {
  const r = rig();
  try {
    r.pass(); r.put("reuse-after-term", snapshot(41001, "ssh remudero echo ok", 1, uid, "Tue Dec 22 01:02:03 2026"));
    r.pass(); assert.deepEqual(r.signals(), ["-TERM 41001"]);
    assert.ok(r.rows().at(-1)![4]!.endsWith("SIGTERM sent"));
    r.put("fd-41001", lsof(fd(1, "PIPE", "->0x123"))); r.pass();
    r.put("fd-41001", lsof()); r.pass(); assert.equal(r.rows().at(-1)![2], "planned");
  } finally { r.drop(); }
});

test("a failed process snapshot resets the observation and failed signal commands name the client", () => {
  const r = rig();
  try {
    r.pass();
    const ps = r.env.REMUDERO_JANITOR_ORPHAN_SSH_PS;
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_PS = join(r.root, "missing-ps"); r.pass();
    assert.ok(r.rows().at(-1)![4]!.includes("ps snapshot failed"));
    assert.equal(existsSync(r.state), false);
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_PS = ps; r.pass();
    assert.equal(r.rows().at(-1)![2], "planned"); assert.deepEqual(r.signals(), []);
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_KILL = join(r.root, "missing-kill"); r.pass();
    assert.ok(r.rows().at(-1)![4]!.includes("pid=41001"));
    assert.ok(r.rows().at(-1)![4]!.includes("SIGTERM failed"));
  } finally { r.drop(); }
});

test("a real Darwin orphan with a reader-less pipe is observed then ended with the default probes", { skip: process.platform !== "darwin" }, async () => {
  const r = rig(); let pid: number | undefined;
  let launcher: ReturnType<typeof spawn> | undefined;
  try {
    const source = join(r.root, "stub.c"), executable = join(r.root, "ssh"), pidfile = join(r.root, "pid");
    const host = `rmd-fixture-${process.pid}-${r.root.slice(-6)}`;
    r.env.REMUDERO_JANITOR_FLEET_SSH_HOSTS = host;
    writeFileSync(source, '#include <signal.h>\n#include <unistd.h>\nint main(void) { signal(SIGTERM, SIG_IGN); for (;;) pause(); }\n');
    execFileSync("cc", [source, "-o", executable]);
    launcher = spawn("python3", ["-c", `import os, sys
child = os.fork()
if child == 0:
    os.setsid()
    orphan = os.fork()
    if orphan: os._exit(0)
    os.dup2(1, 2)
    with open(sys.argv[2], 'w') as out: out.write(str(os.getpid()))
    os.execv(sys.argv[1], [sys.argv[1], sys.argv[3], 'echo', 'native'])
os.waitpid(child, 0)
`, executable, pidfile, host], { stdio: ["ignore", "pipe", "ignore"] });
    await once(launcher, "exit");
    for (let n = 0; !existsSync(pidfile) && n < 50; n++) await delay(20);
    pid = Number(readFileSync(pidfile, "utf8")); assert.ok(pid > 1);
    const probe = () => execFileSync("/usr/sbin/lsof", ["-nP", "-a", "-p", String(pid), "-d", "cwd,1,2", "-FpfdDtn"], { encoding: "utf8" });
    assert.match(probe(), /n->0x[0-9a-f]+/i, "native lsof sees the Node process holding the read end");
    writeFileSync(join(r.root, "bin/ps"), '#!/bin/sh\nexec /bin/ps "$@"\n', { mode: 0o755 });
    writeFileSync(join(r.root, "bin/lsof"), '#!/bin/sh\nexec /usr/sbin/lsof "$@"\n', { mode: 0o755 });
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_PS = undefined;
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_LSOF = undefined;
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_KILL = undefined;
    r.env.REMUDERO_JANITOR_ORPHAN_SSH_OS = undefined;
    r.pass(); assert.ok(r.rows().some(row => row[2] === "keep" && row[4]!.includes(`pid=${pid} `)));
    launcher.stdout!.destroy(); await delay(100);
    const readerless = probe(); assert.match(readerless, /tPIPE/); assert.doesNotMatch(readerless, /n->0x/);
    r.pass(); assert.ok(r.rows().some(row => row[2] === "planned" && row[4]!.includes(`pid=${pid} `)));
    r.pass(); assert.ok(r.rows().some(row => row[2] === "stop" && row[4]!.includes(`pid=${pid} `)));
    for (let n = 0; n < 50; n++) {
      if (spawnSync("/bin/ps", ["-p", String(pid)], { encoding: "utf8" }).status !== 0) { pid = undefined; break; }
      await delay(20);
    }
    assert.equal(pid, undefined, "the real orphan has exited");
  } finally {
    launcher?.stdout?.destroy();
    if (pid) {
      const current = spawnSync("/bin/ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
      if (current.status === 0 && current.stdout.trim().startsWith(`${join(r.root, "ssh")} `)) {
        try { process.kill(pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
    r.drop();
  }
});
