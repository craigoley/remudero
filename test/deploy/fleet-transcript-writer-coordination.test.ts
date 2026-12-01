import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { query } from "@anthropic-ai/claude-agent-sdk";

import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { age, enrollTranscriptStore, fixture, run } from "#test/helpers/host-cleanup-fixture.js";

const writer = join(REPO_ROOT, "deploy", "rmd-claude-transcript-writer.sh");

const linux = { skip: process.platform !== "linux", timeout: 15_000 };

function startFixture(t: TestContext, command: string, args: readonly string[], env: NodeJS.ProcessEnv) {
  const child = spawn(command, args, { env, detached: true });
  const closed = once(child, "close");
  let finished = false;
  let cleaned = false;
  void closed.then(() => { finished = true; }, () => { finished = true; });
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (!finished && child.pid !== undefined) {
      try {
        // This group contains only the process this fixture started and its payload.
        process.kill(-child.pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
  };
  t.signal.addEventListener("abort", cleanup, { once: true });
  t.after(() => {
    t.signal.removeEventListener("abort", cleanup);
    cleanup();
  });
  return { child, closed };
}

async function expectOutput(t: TestContext, { child, closed }: ReturnType<typeof startFixture>, expected: string) {
  const [data] = await Promise.race([once(child.stdout, "data", { signal: t.signal }), closed]);
  assert.equal(String(data), expected);
}

function immediateStatus(command: string, args: readonly string[], env?: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { env, timeout: 5_000, killSignal: "SIGKILL" });
  assert.ifError(result.error);
  return result.status;
}

function signalFixture(signal: NodeJS.Signals, status: number) {
  return ["-e", [
    "process.once(process.argv[1], () => process.exit(Number(process.argv[2])));",
    'process.stdout.write("ready");',
    "setInterval(() => {}, 1000);",
  ].join("\n"), signal, String(status)];
}

function writerFixture() {
  const fx = fixture();
  const { root, home } = fx;
  // The shared store stands in for the bind-mounted Claude config. The writer's HOME is private and
  // reaches the store only through its .claude alias, as a worker HOME does.
  const privateHome = join(root, "worker-home");
  mkdirSync(privateHome);
  symlinkSync(home, join(privateHome, ".claude"));
  const { lock, pin, probes, env: probeEnv } = enrollTranscriptStore(fx, home);
  const useCommand = (name: string, code: string): void => {
    writeFileSync(join(probes, name), "#!/bin/bash\n" + code + "\n", { mode: 0o700 });
  };
  const env: NodeJS.ProcessEnv = { ...process.env, ...probeEnv, HOME: privateHome, TEST_LOCK: lock, TEST_PIN: pin };
  delete env.CLAUDE_CONFIG_DIR;
  return { ...fx, privateHome, lock, pin, env, useCommand };
}

test("W1-T15446 criterion 1: the shared store lock spans the writer process lifetime", linux, async (t) => {
  const { home: config, flock, lock, env } = writerFixture();
  const running = startFixture(t, writer, [config, "bash", "-c", [
    "exec 8<&-",
    "printf ready",
    "read -r _",
    'printf "%s" "${CLAUDE_CONFIG_DIR-unset}" > "$HOME/.claude/result"',
  ].join("\n")], env);
  await expectOutput(t, running, "ready");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73);
  running.child.stdin.end("continue\n");
  assert.deepEqual(await running.closed, [0, null]);
  // The writer resolves its own store; the launcher never repoints CLAUDE_CONFIG_DIR.
  assert.equal(readFileSync(join(config, "result"), "utf8"), "unset");
  assert.equal(immediateStatus(flock, ["-n", lock, "true"]), 0);
});

test("W1-T15446 criterion 1: cancellation reaches the writer before its lock is released", linux, async (t) => {
  const { home, flock, lock, env } = writerFixture();
  const running = startFixture(t, writer, [home, process.execPath, ...signalFixture("SIGTERM", 37)], env);
  await expectOutput(t, running, "ready");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73);
  running.child.kill("SIGTERM");
  assert.deepEqual(await running.closed, [37, null]);
  assert.equal(immediateStatus(flock, ["-n", lock, "true"]), 0);
});

test("W1-T15446 criterion 1: a wrapped SIGINT preserves the writer's direct exit status", linux, async (t) => {
  const { home, env } = writerFixture();
  // Readiness means the signal callback is installed and the event loop can process it.
  const args = signalFixture("SIGINT", 46);
  for (const [command, argv] of [[process.execPath, args], [writer, [home, process.execPath, ...args]]] as const) {
    const running = startFixture(t, command, argv, env);
    await expectOutput(t, running, "ready");
    running.child.kill("SIGINT");
    assert.deepEqual(await running.closed, [46, null]);
  }
});

test("W1-T15446 criterion 1: a SIGINT death and an explicit exit 130 stay distinguishable", linux, async (t) => {
  const { home, env } = writerFixture();
  const payload = ["perl", "-e", '$|=1; $SIG{INT}="DEFAULT"; print "ready"; scalar <STDIN>; exit 130;'];
  for (const [command, argv] of [[payload[0]!, payload.slice(1)], [writer, [home, ...payload]]] as const) {
    for (const signal of [true, false]) {
      const running = startFixture(t, command, argv, env);
      await expectOutput(t, running, "ready");
      if (signal) running.child.kill("SIGINT");
      else running.child.stdin.end();
      assert.deepEqual(await running.closed, signal ? [null, "SIGINT"] : [130, null]);
    }
  }
});

test("W1-T15446 criterion 2: the exclusive owner blocks a writer opened through a store alias", linux, async (t) => {
  const { root, home, flock, lock, env, useCommand } = writerFixture();
  const alias = join(root, "container-store");
  const marker = join(home, "written");
  symlinkSync(home, alias);
  const owner = startFixture(t, flock, ["-x", lock, "bash", "-c", "printf held; read -r _"], env);
  await expectOutput(t, owner, "held");
  useCommand("flock", 'printf attempting; PATH="$TEST_HOST_PATH" exec flock "$@"');
  const writerProcess = startFixture(t, writer, [alias, "bash", "-c", ': > "$HOME/.claude/written"'], env);
  await expectOutput(t, writerProcess, "attempting");
  assert.equal(existsSync(marker), false);
  owner.child.stdin.end("done\n");
  assert.deepEqual(await owner.closed, [0, null]);
  assert.deepEqual(await writerProcess.closed, [0, null]);
  assert.equal(existsSync(marker), true);
});

test("W1-T15446 criterion 2: the SDK resume reader shares the native writer's physical store lock", linux, async (t) => {
  const { root, home, flock, lock, env } = writerFixture();
  const alias = join(root, "managed-claude");
  symlinkSync(home, alias);
  mkdirSync(join(home, "projects"));
  writeFileSync(join(home, "projects", "resume.jsonl"), "fixture transcript\n");
  const managed = startFixture(t, writer, ["-c", 'cat "$CLAUDE_CONFIG_DIR/projects/resume.jsonl"; read -r _'], {
    ...env, CLAUDE_CONFIG_DIR: alias, RMD_CLAUDE_TRANSCRIPT_EXECUTABLE: "/bin/bash",
  });
  await expectOutput(t, managed, "fixture transcript\n");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73);
  assert.deepEqual(await startFixture(t, writer, [home, "true"], env).closed, [0, null]);
  managed.child.stdin.end("done\n");
  assert.deepEqual(await managed.closed, [0, null]);
  assert.equal(immediateStatus(flock, ["-n", lock, "true"]), 0);
});

test("W1-T15446 criterion 3: absent, mutable and unpinned locks are refused", linux, async (t) => {
  const { root, home, flock, lock, pin, env } = writerFixture();
  const marker = join(home, "written");
  const command = [home, "bash", "-c", ': > "$HOME/.claude/written"'];
  assert.deepEqual(await startFixture(t, writer, command, { ...env, TEST_MUTABLE_LOCK: "1" }).closed, [75, null]);
  const savedPin = readFileSync(pin, "utf8");
  unlinkSync(pin);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  writeFileSync(pin, savedPin, { mode: 0o444 });
  renameSync(lock, `${lock}.old`);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  const other = join(root, "other-lock");
  writeFileSync(other, "");
  symlinkSync(other, lock);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  assert.equal(existsSync(marker), false);
  unlinkSync(lock);
  // The new inode looks immutable and root-owned to the fixture probes, but the provisioned pin still names the old inode.
  writeFileSync(lock, "", { mode: 0o444 });
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [75, null]);
  assert.equal(existsSync(marker), false);
  assert.equal(immediateStatus(flock, ["-n", "-x", lock, "bash", "-c", ': > "$1"', "fixture", marker]), 0);
  assert.equal(existsSync(marker), true, "a raw opener is not evidence of enrollment");
});

test("W1-T15446 criterion 3: a lock replaced during acquisition cannot reach the payload", linux, async (t) => {
  const { home, env, useCommand } = writerFixture();
  useCommand("flock", 'PATH="$TEST_HOST_PATH" flock "$@" || exit\nmv "$TEST_LOCK" "$TEST_LOCK.old"\n: > "$TEST_LOCK"');
  const running = startFixture(t, writer, [home, "bash", "-c", ': > "$HOME/.claude/written"'], env);
  assert.deepEqual(await running.closed, [75, null]);
  assert.equal(existsSync(join(home, "written")), false);
});

test("W1-T15446 criterion 3: a store argument the writer would not resolve is ambiguous and refused", linux, async (t) => {
  const { root, home, privateHome, env } = writerFixture();
  const command = [home, "bash", "-c", ': > "$HOME/.claude/written"'];
  // An operator HOME with its own .claude, or a CLAUDE_CONFIG_DIR naming another store, writes elsewhere.
  const operatorHome = join(root, "operator-home");
  mkdirSync(join(operatorHome, ".claude"), { recursive: true });
  assert.deepEqual(await startFixture(t, writer, command, { ...env, HOME: operatorHome }).closed, [75, null]);
  assert.deepEqual(await startFixture(t, writer, command, { ...env, CLAUDE_CONFIG_DIR: join(operatorHome, ".claude") }).closed, [75, null]);
  assert.equal(existsSync(join(operatorHome, ".claude", "written")), false);
  assert.deepEqual(await startFixture(t, writer, command, env).closed, [0, null], "the resolved store is the positive control");
  assert.equal(existsSync(join(privateHome, ".claude", "written")), true);
});

test("W1-T15446 criterion 3: a private .claude whose projects links to the store is the store's writer", linux, async (t) => {
  const { root, home, env } = writerFixture();
  // W1-T15510's worker HOME: a real, private .claude holding only a projects link to the store.
  const workerHome = join(root, "private-claude-home");
  mkdirSync(join(workerHome, ".claude"), { recursive: true });
  mkdirSync(join(home, "projects"));
  symlinkSync(join(home, "projects"), join(workerHome, ".claude", "projects"));
  const command = [home, "bash", "-c", ': > "$HOME/.claude/projects/written"; : > "$HOME/.claude/private"'];
  assert.deepEqual(await startFixture(t, writer, command, { ...env, HOME: workerHome }).closed, [0, null]);
  assert.equal(existsSync(join(home, "projects", "written")), true, "the transcript reaches the store");
  assert.equal(existsSync(join(home, "private")), false, "everything else stays in the private .claude");
});

test("W1-T15446 criterion 3: a private projects directory outside the store is refused", linux, async (t) => {
  const { root, home, env } = writerFixture();
  const workerHome = join(root, "unlinked-claude-home");
  mkdirSync(join(workerHome, ".claude", "projects"), { recursive: true });
  mkdirSync(join(home, "projects"));
  const command = [home, "bash", "-c", ': > "$HOME/.claude/projects/written"'];
  assert.deepEqual(await startFixture(t, writer, command, { ...env, HOME: workerHome }).closed, [75, null]);
  assert.equal(existsSync(join(workerHome, ".claude", "projects", "written")), false, "the payload never ran");
});

/** The native Claude Code binary the SDK ships for this platform: the real writer, not a stand-in. */
function nativeClaude(): string {
  const require = createRequire(import.meta.url);
  return join(dirname(require.resolve(`@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`)), "claude");
}

test("W1-T15446 criterion 2: a real SDK resume through the writer finds the shared transcript and keeps .claude.json private", { ...linux, timeout: 90_000 }, async (t) => {
  const { root, home: store, privateHome, flock, lock, env } = writerFixture();
  const cwd = join(root, "work");
  mkdirSync(cwd);
  const sessionId = "15446000-0000-4000-8000-000000000001";
  const project = join(store, "projects", realpathSync(cwd).replace(/[^A-Za-z0-9]/g, "-"));
  mkdirSync(project, { recursive: true });
  const transcript = join(project, `${sessionId}.jsonl`);
  const seeded = JSON.stringify({
    type: "user", message: { role: "user", content: "seeded fixture prompt" }, uuid: "15446000-0000-4000-8000-0000000000aa",
    parentUuid: null, sessionId, timestamp: "2026-11-30T00:00:00.000Z", cwd: realpathSync(cwd), isSidechain: false, userType: "external",
  }) + "\n";
  writeFileSync(transcript, seeded);
  // The model endpoint accepts and never answers, so the resumed session stays open with no network.
  const sockets = new Set<Socket>();
  const endpoint = createServer((socket) => { sockets.add(socket); });
  endpoint.listen(0, "127.0.0.1");
  await once(endpoint, "listening");
  t.after(() => { for (const socket of sockets) socket.destroy(); endpoint.close(); });
  const abortController = new AbortController();
  t.after(() => abortController.abort());
  const messages: string[] = [];
  const session = (async () => {
    try {
      for await (const message of query({ prompt: "W1-T15446 resume marker", options: {
        pathToClaudeCodeExecutable: writer, resume: sessionId, cwd, abortController, settingSources: [],
        env: { PATH: env.PATH!, TEST_HOST_PATH: env.TEST_HOST_PATH!, HOME: privateHome, RMD_CLAUDE_TRANSCRIPT_EXECUTABLE: nativeClaude(),
          ANTHROPIC_API_KEY: "fixture", ANTHROPIC_BASE_URL: `http://127.0.0.1:${(endpoint.address() as AddressInfo).port}`,
          CLAUDE_CODE_MAX_RETRIES: "0", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
      } })) messages.push(message.type);
      return "ended";
    } catch (error) {
      return String(error);
    }
  })();
  const deadline = Date.now() + 60_000;
  while (!readFileSync(transcript, "utf8").includes("W1-T15446 resume marker")) {
    assert.ok(Date.now() < deadline, `the resumed session never appended: ${messages.join(",")}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(readFileSync(transcript, "utf8").startsWith(seeded), "the resume appended to the shared transcript it found");
  assert.equal(immediateStatus(flock, ["-n", "-E", "73", lock, "true"]), 73, "the busy SDK reader holds the shared claim");
  assert.equal(existsSync(join(privateHome, ".claude.json")), true, ".claude.json is written in the private HOME");
  assert.equal(existsSync(join(store, ".claude.json")), false, ".claude.json never reaches the shared store");
  abortController.abort();
  assert.match(await session, /aborted/);
  while (immediateStatus(flock, ["-n", "-E", "73", lock, "true"]) !== 0) {
    assert.ok(Date.now() < deadline, "the claim outlived the cancelled writer");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

function janitorStore(fx: ReturnType<typeof fixture>, agent: string) {
  const store = join(fx.home, agent, ".claude");
  const transcript = join(store, "projects", "session", "history.jsonl");
  mkdirSync(join(transcript, ".."), { recursive: true });
  writeFileSync(transcript, "{}\n");
  age(transcript);
  return { store, transcript, archived: join(fx.archive, agent, ".claude", "projects", "session", "history.jsonl") };
}

test("W1-T15446 criterion 3: the janitor archives only an enrolled store and never one without proof", linux, () => {
  const fx = fixture();
  const enrolled = janitorStore(fx, "fleet-agent");
  const operator = janitorStore(fx, "operator-agent");
  const replaced = janitorStore(fx, "replaced-agent");
  const { env } = enrollTranscriptStore(fx, enrolled.store);
  const swap = enrollTranscriptStore(fx, replaced.store);
  // Keep the provisioned inode alive so the replacement cannot reuse its number.
  renameSync(swap.lock, `${swap.lock}.old`);
  writeFileSync(swap.lock, "", { mode: 0o444 });
  const r = run(fx, { ...env, RMD_CLEANUP_PRESERVE_ROOTS: "", RMD_CLEANUP_DUMP_ROOTS: "", RMD_CLEANUP_RETAIN_ROOTS: "" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(enrolled.transcript), false, r.stdout);
  assert.equal(readFileSync(enrolled.archived, "utf8"), "{}\n", "the enrolled store is the positive control");
  for (const kept of [operator, replaced]) {
    assert.equal(readFileSync(kept.transcript, "utf8"), "{}\n");
    assert.equal(existsSync(kept.archived), false);
    assert.ok(r.stdout.includes(`KEEP ${kept.transcript}: transcript store is not enrolled for writer coordination`), r.stdout);
  }
});

test("W1-T15446 criterion 2: a coordinated writer holding the shared claim keeps its store from the janitor", linux, async (t) => {
  const fx = fixture();
  const busy = janitorStore(fx, "fleet-agent");
  const { env } = enrollTranscriptStore(fx, busy.store);
  const holder = startFixture(t, writer, [busy.store, "bash", "-c", "printf ready; read -r _"],
    { ...process.env, ...env, CLAUDE_CONFIG_DIR: busy.store });
  await expectOutput(t, holder, "ready");
  const r = run(fx, { ...env, RMD_CLEANUP_PRESERVE_ROOTS: "", RMD_CLEANUP_DUMP_ROOTS: "", RMD_CLEANUP_RETAIN_ROOTS: "" });
  holder.child.stdin.end("done\n");
  assert.deepEqual(await holder.closed, [0, null]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readFileSync(busy.transcript, "utf8"), "{}\n");
  assert.equal(existsSync(busy.archived), false);
  assert.ok(r.stdout.includes(`KEEP ${busy.transcript}: a coordinated writer holds the transcript store`), r.stdout);
});
