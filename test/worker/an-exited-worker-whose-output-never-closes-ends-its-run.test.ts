/**
 * W1-T18569: a run ends once its worker has exited, also when the worker's output never closes by itself.
 *
 * THE INCIDENT (2026-12-23). A restart ended a build's round, the worker was gone within seconds, and its run waited 12 hours
 * for a `close` that could not come: the reader had stopped with bytes left unread, so the pipe's end was never seen. The
 * daemon counted the build as running all that time. The processes here are real; only the model is absent.
 */
import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import {
  EXITED_OUTPUT_WAIT, killProcessGroup, messagesUntilAbandoned, spawnDetachedGroup, watchWorkerOutput, type AbandonedOutput,
} from "#src/lib/worker-containment.js";
import { recordAbandonedOutput } from "#src/lib/abandoned-output-record.js";
import { CLAUDE_BIN_ENV_OVERRIDE, createClaudeExecutableCache, spawnWorker } from "#src/lib/worker.js";

const FAST = { tickMs: 20, quietTicks: 5, maxTicks: 30 };
const env = { PATH: process.env.PATH };
const never = new Promise<never>(() => {});
const gone = (output: Partial<AbandonedOutput>): AbandonedOutput =>
  ({ exitCode: 0, signal: null, waitedMs: 5_000, quietMs: 5_000, bytesRead: 9, ...output });

function sh(t: TestContext, script: string) {
  const spawned = spawnDetachedGroup({ command: "/bin/sh", args: ["-c", script], env });
  t.after(() => killProcessGroup(spawned.pid));
  return { ...spawned, child: spawned.process as unknown as ChildProcessWithoutNullStreams };
}

/** Read stdout as the Agent SDK does: through a pipe it takes away just after the exit, bytes left or not. (At the exit itself
 *  Node resumes a child's pipes once, so a reader that stops any earlier leaves nothing stuck.) */
function readLikeTheSdk(child: ChildProcessWithoutNullStreams): Promise<void> {
  const lines = new PassThrough();
  child.stdout.pipe(lines);
  lines.resume();
  return new Promise((resolve) => child.once("exit", () => setImmediate(() => { child.stdout.unpipe(lines); resolve(); })));
}

const WRITING_HELPER = "(while :; do echo '{}'; done) & exec sleep 60";

function workerArgs(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "rmd-exited-output-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "state"));
  const settingsFile = join(root, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  return {
    cwd: root, settingsFile, permissionMode: "bypassPermissions" as const, prompt: "fixture",
    runId: "run-output", taskId: "W1-T18569", config: { claudeBin: "/unused", root },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/fake/claude" }, home: root, exists: () => true, canExecute: () => true, locations: [] },
    },
    keychain: {
      platform: "linux" as NodeJS.Platform,
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }),
    },
  };
}

const rowsOf = (config: { claudeBin: string; root: string }) =>
  readFileSync(ledgerPathFor(config), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((row) => row.step === "worker.output_abandoned");

test("a stopped worker whose helper left unread output behind ends its run, and the ledger names that run", async (t) => {
  const args = workerArgs(t);
  const stop = new Error("the round was ended");
  const queryFn = (({ options }: { options: { spawnClaudeCodeProcess: (opts: unknown) => ChildProcessWithoutNullStreams } }) =>
    (async function* () {
      const child = options.spawnClaudeCodeProcess({ command: "/bin/sh", args: ["-c", WRITING_HELPER], env });
      const stopped = readLikeTheSdk(child);
      yield { type: "system", subtype: "init", tools: [], plugins: [], mcp_servers: [] };
      child.kill("SIGTERM");
      await stopped;
      await sleep(50); // the helper writes on, and nobody reads
      throw stop;
    })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
  await assert.rejects(spawnWorker({ ...args, queryFn }), stop);
  const [row, ...more] = rowsOf(args.config);
  assert.equal(more.length, 0);
  assert.deepEqual([row?.run_id, row?.task_id, row?.provider, row?.signal], ["run-output", "W1-T18569", "claude", "SIGTERM"]);
});

test("a worker that exits while its helper keeps the output open ends its run, although its reader never returns", async (t) => {
  const args = workerArgs(t);
  const queryFn = (({ options }: { options: { spawnClaudeCodeProcess: (opts: unknown) => ChildProcessWithoutNullStreams } }) =>
    (async function* () {
      const child = options.spawnClaudeCodeProcess({ command: "/bin/sh", args: ["-c", "sleep 60 & exit 3"], env });
      child.stdout.resume();
      yield { type: "system", subtype: "init", tools: [], plugins: [], mcp_servers: [] };
      await never;
    })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
  await assert.rejects(spawnWorker({ ...args, queryFn }), /exited with code 3/);
  assert.equal(rowsOf(args.config)[0]?.exit_code, 3);
});

test("output that still arrives after the exit is read to its last line before the pipe is closed", async (t) => {
  const { child } = sh(t, "(for n in 1 2 3 4 5 6 7 8; do echo line-$n; sleep 0.05; done; exec sleep 60) & exit 0");
  const { closed, abandoned } = watchWorkerOutput(child, { tickMs: 40, quietTicks: 5, maxTicks: 200 });
  let text = "";
  child.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  const output = await abandoned;
  await closed;
  assert.match(text, /line-1\n[^]*line-8\n$/);
  assert.equal(output.bytesRead, text.length);
  assert.ok(output.quietMs >= 200, "it was closed only after a silence");
});

test("a helper that never stops writing cannot hold an exited worker's run", async (t) => {
  const { child } = sh(t, "(while :; do echo x; sleep 0.01; done) & exit 0");
  child.stdout.resume();
  const { closed, abandoned } = watchWorkerOutput(child, FAST);
  assert.ok((await abandoned).waitedMs >= FAST.maxTicks * FAST.tickMs);
  await closed;
});

test("a silent worker that is still alive is left alone, and one whose output ends by itself is not reported", async (t) => {
  const { child } = sh(t, "sleep 0.6; echo done");
  let text = "";
  child.stdout.on("data", (chunk: Buffer) => { text += chunk.toString(); });
  const { closed, abandoned } = watchWorkerOutput(child, FAST);
  const first = await Promise.race([abandoned.then(() => "abandoned"), closed.then(() => "closed")]);
  assert.equal(first, "closed");
  assert.equal(text, "done\n", "it was silent for longer than an exited worker's output may be");
  assert.equal(EXITED_OUTPUT_WAIT.quietTicks * EXITED_OUTPUT_WAIT.tickMs, 5_000);
});

test("a stream left behind by an exited worker ends as the reader itself would have ended it", async () => {
  const read = async (output: Partial<AbandonedOutput>, aborted = false) => {
    const seen: number[] = [];
    let release!: (value: AbandonedOutput) => void;
    const abandoned = new Promise<AbandonedOutput>((resolve) => { release = resolve; });
    const messages = (async function* () { yield 1; release(gone(output)); yield 2; await never; })();
    for await (const message of messagesUntilAbandoned(messages, abandoned, () => aborted)) seen.push(message);
    return seen;
  };
  assert.deepEqual((await read({})).at(0), 1, "a clean exit is a clean end");
  await assert.rejects(read({ exitCode: 7 }), { message: /exited with code 7/, exitCode: 7 });
  await assert.rejects(read({ exitCode: null, signal: "SIGKILL" }), { message: /signal SIGKILL/, signal: "SIGKILL" });
  await assert.rejects(read({}, true), /aborted by user/);
});

test("a stream that ends, fails or is left early behaves as it did", async () => {
  let returned = 0;
  const numbers = async function* () { try { yield 1; yield 2; } finally { returned++; } };
  const all: number[] = [];
  for await (const n of messagesUntilAbandoned(numbers(), never)) all.push(n);
  assert.deepEqual(all, [1, 2]);
  for await (const n of messagesUntilAbandoned(numbers(), never)) { assert.equal(n, 1); break; }
  assert.equal(returned, 2, "leaving early still closes the reader");
  const failing = (async function* () { yield 1; throw new Error("transport"); })();
  await assert.rejects(async () => { for await (const n of messagesUntilAbandoned(failing, never)) assert.equal(n, 1); }, /transport/);
});

test("a row that cannot be written is said on stderr and never fails the run", (t) => {
  const write = t.mock.method(process.stderr, "write", () => true);
  const root = mkdtempSync(join(tmpdir(), "rmd-exited-output-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "state"), "a file where the state folder belongs");
  recordAbandonedOutput({ claudeBin: "/unused", root }, {}, "codex", gone({}));
  assert.match(String(write.mock.calls.at(-1)?.arguments[0]), /worker\.output_abandoned not recorded for unattributed/);
});
