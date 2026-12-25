import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { enrollTranscriptStore, fixture } from "#test/helpers/host-cleanup-fixture.js";

const broker = join(REPO_ROOT, "deploy", "rmd-claude-transcript-admission.py");
const relay = join(REPO_ROOT, "deploy", "rmd-claude-transcript-admission-client.py");
const shimSource = join(REPO_ROOT, "deploy", "rmd-claude-transcript-admission-shim.c");
const launcher = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");

/** The unified cgroup the test process runs in: the writers' "original" cgroup, read from the live kernel. */
function currentCgroup(): string | undefined {
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"));
    return line === undefined ? undefined : "/" + line.slice(3).split("/").filter(Boolean).join("/");
  } catch {
    return undefined;
  }
}
const original = currentCgroup();
// A process running as root keeps its capabilities, which the admission rightly refuses.
const linux = { skip: process.platform !== "linux" || original === undefined || process.getuid?.() === 0, timeout: 90_000 };

function ownGroups(): number[] {
  const line = readFileSync("/proc/self/status", "utf8").split("\n").find((l) => l.startsWith("Groups:")) ?? "Groups:";
  return line.slice("Groups:".length).trim().split(/\s+/).filter(Boolean).map(Number);
}

const PROTOCOL_PEER = String.raw`#!/usr/bin/env python3
import ctypes, json, os, socket, struct, sys
a = sys.argv
path, token, broker_uid = a[1], a[2], int(a[3])
assert a[4] == "--"
ctypes.CDLL(None, use_errno=True).prctl(38, 1, 0, 0, 0)
try:
    os.setsid()
except OSError:
    pass
s = socket.socket(socket.AF_UNIX)
s.connect(path)
if struct.unpack("3i", s.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1] != broker_uid:
    sys.exit(75)
# Inside a container the shim's own pid is not the broker's: a hello that names one must not matter.
s.sendall(json.dumps({"token": token, "pid": 1}).encode() + b"\n")
reply = b""
while b"\n" not in reply:
    chunk = s.recv(16)
    if not chunk:
        break
    reply += chunk
if reply != b"go\n":
    sys.stderr.write("stand-in shim refused: %s\n" % reply.decode(errors="replace"))
    sys.exit(75)
%AFTER_GO%
s.close()
os.execv(a[5], a[5:])
`;

type ShimKind = "compiled" | "standin";
const compiler = ["cc", "gcc", "clang"].find((c) => spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0);
const shimKinds: ShimKind[] = compiler === undefined ? ["standin"] : ["standin", "compiled"];

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function shimFor(root: string, kind: ShimKind) {
  if (kind === "compiled") {
    const out = join(root, "admission-shim");
    let built = spawnSync(compiler!, ["-O2", "-Wall", "-static", "-o", out, shimSource], { encoding: "utf8" });
    if (built.status !== 0) built = spawnSync(compiler!, ["-O2", "-Wall", "-o", out, shimSource], { encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    return { shim: out, shimArgs: [] as string[], sha: sha256(out) };
  }
  // No compiler is needed to prove the broker: the interpreter is the stand-in's physical executable image.
  const script = join(root, "standin-shim.py");
  writeFileSync(script, PROTOCOL_PEER.replace("%AFTER_GO%", ""), { mode: 0o755 });
  const python = realpathSync(spawnSync("python3", ["-c", "import sys;print(sys.executable)"], { encoding: "utf8" }).stdout.trim());
  return { shim: python, shimArgs: [script], sha: sha256(python) };
}

const FAKE_DOCKER = String.raw`#!/usr/bin/env python3
import json, os, sys
here = os.path.dirname(os.path.abspath(__file__))
state = json.load(open(here + "/docker-state.json"))
a = sys.argv[1:]
open(here + "/docker.log", "a").write(json.dumps(a) + "\n")
if a[0] == "inspect":
    print(state["id"], "true", state["pid"])
    sys.exit(0)
if a[0] == "exec":
    i, cwd = 1, None
    while a[i].startswith("-"):
        if a[i] == "-w":
            cwd = a[i + 1]
        i += 2 if a[i] in ("-u", "-w", "-e") else 1
    cmd = a[i + 1:]
    if cwd:
        os.chdir(cwd)
    os.execv(cmd[0], cmd)
sys.exit(1)
`;

interface Ctx {
  root: string;
  mode: "host" | "docker";
  store: string;
  lock: string;
  env: NodeJS.ProcessEnv;
  mark: string;
  writerCg: string;
  writerProcs: string;
  originalProcs: string;
  dockerDir: string;
  config: (overrides?: Record<string, unknown>) => Record<string, unknown>;
  sockets: { client: string; shim: string };
  shim: ReturnType<typeof shimFor>;
}

function admissionFixture(t: TestContext, mode: "host" | "docker", kind: ShimKind = shimKinds[shimKinds.length - 1]!): Ctx {
  const fx = fixture();
  t.after(() => rmSync(fx.root, { recursive: true, force: true }));
  const privateHome = join(fx.root, "worker-home");
  mkdirSync(privateHome);
  symlinkSync(fx.home, join(privateHome, ".claude"));
  const { lock, env: probeEnv } = enrollTranscriptStore(fx, fx.home);
  const cgRoot = join(fx.root, "cgroup");
  const writerCg = (original === "/" ? "" : original!) + "/rmd-writer";
  const originalDir = join(cgRoot, original!);
  const writerDir = join(cgRoot, writerCg);
  mkdirSync(writerDir, { recursive: true });
  writeFileSync(join(originalDir, "cgroup.procs"), "");
  writeFileSync(join(writerDir, "cgroup.procs"), "");
  const sockDir = join(fx.root, "s");
  mkdirSync(sockDir);
  const dockerDir = join(fx.root, "docker-bin");
  mkdirSync(dockerDir);
  writeFileSync(join(dockerDir, "docker"), FAKE_DOCKER, { mode: 0o755 });
  writeFileSync(join(dockerDir, "docker-state.json"), JSON.stringify({ id: "c0ffee", pid: process.pid }));
  const sockets = { client: join(sockDir, "client.sock"), shim: join(sockDir, "shim.sock") };
  const shim = shimFor(fx.root, kind);
  const storeStat = statSync(fx.home);
  const mark = join(fx.root, "marker");
  const env: NodeJS.ProcessEnv = { ...process.env, ...probeEnv, HOME: privateHome, MARK: mark, RMD_CLAUDE_TRANSCRIPT_EXECUTABLE: "/bin/bash" };
  delete env.CLAUDE_CONFIG_DIR;
  const config = (overrides: Record<string, unknown> = {}) => ({
    mode, client_socket: sockets.client, shim_socket: sockets.shim, client_uid: process.getuid!(), writer_uid: process.getuid!(),
    writer_gid: process.getgid!(),
    store: fx.home, store_id: `${storeStat.dev}:${storeStat.ino}`, launcher, shim: shim.shim, shim_args: shim.shimArgs,
    shim_sha256: shim.sha, original_cgroup: original, writer_cgroup: writerCg, cgroup_root: cgRoot,
    lock_wait: 0, admit_timeout: 20, cancel_grace: 4, ...(mode === "docker" ? {
      container: "fixture-writer", container_id: "c0ffee", docker: join(dockerDir, "docker"), shim_socket_in_container: sockets.shim,
    } : {}), ...overrides,
  });
  return { root: fx.root, mode, store: fx.home, lock, env, mark, writerCg, writerProcs: join(writerDir, "cgroup.procs"),
    originalProcs: join(originalDir, "cgroup.procs"), dockerDir, config, sockets, shim };
}

function writeConfig(ctx: Ctx, overrides?: Record<string, unknown>): string {
  const path = join(ctx.root, `config-${Math.random().toString(16).slice(2)}.json`);
  writeFileSync(path, JSON.stringify(ctx.config(overrides)), { mode: 0o600 });
  return path;
}

interface Run {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  /** The process ended; its pipes may stay open while a descendant holds them. */
  exited: Promise<[number | null, NodeJS.Signals | null]>;
  waitFor: (text: string) => Promise<void>;
}

function track(t: TestContext, child: ChildProcess): Run {
  let out = "";
  let err = "";
  child.stdout?.on("data", (d) => { out += d; });
  child.stderr?.on("data", (d) => { err += d; });
  const exited = new Promise<[number | null, NodeJS.Signals | null]>((resolve) => child.once("exit", (code, signal) => resolve([code, signal])));
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  const waitFor = async (text: string) => {
    const deadline = Date.now() + 30_000;
    while (!out.includes(text)) {
      if (child.exitCode !== null || child.signalCode !== null) assert.fail(`ended before ${text}: ${out} ${err}`);
      assert.ok(Date.now() < deadline, `timed out waiting for ${text}: ${out} ${err}`);
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  return { child, out: () => out, err: () => err, exited, waitFor };
}

async function startBroker(t: TestContext, ctx: Ctx, overrides?: Record<string, unknown>): Promise<Run> {
  const running = track(t, spawn("python3", [broker, "serve", "--config", writeConfig(ctx, overrides)], { env: ctx.env }));
  await running.waitFor("ready\n");
  return running;
}

function launch(t: TestContext, ctx: Ctx, script: string, extraEnv: NodeJS.ProcessEnv = {}): Run {
  return track(t, spawn("python3", [relay, "-c", script], {
    cwd: ctx.root, env: { ...ctx.env, TRANSCRIPT_ADMISSION_SOCKET: ctx.sockets.client, ...extraEnv },
  }));
}

function procs(path: string): number[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split(/\s+/).filter(Boolean).map(Number);
}

function alive(pid: number): boolean {
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return false;
  }
}

function lockStatus(ctx: Ctx): number | null {
  return spawnSync("flock", ["-n", "-E", "73", ctx.lock, "true"], { timeout: 5_000 }).status;
}

async function eventually(check: () => boolean, what: string, ms = 20_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

for (const mode of ["host", "docker"] as const) {
  for (const kind of shimKinds) {
    test(`W1-T15457 criterion 1: the SDK route keeps stdin, stdout and exit status while the ${mode} launch (${kind} shim) enters only the writer cgroup`, linux, async (t) => {
      const ctx = admissionFixture(t, mode, kind);
      await startBroker(t, ctx);
      const run = launch(t, ctx, 'IFS= read -r line; printf "%s|%s" "$line" "$SECRET_FIXTURE"; echo diag >&2; printf %s "$PPID" > "$MARK"; exit 37', { SECRET_FIXTURE: "s3cret-value" });
      run.child.stdin!.end("hello\n");
      assert.deepEqual(await run.exited, [37, null]);
      await eventually(() => run.out().includes("|"), "the payload's output");
      assert.equal(run.out(), "hello|s3cret-value");
      assert.match(run.err(), /diag/);
      // The shim, which became the launcher's supervisor, is the payload's parent: that exact pid was moved.
      const supervisor = Number(readFileSync(ctx.mark, "utf8"));
      assert.deepEqual(procs(ctx.writerProcs), [supervisor]);
      assert.deepEqual(procs(ctx.originalProcs), []);
      if (mode === "docker") {
        const log = readFileSync(join(ctx.dockerDir, "docker.log"), "utf8");
        assert.match(log, /"inspect"/);
        assert.match(log, new RegExp(`"-u", "${process.getuid!()}:${process.getgid!()}"`));
        assert.ok(log.includes('"fixture-writer"'));
        assert.ok(!log.includes("s3cret-value"), "environment values never reach a command line");
      }
    });
  }
}

test("W1-T15457 criterion 1: a writer that dies of a signal ends the relay with the same signal", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  await startBroker(t, ctx);
  const run = launch(t, ctx, "kill -TERM $$");
  assert.deepEqual(await run.exited, [null, "SIGTERM"]);
});

const REFUSAL_PAYLOAD = ': > "$MARK"';

async function assertRefused(t: TestContext, ctx: Ctx, reason: RegExp, overrides?: Record<string, unknown>): Promise<void> {
  await startBroker(t, ctx, overrides);
  const run = launch(t, ctx, REFUSAL_PAYLOAD);
  assert.deepEqual(await run.exited, [75, null], run.err());
  assert.match(run.err(), reason);
  assert.equal(existsSync(ctx.mark), false, "the payload never opened or touched anything");
  assert.deepEqual(procs(ctx.writerProcs), [], "a refused peer is not moved");
}

test("W1-T15457 criterion 2: a missing writer cgroup keeps the payload from starting", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  rmSync(join(ctx.writerProcs, ".."), { recursive: true });
  await assertRefused(t, ctx, /missing/);
});

test("W1-T15457 criterion 2: a stale container keeps the payload from starting", linux, async (t) => {
  const ctx = admissionFixture(t, "docker");
  writeFileSync(join(ctx.dockerDir, "docker-state.json"), JSON.stringify({ id: "recreated", pid: process.pid }));
  await assertRefused(t, ctx, /not the current one/);
});

test("W1-T15457 criterion 2: an unexpected peer keeps the payload from starting", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  await assertRefused(t, ctx, /unexpected peer/, { client_uid: process.getuid!() + 1 });
});

test("W1-T15457 criterion 3: no configuration can grant the writer a group beyond its own", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  // Any non-empty value, valid group or not, listed or not, and any non-list shape is refused at load.
  for (const bad of [[4_000_000], [process.getgid!()], [0], ownGroups(), "0", { 0: 1 }, null, [1.5], [true]]) {
    if (Array.isArray(bad) && bad.length === 0) continue;
    const done = spawnSync("python3", [broker, "evidence", "--config", writeConfig(ctx, { supplementary_gids: bad })], { env: ctx.env, encoding: "utf8" });
    assert.equal(done.status, 75, JSON.stringify(bad));
    assert.match(done.stderr, /supplementary_gids must be empty/, JSON.stringify(bad));
  }
});

test("W1-T15457 criterion 3: a root launch starts the writer with an empty supplementary group list", linux, async () => {
  const probe = [
    "import importlib.machinery, importlib.util, json, os, subprocess, sys",
    "loader = importlib.machinery.SourceFileLoader('adm', sys.argv[1])",
    "mod = importlib.util.module_from_spec(importlib.util.spec_from_loader('adm', loader)); loader.exec_module(mod)",
    "seen = {}",
    "subprocess.Popen = lambda cmd, **kw: seen.update(kw)",
    "os.geteuid = lambda: 0",
    "cfg = dict(mode='host', shim='/shim', shim_args=[], shim_socket='/s', launcher='/l', writer_uid=7, writer_gid=8, broker_uid_in_container=0)",
    "mod.spawn(cfg, type('I', (), {'token': 't'})(), {'argv': [], 'env': {}, 'cwd': '/'}, [0, 1, 2])",
    "print(json.dumps([seen.get('user'), seen.get('group'), seen.get('extra_groups')]))",
  ].join("\n");
  // -B: importing the broker by path would otherwise leave deploy/__pycache__ in the tracked tree.
  const done = spawnSync("python3", ["-B", "-c", probe, broker], { encoding: "utf8" });
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual(JSON.parse(done.stdout), [7, 8, []]);
});

test("W1-T15457 criterion 2: raw access that is not the approved shim keeps the payload from starting", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  // The raw peer holds the real token and the writer's credentials but is not the shim's physical image.
  const raw = join(ctx.root, "raw-peer.py");
  writeFileSync(raw, PROTOCOL_PEER.replace("%AFTER_GO%", 'open(os.environ["MARK"], "w").close()'), { mode: 0o755 });
  await assertRefused(t, ctx, /not the admission shim/, { shim: raw, shim_args: [], shim_sha256: sha256(raw) });
});

test("W1-T15457 criterion 2: a hello with no invocation behind it is refused", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  await startBroker(t, ctx);
  const reply = await new Promise<string>((resolve, reject) => {
    const socket = connect(ctx.sockets.shim);
    let data = "";
    socket.on("connect", () => socket.write(`${JSON.stringify({ token: "00" })}\n`));
    socket.on("data", (d) => { data += d; });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
  });
  assert.match(reply, /^no .*no invocation is waiting/);
  assert.deepEqual(procs(ctx.writerProcs), []);
});

test("W1-T15457 criterion 2: a busy archive lock keeps the payload from starting until it is free", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  const holder = track(t, spawn("flock", ["-x", ctx.lock, "bash", "-c", "printf held; read -r _"], { env: ctx.env }));
  await holder.waitFor("held");
  await startBroker(t, ctx);
  const refused = launch(t, ctx, REFUSAL_PAYLOAD);
  assert.deepEqual(await refused.exited, [75, null], refused.err());
  assert.match(refused.err(), /archive holds the store's lock/);
  assert.equal(existsSync(ctx.mark), false);
  assert.deepEqual(procs(ctx.writerProcs), []);
  holder.child.stdin!.end("done\n");
  await holder.exited;
  const admitted = launch(t, ctx, REFUSAL_PAYLOAD);
  assert.deepEqual(await admitted.exited, [0, null], admitted.err());
  await eventually(() => existsSync(ctx.mark), "the payload after the archive finished");
});

test("W1-T15457 criterion 3: a writer cgroup outside the container's own is never accepted", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  const cases: Array<[string, string, string]> = [
    ["/machine/guard", "/machine/guard", "the original itself"],
    ["/machine/guard", "/machine/guard/a/b", "a grandchild"],
    ["/machine/guard", "/machine/other", "a sibling"],
    ["/machine/guard", "/machine/guard/../other", "a parent traversal"],
    ["/machine/guard", "/", "the root"],
  ];
  for (const [from, to, what] of cases) {
    const done = spawnSync("python3", [broker, "evidence", "--config", writeConfig(ctx, { original_cgroup: from, writer_cgroup: to })], { env: ctx.env, encoding: "utf8" });
    assert.equal(done.status, 75, what);
    assert.match(done.stderr, /direct child|\.\./, what);
  }
});

test("W1-T15457 criterion 3: the child receives only the writer group, no capabilities and no new privileges", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  await startBroker(t, ctx);
  const run = launch(t, ctx, "id -G; grep -E '^(NoNewPrivs|CapInh|CapPrm|CapEff|CapAmb):' /proc/self/status");
  assert.deepEqual(await run.exited, [0, null], run.err());
  await eventually(() => run.out().includes("NoNewPrivs"), "the payload's report");
  const [groups, ...facts] = run.out().trim().split("\n");
  const expected = new Set([process.getgid!(), ...ownGroups()]);
  assert.deepEqual(new Set(groups!.split(" ").map(Number)), expected);
  assert.deepEqual(facts.map((l) => l.replace(/\s+/g, " ")), [
    "CapInh: 0000000000000000", "CapPrm: 0000000000000000", "CapEff: 0000000000000000", "CapAmb: 0000000000000000", "NoNewPrivs: 1",
  ]);
});

test("W1-T15457 criterion 3: cancellation reaches only its own invocation and tracks its descendants to exit", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  await startBroker(t, ctx);
  const bystander = launch(t, ctx, "printf ready; read -r _; printf done");
  await bystander.waitFor("ready");
  const marker = join(ctx.root, "descendant");
  const cancelled = launch(t, ctx, 'sleep 300 8<&- & printf %s $! > "$MARK"; printf ready; wait', { MARK: marker });
  await cancelled.waitFor("ready");
  const descendant = Number(readFileSync(marker, "utf8"));
  assert.ok(alive(descendant));
  assert.equal(lockStatus(ctx), 73);
  cancelled.child.kill("SIGTERM");
  assert.deepEqual(await cancelled.exited, [null, "SIGTERM"]);
  // The invocation's launcher is gone, but its descendant (which closed the launcher's lock) is still tracked.
  assert.ok(alive(descendant));
  // The bystander lives in the same writer cgroup and is untouched by the cancellation.
  assert.equal(bystander.child.exitCode, null);
  await eventually(() => !alive(descendant), "the cancelled invocation's descendant ends after the grace");
  assert.equal(bystander.child.exitCode, null);
  bystander.child.stdin!.end("go\n");
  assert.deepEqual(await bystander.exited, [0, null]);
  await eventually(() => lockStatus(ctx) === 0, "the store lock is released once every writer is gone");
  assert.equal(bystander.out(), "readydone");
});

test("W1-T15457 criterion 3: a descendant that outlives its writer keeps the store lock until it exits", linux, async (t) => {
  const ctx = admissionFixture(t, "host");
  await startBroker(t, ctx);
  const marker = join(ctx.root, "descendant");
  const run = launch(t, ctx, 'sleep 2 8<&- & printf %s $! > "$MARK"', { MARK: marker });
  assert.deepEqual(await run.exited, [0, null], run.err());
  const descendant = Number(readFileSync(marker, "utf8"));
  assert.ok(alive(descendant));
  assert.equal(lockStatus(ctx), 73, "the broker still holds the shared lock for the live descendant");
  await eventually(() => !alive(descendant), "the descendant to exit on its own");
  await eventually(() => lockStatus(ctx) === 0, "the store lock is released after the descendant exits");
});
