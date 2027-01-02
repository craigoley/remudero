import assert from "node:assert/strict";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { execFileSync, spawnSync } from "node:child_process";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { WorkerSettingsError } from "#src/lib/settings.js";
import { WorkerKeychainError } from "#src/lib/worker-home.js";
import { isPidAlive, killProcessGroup, RUN_ID_ENV, spawnDetachedGroup, TASK_ID_ENV } from "#src/lib/worker-containment.js";
import {
  BILLING_MODE,
  CLAUDE_BIN_ENV_OVERRIDE,
  CLAUDE_EXECUTABLE_LOCATIONS,
  ClaudeToolchainBlockedError,
  DEFAULT_EFFORT_LABEL,
  DEFAULT_MODEL_LABEL,
  DENY_FLOOR_FALLBACK_MODE,
  appendQuestion,
  appendQuestionAnswer,
  cacheTokenLedgerFields,
  capacityReadingMaxAge,
  collectWorkerResult,
  clearClaudeCapacityCache,
  readClaudeProviderCapacity,
  createClaudeExecutableCache,
  evaluateDenyFloor,
  parseDecisionRequest,
  parseFollowups,
  parseQuestion,
  parseReport,
  renderWorkerSettings,
  resolveClaudeExecutable,
  spawnWorker,
  workerKeychainGrantApps,
  workerEvidenceFields,
  workerLedgerFields,
  workerTranscript,
  type CapacityReading,
} from "#src/lib/worker.js";
import { ledgeredNonDispatchSpawn, runReview } from "#src/run-task.js";
import { BoundedOutput } from "#src/lib/bounded-file-tail.js";
import { WORKER_OUTPUT_BYTES } from "#src/lib/worker.js";
import fs from "node:fs";
import { childGardenPassSpawn, GARDEN_OUTPUT_BYTES, GARDEN_PASS_STEP, startGardenOffLoop } from "#src/lib/garden-registry.js";
import type { GardenerRuntimeEvent } from "#src/lib/gardener-runtime.js";
import type { Config } from "#src/lib/config.js";
import type { Task } from "#src/lib/plan.js";
import { sealedPairedAttemptDispatcher } from "#src/lib/paired-trial.js";
import { CODEX_WORKER_STDERR_MAX_BYTES, spawnCodexWorker } from "#src/lib/worker-provider.js";
import { repoRoot } from "#test/helpers/repo-root.js";
import { gitRepo } from "#test/helpers/git-repo.js";

test("W1-T10962: truncated or unreadable worker and gardener output stays explicit and cannot become a complete success", async (t) => {
  {
    const stream = (async function* () {
      yield { type: "assistant", message: { content: [{ type: "text", text: "🙂".repeat(WORKER_OUTPUT_BYTES) }] } };
      yield { type: "result", subtype: "success", is_error: false, result: "done", session_id: "worker-attempt",
        total_cost_usd: 1.25, num_turns: 9 };
      throw Object.assign(new Error("child failed"), { exitCode: 23 });
    })();
    const result = await collectWorkerResult(stream, { childEnvKeys: [] });
    assert.equal(result.outputRetention?.blocks.state, "truncated");
    assert.equal(result.outputRetention?.originalSubtype, "success");
    assert.equal(result.isError, true);
    assert.equal(result.subtype, "error_incomplete_output");
    assert.equal(result.sessionId, "worker-attempt");
    assert.equal(result.numTurns, 9);
    assert.equal(result.costUsd, 1.25);
    assert.deepEqual(result.exit, { kind: "exit", code: 23 });
    assert.ok(Buffer.byteLength(result.blocks.join("")) <= WORKER_OUTPUT_BYTES);
    assert.equal(workerLedgerFields(result).output_retention?.blocks.state, "truncated");
  }
  const failed = t.mock.method(fs, "readSync", () => { throw new Error("report read refused"); });
  const stderrOutput = new BoundedOutput(4);
  stderrOutput.push("large stderr");
  const unreadable = await collectWorkerResult(successStream(), { childEnvKeys: [], stderrOutput });
  assert.equal(unreadable.outputRetention?.stderr.state, "unreadable");
  assert.match(unreadable.outputRetention!.stderr.reason!, /report read refused/);
  assert.equal(unreadable.isError, true);
  assert.equal(unreadable.subtype, "error_incomplete_output");
  assert.deepEqual(unreadable.exit, { kind: "unobserved" });
  failed.mock.restore();
  const clean = await collectWorkerResult(successStream(), { childEnvKeys: [] });
  assert.equal(clean.outputRetention?.text.state, "complete");
  assert.equal(clean.isError, false);
  assert.equal(clean.subtype, "success");
  const dir = mkdtempSync(join(tmpdir(), "rmd-garden-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const entry = join(dir, "garden-report.mjs");
  const runGarden = async (body: string) => {
    writeFileSync(entry, body);
    const events: GardenerRuntimeEvent[] = [];
    let finish!: (row: Record<string, unknown>) => void;
    const finished = new Promise<Record<string, unknown>>((resolve) => { finish = resolve; });
    const log = (step: string, row: Record<string, unknown> = {}) => {
      if (step === GARDEN_PASS_STEP) finish(row);
    };
    const spawnPass = childGardenPassSpawn({ entry, execArgv: [], root: dir, cwd: dir,
      env: { ...process.env, NODE_V8_COVERAGE: "" }, reserve: () => undefined, log });
    const garden = startGardenOffLoop("config", 3600_000, { spawnPass, log,
      observe: (event) => { events.push(event); } });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const row = await Promise.race([finished, new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("garden child did not settle")), 10_000);
      })]);
      assert.equal(typeof row.passId, "string", "the actual attempt remains identifiable");
      assert.equal(events.at(-1)?.passId, row.passId);
      return { row, event: events.at(-1)! };
    } finally {
      clearTimeout(timer);
      garden.stop();
    }
  };
  const runWorker = async (body: string, pipeError = false, expectedExit = 0) => {
    const workerDir = join(dir, "worker");
    mkdirSync(workerDir, { recursive: true });
    let observedExit: number | null | undefined;
    const queryFn = (({ options }: { options: {
      env: Record<string, string>;
      spawnClaudeCodeProcess: (opts: unknown) => ChildProcessWithoutNullStreams;
    } }) => (async function* () {
      const child = options.spawnClaudeCodeProcess({ command: process.execPath,
        args: ["--input-type=module", "-e", body], cwd: workerDir,
        env: { ...options.env, NODE_V8_COVERAGE: "" } });
      if (pipeError) child.stderr.once("data", () => child.stderr.emit("error", new Error("worker pipe refused")));
      // A handshake makes split UTF-8 arrive in separate parent reads.
      child.stdout.on("data", () => child.stdin.write("continue\n"));
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
      observedExit = code;
      yield { type: "result", subtype: "success", is_error: false, result: "done",
        session_id: "real-worker-attempt", total_cost_usd: 0.5, num_turns: 3 };
      if (code !== 0) throw Object.assign(new Error("fixture worker failed"), { exitCode: code });
    })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
    const result = await spawnWorker({ ...e2eSpawnWorkerArgs(workerDir), queryFn });
    assert.equal(observedExit, expectedExit, "the fixture must finish writing before its intended exit");
    assert.equal(result.sessionId, "real-worker-attempt");
    assert.equal(result.costUsd, 0.5);
    assert.equal(result.numTurns, 3);
    return result;
  };
  const write = `async function writeStderr(value) {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      await new Promise((resolve, reject) => {
        process.stderr.write(bytes, error => error ? reject(error) : resolve());
      });
    } `;
  // The SDK result is yielded at the CLI's exit, while a detached writer still owns its
  // stderr pipe. Teardown releases that writer. The old finalization order returned success
  // before the late oversized bytes arrived, even though the pipe had not closed.
  const lateAck = join(dir, "claude-late-stderr-ack");
  const lateClaudeWriter = `const fs = require("node:fs");
    const ack = ${JSON.stringify(lateAck)};
    const deadline = Date.now() + 5000;
    const timer = setInterval(() => {
      if (fs.existsSync(ack)) {
        clearInterval(timer);
        process.stderr.write(Buffer.alloc(${WORKER_OUTPUT_BYTES + 4}, 0x78));
      } else if (Date.now() > deadline) {
        clearInterval(timer);
        process.exitCode = 2;
      }
    }, 5);`;
  const lateCli = `const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", ${JSON.stringify(lateClaudeWriter)}],
      { detached: true, stdio: ["ignore", "ignore", "inherit"] }).unref();`;
  let cliExited = false;
  let pipeClosed = false;
  const lateQuery = (({ options }: { options: {
    env: Record<string, string>;
    spawnClaudeCodeProcess: (opts: unknown) => ChildProcessWithoutNullStreams;
  } }) => (async function* () {
    const child = options.spawnClaudeCodeProcess({ command: process.execPath,
      args: ["-e", lateCli], cwd: dir, env: { ...options.env, NODE_V8_COVERAGE: "" } });
    child.once("close", () => { pipeClosed = true; });
    child.stdout.resume();
    child.stdin.end();
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => { cliExited = true; resolve(); });
    });
    assert.equal(pipeClosed, false, "the SDK result must precede final stderr pipe closure");
    yield { type: "result", subtype: "success", is_error: false, result: "done",
      session_id: "late-claude-attempt", total_cost_usd: 0.5, num_turns: 3 };
  })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
  const lateResult = await spawnWorker({ ...e2eSpawnWorkerArgs(dir), queryFn: lateQuery,
    containment: { teardown: (pid) => {
      killProcessGroup(pid);
      writeFileSync(lateAck, "release");
    } } });
  assert.equal(cliExited, true);
  assert.equal(pipeClosed, true, "the result must wait for the actual pipe close");
  assert.equal(lateResult.sessionId, "late-claude-attempt");
  assert.equal(lateResult.outputRetention?.stderr.state, "truncated");
  assert.equal(lateResult.outputRetention?.stderr.fileBytes, WORKER_OUTPUT_BYTES + 4);
  assert.equal(lateResult.outputRetention?.originalSubtype, "success");
  assert.equal(lateResult.isError, true);
  assert.equal(lateResult.subtype, "error_incomplete_output");
  assert.equal(workerLedgerFields(lateResult).verdict, "error_incomplete_output");
  const stderrEvents: Array<{ text: string; state?: string }> = [];
  const eofChild = spawnDetachedGroup({ command: process.execPath,
    args: ["-e", "process.stderr.write(Buffer.from([0xf0, 0x9f]))"],
    env: { ...process.env, NODE_V8_COVERAGE: "" } },
  (text, failure) => stderrEvents.push({ text, state: failure?.state }));
  eofChild.process.stdout.resume();
  eofChild.process.stdin.end();
  let eofExit: number | null | undefined;
  eofChild.process.once("exit", (code) => { eofExit = code; });
  assert.ok(eofChild.outputClosed, "the real spawn must expose pipe closure to its result consumer");
  await eofChild.outputClosed;
  assert.equal(eofExit, 0);
  assert.equal(stderrEvents.at(-1)?.state, "malformed", "pipe closure must include EOF decoding failures");
  const runCodex = async (body: string, mode?: "pipe-error" | "split" | "late-stderr" | "bad-stdout" | "eof-stdout") => {
    const script = join(dir, "codex-report.mjs");
    const bin = join(dir, "codex-fixture");
    const ack = join(dir, "stderr-read");
    rmSync(ack, { force: true });
    const events = [{ type: "thread.started", thread_id: "real-codex-attempt" },
      { type: "turn.started" },
      { type: "item.completed", item: { type: "agent_message", text: "done" } },
      { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 25, output_tokens: 10 } }];
    const report = events.map(event => JSON.stringify(event)).join("\n") + "\n";
    const stdoutWrite = mode === "bad-stdout"
      ? `const report = Buffer.from(${JSON.stringify(report)});
        const at = report.indexOf(Buffer.from("done")) + 4;
        process.stdout.write(Buffer.concat([report.subarray(0, at), Buffer.from([0xc3, 0x28]), report.subarray(at)]));`
      : mode === "eof-stdout"
        ? `process.stdout.write(${JSON.stringify(report)}); process.stdout.write(Buffer.from([0xf0, 0x9f]));`
        : `process.stdout.write(${JSON.stringify(report)});`;
    writeFileSync(script, `import { existsSync } from "node:fs";
      process.stdin.resume(); await new Promise(r => process.stdin.once("end", r));
      ${write}${body}
      ${stdoutWrite}`);
    writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`);
    chmodSync(bin, 0o700);
    const realSpawn = childProcess.spawn;
    let outputClosed: Promise<void> | undefined;
    const observe = mode && t.mock.method(childProcess, "spawn", (...args: Parameters<typeof realSpawn>) => {
      const child = realSpawn(...args);
      if (mode === "pipe-error") child.stderr!.once("data", () => child.stderr!.emit("error", new Error("codex pipe refused")));
      if (mode === "split") child.stderr!.once("data", () => writeFileSync(ack, "read"));
      if (mode === "late-stderr") {
        child.once("exit", () => writeFileSync(ack, "exited"));
        outputClosed = new Promise(resolve => child.once("close", () => resolve()));
      }
      return child;
    });
    syncBuiltinESMExports();
    try {
      const result = await spawnCodexWorker({ workerHome: join(dir, "codex-home"), cwd: dir,
        prompt: "synthetic report", tools: ["Read"], settingsFile: join(repoRoot(), "settings/worker.json") },
      { claudeBin: "/unused", root: dir, workerProviders: { codexBin: bin, codexModel: "gpt-6.1-sol", codexHome: join(dir, "codex-auth") } });
      assert.equal(result.sessionId, "real-codex-attempt");
      assert.equal(result.text, mode === "bad-stdout" ? "done�(" : "done");
      assert.equal(result.numTurns, 1);
      assert.deepEqual(result.tokens, { input: 100, cacheRead: 25, cacheCreation: 0, output: 10 });
      assert.equal(result.outputRetention?.originalSubtype, mode === "eof-stdout" ? "error_codex" : "success");
      return result;
    } finally {
      await outputClosed;
      if (observe) observe.mock.restore();
      syncBuiltinESMExports();
    }
  };
  for (const [body, mode, state, reason, bytes] of [
    ['await writeStderr(Buffer.from([0xc3, 0x28])); await writeStderr("later");', undefined, "malformed", /encoded data.*valid/i, 7],
    ['await writeStderr(Buffer.from([0xf0, 0x9f]));', undefined, "malformed", /encoded data.*valid/i, 2],
    ['await writeStderr("pipe fixture");', "pipe-error", "unreadable", /codex pipe refused/, 12],
    [`await writeStderr("x".repeat(${CODEX_WORKER_STDERR_MAX_BYTES + 4}));`, undefined, "truncated", undefined, CODEX_WORKER_STDERR_MAX_BYTES + 4],
  ] as const) {
    const result = await runCodex(body, mode);
    assert.equal(result.outputRetention?.stderr.state, state, "Codex must preserve real stderr failures");
    assert.equal(result.outputRetention?.stderr.fileBytes, bytes);
    if (reason) assert.match(result.outputRetention!.stderr.reason!, reason);
    assert.equal(result.isError, true, "Codex cannot grant complete success to incomplete output");
    assert.equal(result.subtype, "error_incomplete_output");
    assert.equal(workerLedgerFields(result).verdict, "error_incomplete_output");
    assert.equal(workerLedgerFields(result).output_retention?.stderr.state, state);
    assert.deepEqual(result.exit, { kind: "exit", code: 0 });
  }
  // The descendant owns a separate group so normal worker teardown cannot erase its final pipe bytes.
  const lateWriter = `const fs = require("node:fs");
    const timer = setInterval(() => {
      if (fs.existsSync(${JSON.stringify(join(dir, "stderr-read"))})) {
        clearInterval(timer); process.stderr.write(Buffer.from([0xf0, 0x9f]));
      }
    }, 5);`;
  const lateCodex = await runCodex(`const { spawn } = await import("node:child_process");
    spawn(process.execPath, ["-e", ${JSON.stringify(lateWriter)}],
      { detached: true, stdio: ["ignore", "ignore", "inherit"] }).unref();`, "late-stderr");
  assert.equal(lateCodex.outputRetention?.stderr.state, "malformed", "Codex must drain stderr after its actual exit");
  assert.equal(lateCodex.outputRetention?.stderr.fileBytes, 2);
  assert.equal(lateCodex.isError, true);
  assert.equal(lateCodex.subtype, "error_incomplete_output");
  assert.deepEqual(lateCodex.exit, { kind: "exit", code: 0 });
  const codexNonzero = await runCodex('await writeStderr(Buffer.from([0xf0, 0x9f])); process.exitCode = 23;');
  assert.equal(codexNonzero.outputRetention?.stderr.state, "malformed");
  assert.equal(codexNonzero.isError, true);
  assert.equal(codexNonzero.subtype, "error_exit_23");
  assert.deepEqual(codexNonzero.exit, { kind: "exit", code: 23 });
  const codexSplit = await runCodex(`await writeStderr(Buffer.from([0xf0, 0x9f]));
    while (!existsSync(${JSON.stringify(join(dir, "stderr-read"))})) await new Promise(r => setTimeout(r, 5));
    await writeStderr(Buffer.from([0x99, 0x82]));`, "split");
  assert.equal(codexSplit.stderr, "🙂");
  assert.equal(codexSplit.outputRetention?.stderr.state, "complete");
  assert.equal(codexSplit.isError, false);
  assert.equal(codexSplit.subtype, "success");
  const codexEmpty = await runCodex("");
  assert.equal(codexEmpty.stderr, "");
  assert.equal(codexEmpty.outputRetention?.stderr.state, "complete");
  assert.equal(codexEmpty.isError, false);
  assert.equal(codexEmpty.subtype, "success");
  for (const mode of ["bad-stdout", "eof-stdout"] as const) {
    const result = await runCodex("", mode);
    assert.equal(result.outputRetention?.stdout?.state, "malformed", "raw stdout must be validated through EOF");
    assert.match(result.outputRetention!.stdout!.reason!, /not valid UTF-8/);
    assert.equal(result.outputRetention?.originalSubtype, mode === "bad-stdout" ? "success" : "error_codex");
    assert.equal(result.isError, true);
    assert.equal(result.subtype, mode === "bad-stdout" ? "error_incomplete_output" : "error_codex");
    assert.deepEqual(result.exit, { kind: "exit", code: 0 });
    assert.equal(workerLedgerFields(result).output_retention?.stdout?.state, "malformed");
    assert.equal(workerLedgerFields(result).verdict, result.subtype);
  }
  const thread = { type: "thread.started", thread_id: "completion-attempt" };
  const started = { type: "turn.started" };
  const message = { type: "item.completed", item: { type: "agent_message", text: "unfinished report" } };
  const completed = { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 25, output_tokens: 10 } };
  for (const fixture of [
    { name: "empty stdout", events: [], state: "absent", turns: 0 },
    { name: "whitespace stdout", events: [], report: " \n\t ", state: "absent", turns: 0 },
    { name: "thread without a turn", events: [thread], state: "incomplete", turns: 0 },
    { name: "unfinished turn without a message", events: [thread, started], state: "incomplete", turns: 1 },
    { name: "message without terminal completion", events: [thread, started, message], state: "incomplete", turns: 1 },
    { name: "message without turn events", events: [thread, message], state: "incomplete", turns: 0 },
    { name: "unfinished second turn", events: [thread, started, message, completed, started, message],
      state: "incomplete", turns: 2 },
    { name: "unmatched earlier turn", events: [thread, started, started, message, completed],
      state: "incomplete", turns: 2 },
    { name: "unfinished nonzero exit", events: [thread, started, message], state: "incomplete", turns: 1, exit: 23 },
    { name: "terminal provider failure", events: [thread, started, { type: "turn.failed", error: { message: "network failed" } }],
      state: "incomplete", turns: 1, subtype: "error_codex" },
    { name: "completed turn without usage", events: [thread, started, message, { type: "turn.completed" }],
      state: "complete", turns: 1 },
    { name: "completed second turn", events: [thread, started, message, completed, started, message, completed],
      state: "complete", turns: 2 },
  ] as const) {
    await t.test(`real Codex child: ${fixture.name}`, async () => {
      const script = join(dir, "codex-completion.mjs");
      const bin = join(dir, "codex-completion");
      const report = "report" in fixture ? fixture.report : fixture.events.map(event => JSON.stringify(event)).join("\n");
      const exitCode = "exit" in fixture ? fixture.exit : 0;
      writeFileSync(script, `process.stdin.resume(); await new Promise(r => process.stdin.once("end", r));
        process.stdout.write(${JSON.stringify(report)}); process.exitCode = ${exitCode};`);
      writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`);
      chmodSync(bin, 0o700);
      const result = await spawnCodexWorker({ workerHome: join(dir, "completion-home"), cwd: dir,
        prompt: "completion evidence", tools: ["Read"], settingsFile: join(repoRoot(), "settings/worker.json"),
        resumeSessionId: "resumed-attempt" },
      { claudeBin: "/unused", root: dir, workerProviders: { codexBin: bin, codexModel: "gpt-6.1-sol",
        codexHome: join(dir, "completion-auth") } });
      const success = fixture.state === "complete";
      assert.equal(result.isError, !success, "exit 0 and retained prose cannot substitute for turn.completed");
      assert.equal(result.subtype, "subtype" in fixture ? fixture.subtype : exitCode !== 0 ? `error_exit_${exitCode}`
        : success ? "success" : "error_incomplete_output");
      assert.deepEqual(result.exit, { kind: "exit", code: exitCode });
      assert.equal(result.sessionId, fixture.events.length ? "completion-attempt" : "resumed-attempt");
      assert.equal(result.numTurns, fixture.turns);
      assert.equal(result.text, fixture.events.some(event => event === message) ? message.item.text : "");
      assert.equal(result.outputRetention?.completion?.state, fixture.state);
      if (!success) {
        assert.match(result.outputRetention!.completion!.reason!, fixture.state === "absent" ? /absent/ : /turn.completed/);
        assert.deepEqual(workerLedgerFields(result).output_retention?.completion, result.outputRetention?.completion);
      } else {
        assert.equal(workerLedgerFields(result).output_retention, undefined);
      }
      assert.equal(workerLedgerFields(result).verdict, result.subtype);
      assert.equal(workerLedgerFields(result).worker_exit_code, exitCode);
      const completedCount = fixture.events.filter(event => event === completed).length;
      assert.deepEqual(result.tokens, { input: completedCount * 100, output: completedCount * 10,
        cacheRead: completedCount * 25, cacheCreation: 0 });
      assert.equal(result.tokenUsageState, completedCount ? success ? "observed" : "partial" : "unavailable");
    });
  }
  for (const bytes of [8193, GARDEN_OUTPUT_BYTES]) {
    const { row, event } = await runGarden(`${write}await writeStderr("x".repeat(${bytes}));`);
    assert.equal(row.exit, 0);
    assert.equal(row.error, undefined, "complete output above the former excerpt limit is retained");
    assert.equal(row.output_retention, undefined, "no retention failure occurred");
    assert.equal(event.phase, "completed");
  }
  const oversizedBytes = GARDEN_OUTPUT_BYTES + 4;
  for (const [output, exit] of [["x".repeat(oversizedBytes), 0], ["🙂".repeat(oversizedBytes / 4), 23]] as const) {
    const { row, event } = await runGarden(`${write}await writeStderr(${JSON.stringify(output)}); process.exit(${exit});`);
    const retention = row.output_retention as { state: string; bytesRead: number; fileBytes: number };
    assert.equal(row.exit, exit, "the fixture must finish writing before its intended exit");
    assert.equal(retention?.fileBytes, oversizedBytes, "the entire fixture reached the parent");
    assert.equal(retention.state, "truncated", "real gardener output must carry retention evidence");
    assert.equal(retention.bytesRead, GARDEN_OUTPUT_BYTES);
    assert.ok(Buffer.byteLength(String(row.stderr)) <= GARDEN_OUTPUT_BYTES);
    assert.doesNotMatch(String(row.stderr), /\uFFFD/);
    assert.equal(row.signal, null);
    assert.equal(event.exit, exit);
    assert.equal(event.phase, "failed", "an incomplete report cannot record a completed pass");
    assert.equal(event.reason, "process-failed");
    assert.match(String(row.error), /incomplete.*truncated/);
  }
  const readFailure = t.mock.method(fs, "readSync", () => { throw new Error("garden report read refused"); });
  try {
    const { row, event } = await runGarden(`${write}await writeStderr("x".repeat(${oversizedBytes}));`);
    const retention = row.output_retention as { state: string; reason: string; fileBytes: number };
    assert.equal(row.exit, 0, "the fixture must finish writing before its intended exit");
    assert.equal(retention?.fileBytes, oversizedBytes, "all fixture bytes were written before the read failed");
    assert.equal(retention?.state, "unreadable");
    assert.match(retention.reason, /garden report read refused/);
    assert.equal(event.phase, "failed");
  } finally { readFailure.mock.restore(); }
  const spawn = childProcess.spawn;
  const pipeFailure = t.mock.method(childProcess, "spawn", (...args: Parameters<typeof spawn>) => {
    const child = spawn(...args);
    child.stderr?.once("data", () => child.stderr?.emit("error", new Error("garden pipe refused")));
    return child;
  });
  syncBuiltinESMExports();
  try {
    const { row, event } = await runGarden(`${write}await writeStderr("pipe error fixture");`);
    const retention = row.output_retention as { state: string; reason: string };
    assert.equal(retention?.state, "unreadable");
    assert.match(retention.reason, /garden pipe refused/);
    assert.equal(row.exit, 0);
    assert.equal(event.phase, "failed");
  } finally { pipeFailure.mock.restore(); syncBuiltinESMExports(); }
  for (const bytes of [[0xc3, 0x28], [0xf0, 0x9f]]) {
    const continuation = bytes[0] === 0xc3 ? 'await new Promise(r => setTimeout(r, 25)); await writeStderr("end");' : "";
    const malformed = await runGarden(`${write}await writeStderr(Buffer.from(${JSON.stringify(bytes)}));
      ${continuation}`);
    const retention = malformed.row.output_retention as { state: string; reason: string };
    assert.equal(retention?.state, "malformed");
    assert.match(retention.reason, /encoded data.*valid/i);
    assert.equal(malformed.row.exit, 0);
    assert.equal(malformed.event.phase, "failed");
  }
  const signalled = await runGarden(`${write}await writeStderr("x".repeat(${oversizedBytes})); process.kill(process.pid, "SIGTERM");`);
  assert.equal(signalled.row.exit, null);
  assert.equal(signalled.row.signal, "SIGTERM");
  assert.equal(signalled.event.phase, "failed");
  const heap = await runGarden(`${write}await writeStderr(Buffer.from([0xc3, 0x28]));
    await new Promise(r => setTimeout(r, 25)); await writeStderr("heap out of memory");
    process.kill(process.pid, "SIGTERM");`);
  assert.match(String(heap.row.error), /^heap_exhausted:/);
  assert.equal((heap.row.output_retention as { state: string })?.state, "malformed");
  assert.equal(heap.row.exit, null);
  assert.equal(heap.row.signal, "SIGTERM");
  assert.equal(heap.event.phase, "failed");
  for (const [bytes, exit] of [[[0xc3, 0x28], 0], [[0xf0, 0x9f], 23]] as const) {
    const following = exit === 0 ? `process.stdout.write("ready");
      await new Promise(r => process.stdin.once("data", r)); await writeStderr("later");` : "";
    const result = await runWorker(`${write}await writeStderr(Buffer.from(${JSON.stringify(bytes)}));
      ${following} process.exit(${exit});`, false, exit);
    assert.equal(result.outputRetention?.stderr.state, "malformed", "raw child bytes must be validated");
    assert.match(result.outputRetention!.stderr.reason!, /encoded data.*valid/i);
    assert.equal(result.outputRetention?.stderr.fileBytes, bytes.length + (exit === 0 ? 5 : 0));
    assert.equal(result.outputRetention?.originalSubtype, "success");
    assert.equal(result.subtype, "error_incomplete_output");
    assert.equal(result.isError, true);
    assert.equal(workerLedgerFields(result).verdict, "error_incomplete_output");
    assert.equal(workerLedgerFields(result).output_retention?.stderr.state, "malformed");
    assert.deepEqual(result.exit, exit === 0 ? { kind: "unobserved" } : { kind: "exit", code: exit });
  }
  const brokenPipe = await runWorker(`${write}await writeStderr("pipe fixture");`, true);
  assert.equal(brokenPipe.outputRetention?.stderr.state, "unreadable");
  assert.match(brokenPipe.outputRetention!.stderr.reason!, /worker pipe refused/);
  assert.equal(brokenPipe.isError, true);
  assert.equal(brokenPipe.subtype, "error_incomplete_output");
  const largeWorker = await runWorker(`${write}await writeStderr("x".repeat(${WORKER_OUTPUT_BYTES + 4}));`);
  assert.deepEqual(largeWorker.exit, { kind: "unobserved" }, "the fixture must not throw a pipe write error");
  assert.equal(largeWorker.outputRetention?.stderr.fileBytes, WORKER_OUTPUT_BYTES + 4,
    "the entire worker fixture reached the parent");
  assert.equal(largeWorker.outputRetention?.stderr.state, "truncated");
  assert.equal(largeWorker.outputRetention?.stderr.bytesRead, WORKER_OUTPUT_BYTES);
  assert.equal(largeWorker.subtype, "error_incomplete_output");
  assert.equal(largeWorker.isError, true);
  const splitWorker = await runWorker(`${write}await writeStderr(Buffer.from([0xf0, 0x9f]));
    process.stdout.write("ready");
    await new Promise(r => process.stdin.once("data", r));
    await writeStderr(Buffer.from([0x99, 0x82])); process.stdin.destroy();`);
  assert.equal(splitWorker.stderr, "🙂");
  assert.equal(splitWorker.outputRetention?.stderr.state, "complete");
  assert.equal(splitWorker.isError, false);
  assert.equal(splitWorker.subtype, "success");
  const emptyWorker = await runWorker("");
  assert.equal(emptyWorker.outputRetention?.stderr.state, "complete");
  assert.equal(emptyWorker.stderr, "");
  assert.equal(emptyWorker.isError, false);
  const complete = await runGarden(`${write}await writeStderr(Buffer.from([0xf0, 0x9f]));
    await new Promise(r => setTimeout(r, 25)); await writeStderr(Buffer.from([0x99, 0x82]));`);
  assert.equal(complete.row.exit, 0);
  assert.equal(complete.row.error, undefined, "split UTF-8 must remain complete");
  assert.equal(complete.event.phase, "completed");
  const empty = await runGarden("");
  assert.equal(empty.row.exit, 0);
  assert.equal(empty.row.error, undefined, "empty stderr is a complete stream");
  assert.equal(empty.event.phase, "completed");
});

test("W1-T10962: retention preserves error envelopes and refuses an absent result", async () => {
  const result = await collectWorkerResult((async function* () {
    yield { type: "result", subtype: "error_max_budget_usd", is_error: true,
      result: "x".repeat(WORKER_OUTPUT_BYTES + 1), session_id: "budget-attempt", total_cost_usd: 2, num_turns: 7 };
  })(), { childEnvKeys: [] });
  assert.equal(result.outputRetention?.text.state, "truncated");
  assert.equal(result.subtype, "error_max_budget_usd");
  assert.equal(result.isError, true);
  assert.equal(result.sessionId, "budget-attempt");
  assert.equal(result.costUsd, 2);
  const absent = await collectWorkerResult((async function* () {})(), { childEnvKeys: [] });
  assert.equal(absent.outputRetention?.text.state, "absent");
  assert.equal(absent.isError, true);
  assert.equal(absent.subtype, "error_incomplete_output");
});

test("W1-T10962: complete reports keep the last result envelope", async () => {
  const result = await collectWorkerResult((async function* () {
    yield* successStream();
    yield { type: "result", subtype: "success", is_error: false, result: "last report",
      session_id: "last-session", total_cost_usd: 3, num_turns: 10 };
  })(), { childEnvKeys: [] });
  assert.equal(result.text, "last report");
  assert.equal(result.sessionId, "last-session");
  assert.equal(result.costUsd, 3);
});

const REPO_ROOT = process.cwd();
const HEAD = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();

// ── Synthetic SDK message streams ──────────────────────────────────────────
// The real SDK yields a `type:"result"` envelope (even for an error subtype)
// and, on an error, THEN throws from the iterator. These generators reproduce
// exactly that shape so the ledger-on-error guarantee is tested without a spawn.

/** A clean success stream: an assistant text block, then a success result. */
async function* successStream(): AsyncGenerator<unknown> {
  yield { type: "assistant", message: { content: [{ type: "text", text: "hello" }] } };
  yield {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "PR_URL: https://github.com/x/y/pull/1",
    session_id: "sess-ok",
    total_cost_usd: 0.42,
    num_turns: 12,
    permission_denials: [],
  };
}

/**
 * The WS-1 failure shape: the SDK yields the error result envelope (WITH
 * num_turns + total_cost_usd) and THEN throws from the iterator.
 */
function errorResultStream(subtype: string, costUsd: number, numTurns: number) {
  return (async function* (): AsyncGenerator<unknown> {
    yield { type: "assistant", message: { content: [{ type: "text", text: "working…" }] } };
    yield {
      type: "result",
      subtype,
      is_error: true,
      session_id: "sess-err",
      total_cost_usd: costUsd,
      num_turns: numTurns,
      permission_denials: [],
    };
    throw new Error(`Claude Code returned an error result: ${subtype}`);
  })();
}

/** A genuine transport failure: the iterator throws with NO result envelope. */
async function* transportFailureStream(): AsyncGenerator<unknown> {
  yield { type: "assistant", message: { content: [{ type: "text", text: "spawning…" }] } };
  throw new Error("spawn ENOENT: bad claude binary");
}

/**
 * A success stream carrying the REAL envelope's `usage` (NonNullableUsage,
 * snake_case) and `modelUsage` (camelCase per-model map) — SDK 0.3.209 ground
 * truth (sdk.d.ts SDKResultSuccess/SDKResultError both carry these).
 */
async function* usageStream(): AsyncGenerator<unknown> {
  yield { type: "assistant", message: { content: [{ type: "text", text: "hi" }] } };
  yield {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "PR_URL: https://github.com/x/y/pull/2",
    session_id: "sess-usage",
    total_cost_usd: 1.23,
    num_turns: 7,
    permission_denials: [],
    usage: {
      input_tokens: 1000,
      output_tokens: 200,
      cache_read_input_tokens: 500,
      cache_creation_input_tokens: 50,
    },
    modelUsage: {
      "claude-opus-4": {
        inputTokens: 1000,
        outputTokens: 200,
        cacheReadInputTokens: 500,
        cacheCreationInputTokens: 50,
        costUSD: 1.23,
        contextWindow: 200000,
      },
    },
  };
}

/**
 * The Anthropic-side TRANSIENT (run W1-T12a-1784117152056): a synthetic api-error
 * message (isApiErrorMessage + model "<synthetic>" + "API Error: Server error
 * mid-response") arrives mid-stream, yet the result envelope still reports SUCCESS
 * (the WS-0 envelope shape). collectWorkerResult must flag this as apiError.
 */
async function* apiErrorMidResponseStream(): AsyncGenerator<unknown> {
  yield { type: "assistant", message: { content: [{ type: "text", text: "reading git remote…" }] } };
  yield {
    type: "assistant",
    isApiErrorMessage: true,
    error: "server_error",
    message: {
      model: "<synthetic>",
      content: [{ type: "text", text: "API Error: Server error mid-response. The response above may be incomplete." }],
    },
  };
  yield {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "",
    session_id: "sess-api",
    total_cost_usd: 0.5,
    num_turns: 10,
    permission_denials: [],
  };
}

/**
 * A RECORDED stream fixture carrying a `compact_boundary` system message
 * (MASTER-PLAN §8B / W1-T36 acceptance — sdk.d.ts 0.3.210 ground truth:
 * `SDKCompactBoundaryMessage`, `{type:"system", subtype:"compact_boundary"}`).
 */
async function* compactionStream(): AsyncGenerator<unknown> {
  yield { type: "assistant", message: { content: [{ type: "text", text: "working…" }] } };
  yield {
    type: "system",
    subtype: "compact_boundary",
    compact_metadata: { trigger: "auto", pre_tokens: 190000, post_tokens: 18000, duration_ms: 3900 },
    uuid: "boundary-1",
    session_id: "sess-compact",
  };
  yield { type: "assistant", message: { content: [{ type: "text", text: "continuing…" }] } };
  yield {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "PR_URL: https://github.com/x/y/pull/3",
    session_id: "sess-compact",
    total_cost_usd: 2.71,
    num_turns: 38,
    permission_denials: [],
  };
}

// ── MASTER-PLAN §8B / W1-T36: detect + ledger a compaction event, flag the
// call quality-suspect. Proof: a unit test over a RECORDED stream fixture
// containing a compact_boundary message — the detector emits the compaction
// event on the ledger-line-shaped `workerLedgerFields` object, alongside
// `quality_suspect=true` on that same object as `verdict`.

test("collectWorkerResult: a compact_boundary message in the stream is DETECTED and recorded on the result", async () => {
  const r = await collectWorkerResult(compactionStream(), { childEnvKeys: [] });
  assert.deepEqual(r.compactionEvents, [{ trigger: "auto", preTokens: 190000, postTokens: 18000, durationMs: 3900 }]);
  assert.equal(r.qualitySuspect, true);
});

test("collectWorkerResult: a clean stream with NO compact_boundary message is never flagged quality-suspect", async () => {
  const r = await collectWorkerResult(successStream(), { childEnvKeys: [] });
  assert.deepEqual(r.compactionEvents, []);
  assert.equal(r.qualitySuspect, false);
});

test("workerLedgerFields: a compacted call's ledger line carries the compaction event AND quality_suspect=true alongside its verdict", async () => {
  const r = await collectWorkerResult(compactionStream(), { childEnvKeys: [] });
  const fields = workerLedgerFields(r);
  assert.equal(fields.verdict, "success");
  assert.equal(fields.quality_suspect, true, "quality_suspect rides the SAME ledger line as verdict");
  assert.deepEqual(fields.compaction_events, [
    { trigger: "auto", preTokens: 190000, postTokens: 18000, durationMs: 3900 },
  ]);
});

test("collectWorkerResult: an ERROR call (error_max_turns) that ALSO compacted is still flagged quality-suspect on the swallowed-throw path", async () => {
  const stream = (async function* (): AsyncGenerator<unknown> {
    yield { type: "assistant", message: { content: [{ type: "text", text: "working…" }] } };
    yield {
      type: "system",
      subtype: "compact_boundary",
      compact_metadata: { trigger: "auto", pre_tokens: 200000 },
    };
    yield {
      type: "result",
      subtype: "error_max_turns",
      is_error: true,
      session_id: "sess-err-compact",
      total_cost_usd: 4.2,
      num_turns: 60,
      permission_denials: [],
    };
    throw new Error("Claude Code returned an error result: error_max_turns");
  })();
  const r = await collectWorkerResult(stream, { childEnvKeys: [] });
  assert.equal(r.isError, true);
  assert.equal(r.qualitySuspect, true);
  assert.deepEqual(r.compactionEvents, [{ trigger: "auto", preTokens: 200000 }]);
});

test("collectWorkerResult: an Anthropic-side server_error mid-response is flagged apiError, even though the envelope reports success", async () => {
  const r = await collectWorkerResult(apiErrorMidResponseStream(), { childEnvKeys: ["PATH"] });
  assert.equal(r.apiError, true, "the <synthetic>/isApiErrorMessage message must set apiError");
  assert.equal(r.subtype, "success", "the result envelope still reports success (WS-0 shape) — that's why classification, not subtype, decides");
});

test("collectWorkerResult: a clean success is NOT flagged apiError", async () => {
  const r = await collectWorkerResult(successStream(), { childEnvKeys: ["PATH"] });
  assert.equal(r.apiError, false);
});

test("collectWorkerResult: success stream captures cost, turns, and text", async () => {
  const r = await collectWorkerResult(successStream(), { childEnvKeys: ["PATH"] });
  assert.equal(r.isError, false);
  assert.equal(r.subtype, "success");
  assert.equal(r.costUsd, 0.42);
  assert.equal(r.numTurns, 12);
  assert.match(r.text, /pull\/1/);
  assert.deepEqual(r.blocks, ["hello"]);
});

test("collectWorkerResult marks a result envelope with no num_turns as absent rather than zero", async () => {
  for (const turns of [{}, { num_turns: undefined }, { num_turns: null }, { num_turns: "3" },
    { num_turns: NaN }, { num_turns: Infinity }, { num_turns: -Infinity }]) {
    const r = await collectWorkerResult((async function* () {
      yield { type: "result", subtype: "success", is_error: false, session_id: "no-turns",
        result: "done", total_cost_usd: 0.42, ...turns };
    })(), { childEnvKeys: [] });
    assert.equal(r.numTurns, 0);
    assert.equal(r.numTurnsAbsent, true);
  }
});

test("collectWorkerResult keeps a present num_turns as the count and unmarked", async () => {
  for (const count of [0, 12]) {
    const r = await collectWorkerResult((async function* () {
      for await (const message of successStream()) {
        const msg = message as Record<string, unknown>;
        yield msg.type === "result" ? { ...msg, num_turns: count } : msg;
      }
    })(), { childEnvKeys: [] });
    assert.equal(r.numTurns, count);
    assert.equal(r.numTurnsAbsent, false);
  }
  const failed = await collectWorkerResult(errorResultStream("error_max_turns", 1.73, 60), { childEnvKeys: [] });
  assert.equal(failed.numTurns, 60);
  assert.equal(failed.numTurnsAbsent, false);
});

test("workerLedgerFields emits num_turns_absent only for a result whose envelope lacked num_turns", async () => {
  for (const isError of [false, true]) {
    for (const turns of [{}, { num_turns: 0 }, { num_turns: 12 }]) {
      const r = await collectWorkerResult((async function* () {
        yield { type: "result", subtype: isError ? "error_max_turns" : "success", is_error: isError,
          session_id: "ledger-turns", result: "done", total_cost_usd: 0.42, ...turns };
        if (isError) throw new Error("Claude Code returned an error result: error_max_turns");
      })(), { childEnvKeys: [] });
      const fields = workerLedgerFields(r);
      if ("num_turns" in turns) {
        assert.equal(r.numTurns, turns.num_turns);
        assert.equal(Object.hasOwn(fields, "num_turns_absent"), false);
      } else {
        assert.equal(r.numTurns, 0);
        assert.equal(fields.num_turns_absent, true);
        assert.equal(Object.hasOwn(fields, "num_turns_absent"), true);
      }
    }
  }
});

test("collectWorkerResult: a max-turns error does NOT throw — it returns the envelope with cost + turns", async () => {
  // This is the honest-ledger guarantee: a failed run must never be free.
  const r = await collectWorkerResult(errorResultStream("error_max_turns", 1.73, 60), {
    childEnvKeys: [],
  });
  assert.equal(r.isError, true);
  assert.equal(r.subtype, "error_max_turns");
  assert.equal(r.costUsd, 1.73, "cost_usd must survive the error-result throw");
  assert.equal(r.numTurns, 60, "num_turns must survive the error-result throw");
});

test("collectWorkerResult: a budget breach returns subtype error_max_budget_usd with its cost", async () => {
  const r = await collectWorkerResult(errorResultStream("error_max_budget_usd", 0.011, 3), {
    childEnvKeys: [],
  });
  assert.equal(r.isError, true);
  assert.equal(r.subtype, "error_max_budget_usd");
  assert.equal(r.costUsd, 0.011);
  assert.equal(r.numTurns, 3);
});

test("collectWorkerResult: a throw with NO result envelope is RE-RAISED (real transport failure)", async () => {
  await assert.rejects(
    () => collectWorkerResult(transportFailureStream(), { childEnvKeys: [] }),
    /spawn ENOENT/,
    "a genuine spawn failure must not be silently swallowed",
  );
});

// ── W1-T2205: workerTranscript joins ONCE — the final message never counts twice ───────────
//
// MEASURED (this task's design note i, two real captured envelopes — a one-turn and a
// two-turn live `query()` spawn against the actual SDK, not a guess off documentation): the
// terminal `SDKResultMessage.result` string is byte-identical to the LAST assistant text block
// `collectWorkerResult` already pushed onto `blocks` before it ever reads `result`. So a real
// worker result carries its own final message twice in `blocks`/`text` — exactly what
// `t348FakeWorker` (test/triage.test.ts) reproduces on purpose, and exactly what a hand-rolled
// `[r.text, r.blocks.join("\n")].join("\n")` then counts twice.

test("workerTranscript: a worker result whose final message also appears as its last assistant text block yields that message exactly once", () => {
  const r = { text: "PROPOSED: file W1-T9999", blocks: ["GROUND: checked the plan first.", "PROPOSED: file W1-T9999"] };
  const transcript = workerTranscript(r);
  assert.equal(transcript.match(/PROPOSED: file W1-T9999/g)?.length, 1, "the overlapping final message must not double-count");
  assert.match(transcript, /GROUND: checked the plan first\./, "the earlier, non-duplicated block still survives the join");
});

test("workerTranscript: the single-block overlap `t348FakeWorker` shape (blocks: [text]) collapses to ONE copy of the message", () => {
  const text = "AMBIGUOUS: a or b?\nOPTION: a|pick a\nOPTION: b|pick b\nRECOMMENDATION: a";
  const transcript = workerTranscript({ text, blocks: [text] });
  assert.equal(transcript, text, "blocks' sole entry IS text — the join must not repeat it");
  assert.equal(transcript.match(/^OPTION:/gm)?.length, 2, "each OPTION line appears once, not twice");
});

test("workerTranscript: text with NO overlap in blocks (the SDK fact does not hold, or blocks is empty) is still folded in — nothing is silently dropped", () => {
  assert.equal(workerTranscript({ text: "final", blocks: ["a", "b"] }), "final\na\nb");
  assert.equal(workerTranscript({ text: "final", blocks: [] }), "final");
});

// `runReview`'s advisory-reviewer semantic parse (run-task.ts) is the ONE `workerTranscript`
// call site this task's fix touches that no OTHER test anywhere in the repo reaches: every
// `runReview` test in test/review.test.ts disables the advisory-reviewer spawn via
// `spawnReviewer: false`, because reaching it otherwise means a live SDK spawn that costs real
// money. `reviewerQueryFn` (the injectable `queryFn` seam below, mirroring `fakeQueryFn`/
// `capturingQueryFn` above) drives it end-to-end without spending anything.
test("runReview (W1-T2205, end-to-end): the advisory reviewer's overlapping text/blocks reach the joined-transcript parse through a REAL spawnWorker call, exactly once", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-runreview-e2e-"));
  const binDir = mkdtempSync(join(tmpdir(), "rmd-runreview-e2e-gh-"));
  const oldPath = process.env.PATH;
  const oldClaudeBinOverride = process.env[CLAUDE_BIN_ENV_OVERRIDE];
  const oldOauthToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  try {
    writeFileSync(join(root, "settings.json"), JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }), "utf8");
    const ledgerPath = join(root, "ledger.ndjson");

    // The existing spawn seam keeps the real worker and ledger wrapper, but gives this
    // synthetic provider an explicitly synthetic credential-file preflight on every host.
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "test-token-never-sent-reviewerQueryFn-intercepts-the-spawn";

    // `runReview`'s own `spawnWorker` call takes no `claudeExecutable` override (unlike
    // `e2eSpawnWorkerArgs` above), so `resolveClaudeExecutable` runs its REAL preflight —
    // deterministic here via the env-override candidate (checked FIRST, before any live PATH
    // lookup) rather than depending on whatever `claude` binary the host running this suite
    // happens to have. `--version` must exit 0 for `defaultCanExecute` to accept it; the fake
    // `queryFn` above means this binary is never actually EXECUTED as a worker, only preflighted.
    const fakeClaude = join(binDir, "claude");
    writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n");
    chmodSync(fakeClaude, 0o755);
    process.env[CLAUDE_BIN_ENV_OVERRIDE] = fakeClaude;

    // Only what runReview's own plumbing (readHeadShaRest, postReviewPending, `gh pr diff`,
    // the terminal status post) needs before it ever reaches the reviewer spawn — same shape
    // as test/review.test.ts's own `runReview` fixtures, trimmed to what this test touches.
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "api "*)
    case "$*" in
      *"/statuses?"*) echo '[[]]' ;;
      *pulls/*) echo '{"number":1,"html_url":"https://github.com/o/r/pull/1","updated_at":"t","body":"","head":{"ref":"b","sha":"${HEAD}"}}' ;;
      *) echo '{}' ;;
    esac ;;
  "pr view")
    case "$*" in
      *headRefOid*) echo '{"headRefOid":"${HEAD}"}' ;;
      *state*) echo '{"state":"OPEN"}' ;;
      *) echo '{}' ;;
    esac ;;
  "pr diff") echo "" ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}:${oldPath}`;

    // The overlapping shape MEASURED for a real envelope (worker.test.ts above, this task's
    // design note): the terminal `result` string is byte-identical to the last assistant text
    // block `collectWorkerResult` already pushed onto `blocks`. This queryFn reproduces that
    // shape on purpose — a hand-rolled double join would parse this REVIEW_VERDICT line off a
    // string carrying it twice; `workerTranscript` must not let that change the outcome.
    const verdictText = "REVIEW_VERDICT 1: FAIL";
    const reviewerQueryFn = (() => {
      return (async function* () {
        yield { type: "assistant", message: { content: [{ type: "text", text: verdictText }] } };
        yield {
          type: "result",
          subtype: "success",
          is_error: false,
          result: verdictText,
          session_id: "s-reviewer-e2e",
          total_cost_usd: 0.01,
          num_turns: 1,
        };
      })();
    }) as unknown as Parameters<typeof runReview>[0]["reviewerQueryFn"];

    let reviewerLedgered: Record<string, unknown> | undefined;
    const verdict = await runReview({
      owner: "acme",
      repo: "remudero",
      prUrl: "https://github.com/acme/remudero/pull/1",
      task: { id: "W1-T2205", acceptance: [{ claim: "a claim the report never substantiates", proof: "unit test: no-such-test-title-xyzzy" }] },
      report: "This report deliberately substantiates nothing.",
      settingsFile: join(root, "settings.json"),
      config: { claudeBin: "/bin/true", root } as never,
      log: (step: string, extra?: Record<string, unknown>) => {
        if (step === "review.reviewer") reviewerLedgered = extra;
      },
      say: () => {},
      account: (r: never) => r,
      spawnReviewer: true,
      // Synthetic provider, synthetic file preflight: never enter the host's Mac keychain.
      reviewerSpawnWorker: ledgeredNonDispatchSpawn("review", (args) => spawnWorker({
        ...args, keychain: { platform: "linux", readCredentialFile: () => "{}" },
      })),
      reviewerQueryFn,
      reviewerMount: { model: "sonnet", effort: "medium", maxTurns: 10, contextBudget: 120000 },
      headCheckoutDir: REPO_ROOT,
      ledgerPath,
      runId: "RUNREVIEW-E2E-1",
      // W1-T2347: the unsubstantiated report fails the review, so withdrawArmIfVerdictRefuses
      // reaches its `disarm` fallback — supplied so it never falls through to the real
      // disarmAutoMerge default; this test is about the reviewer spawn, not arming.
      disarm: () => "not-armed" as const,
    } as never);

    assert.ok(reviewerLedgered, "the advisory reviewer actually spawned and ledgered — the injected queryFn was really reached");
    assert.equal(reviewerLedgered!.downgrades, 1, "exactly ONE downgrade — the overlapping text/blocks must not double-count the REVIEW_VERDICT line");
    assert.equal(verdict.reviewerOutcome, "success", "the injected reviewer completed, not just attempted");
  } finally {
    process.env.PATH = oldPath;
    if (oldClaudeBinOverride === undefined) delete process.env[CLAUDE_BIN_ENV_OVERRIDE];
    else process.env[CLAUDE_BIN_ENV_OVERRIDE] = oldClaudeBinOverride;
    if (oldOauthToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    else process.env.CLAUDE_CODE_OAUTH_TOKEN = oldOauthToken;
  }
});

// ── W1-T6: NDJSON ledger + context telemetry + brain-plane calls ───────────
// Every worker + brain call must ledger {model, effort, tokens, total_cost_usd,
// billing_mode, verdict}. `model`/`effort` are CONFIGURED INPUTS (never a
// read-back — effort is not even in the SDK envelope); `tokens` is read off
// the envelope's `usage` (snake_case NonNullableUsage); `total_cost_usd`/
// `billing_mode`/`verdict` are derived per workerLedgerFields.

test("collectWorkerResult: captures aggregate tokens off `usage` and the per-model breakdown off `modelUsage`", async () => {
  const r = await collectWorkerResult(usageStream(), { childEnvKeys: [] });
  assert.deepEqual(r.tokens, { input: 1000, output: 200, cacheRead: 500, cacheCreation: 50 });
  assert.deepEqual(r.modelUsage, {
    "claude-opus-4": {
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadInputTokens: 500,
      cacheCreationInputTokens: 50,
      costUSD: 1.23,
      contextWindow: 200000,
    },
  });
});

test("collectWorkerResult: model/effort are the CONFIGURED inputs passed in opts, not read off the envelope", async () => {
  const r = await collectWorkerResult(usageStream(), {
    childEnvKeys: [],
    model: "claude-opus-4",
    effort: "high",
  });
  assert.equal(r.model, "claude-opus-4");
  assert.equal(r.effort, "high");
});

test("collectWorkerResult: model/effort default to the honest 'default' label when the caller configured no override", async () => {
  const r = await collectWorkerResult(successStream(), { childEnvKeys: [] });
  assert.equal(r.model, DEFAULT_MODEL_LABEL);
  assert.equal(r.effort, DEFAULT_EFFORT_LABEL);
});

test("collectWorkerResult: tokens zero out (never crash) when a synthetic/older stream omits `usage`/`modelUsage`", async () => {
  const r = await collectWorkerResult(successStream(), { childEnvKeys: [] });
  assert.deepEqual(r.tokens, { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 });
  assert.deepEqual(r.modelUsage, {});
});

test("workerLedgerFields: success call ⇒ {model, effort, tokens, cache_read_input_tokens, cache_creation_input_tokens, total_cost_usd, billing_mode, account_label, verdict, quality_suspect, compaction_events, max_turns} with billing_mode='subscription', verdict='success', quality_suspect=false", async () => {
  const r = await collectWorkerResult(usageStream(), {
    childEnvKeys: [],
    model: "claude-opus-4",
    effort: "high",
    // W1-T268: the account this call's spend is attributed to — a NAME, carried
    // verbatim onto the ledger fields below, never a secret.
    accountLabel: "acct-uuid-123",
    // W1-T303: the configured cap this call ran under — see max_turns below.
    maxTurns: 20,
  });
  const fields = workerLedgerFields(r);
  // W1-T477: `worker_duration_ms` is now ALWAYS present off a real `collectWorkerResult` call
  // (measured start-to-return around the message loop, see that function's own doc) — a real
  // elapsed-ms figure, never a fixed constant this exact-shape assertion could hardcode. Checked
  // for shape here, then excluded from the `deepEqual` below so the rest of the row's shape stays
  // pinned exactly as it was.
  assert.equal(typeof fields.worker_duration_ms, "number");
  assert.ok(fields.worker_duration_ms! >= 0, "a real spawn's duration is never negative");
  const { worker_duration_ms: _workerDurationMs, ...fieldsWithoutDuration } = fields;
  assert.deepEqual(fieldsWithoutDuration, {
    model: "claude-opus-4",
    // W1-T2572: `usageStream()`'s assistant message carries no `model` field, so the
    // provider reported nothing this call could attribute a served model to — an
    // ALWAYS-present explicit `null` (never an omitted key) plus the reason naming why.
    // See WorkerResult.servedModel/workerLedgerFields' own docs for the full contract.
    served_model: null,
    served_model_reason: "no assistant message in the stream reported a real model before the call ended",
    effort: "high",
    tokens: { input: 1000, output: 200, cacheRead: 500, cacheCreation: 50 },
    // All four usage counters came off the result envelope, so the state is named "observed".
    token_usage_state: "observed",
    cache_read_input_tokens: 500,
    cache_creation_input_tokens: 50,
    total_cost_usd: 1.23,
    billing_mode: "subscription",
    account_label: "acct-uuid-123",
    verdict: "success",
    quality_suspect: false,
    compaction_events: [],
    // W1-T2245: now ALWAYS present off a real `collectWorkerResult` call (default false/[] when
    // the caller passed no `compactionConfigured` and the stream carried no failed-status
    // message) — see WorkerResult.compactionConfigured/compactionFailures' own docs.
    compaction_configured: false,
    compaction_failures: [],
    max_turns: 20,
    worker_exit: "unobserved",
  });
  assert.equal(BILLING_MODE, "subscription");
});

test("workerLedgerFields: account_label is undefined (never guessed) when spawnWorker could not resolve one", async () => {
  const r = await collectWorkerResult(usageStream(), { childEnvKeys: [], model: "claude-opus-4", effort: "high" });
  const fields = workerLedgerFields(r);
  assert.equal(fields.account_label, undefined);
});

test("workerLedgerFields: billing_mode is DERIVED 'api' when the child spawned WITH the ANTHROPIC_API_KEY valve (childEnvKeys carries the NAME, never the value)", async () => {
  // The proof surface is the key NAME in childEnvKeys — the secret VALUE is never
  // recorded, so a ledger line proves api-billing without leaking the key.
  const r = await collectWorkerResult(usageStream(), {
    childEnvKeys: ["ANTHROPIC_API_KEY", "HOME", "PATH"],
    model: "claude-opus-4",
  });
  const fields = workerLedgerFields(r);
  assert.equal(fields.billing_mode, "api");
  assert.equal(
    JSON.stringify(fields).includes("sk-ant"),
    false,
    "no secret value may appear anywhere in the ledger fields",
  );
});

test("workerLedgerFields: a cash result is api-billed even though the Foundry key stays out of its worker environment", async () => {
  const r = await collectWorkerResult(usageStream(), {
    childEnvKeys: [],
    model: "gpt-5-nano",
  });
  const fields = workerLedgerFields({ ...r, provider: "cash" });
  assert.equal(fields.billing_mode, "api", "cash spend is real API spend, not a subscription run");
  assert.equal(fields.provider, "cash");
  assert.equal(JSON.stringify(fields).includes("RMD_OPENWEIGHT_API_KEY"), false, "the daemon-only key name never enters a ledger row");
});

// ── W1-T35: cache tokens ledgered as NAMED COLUMNS (flat, snake_case — matching
// the SDK envelope's own field names) so the cache-reuse signal (MASTER-PLAN
// §8A: "near-zero cache reads on the second worker of a run means the ordering
// is wrong") is directly grep/jq-able on a ledger line, not buried in `tokens`.

test("cacheTokenLedgerFields: mirrors tokens.cacheRead/cacheCreation as flat cache_read_input_tokens/cache_creation_input_tokens", () => {
  assert.deepEqual(
    cacheTokenLedgerFields({ input: 1000, output: 200, cacheRead: 500, cacheCreation: 50 }),
    { cache_read_input_tokens: 500, cache_creation_input_tokens: 50 },
  );
});

test("cacheTokenLedgerFields: zero cache tokens ledger as zero columns, not omitted", () => {
  assert.deepEqual(
    cacheTokenLedgerFields({ input: 10, output: 5, cacheRead: 0, cacheCreation: 0 }),
    { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  );
});

test("workerLedgerFields: a result envelope carrying cache_read_input_tokens + cache_creation_input_tokens is ledgered into named columns on the worker line", async () => {
  const r = await collectWorkerResult(usageStream(), { childEnvKeys: [] });
  const fields = workerLedgerFields(r);
  assert.equal(fields.cache_read_input_tokens, 500);
  assert.equal(fields.cache_creation_input_tokens, 50);
});

test("workerLedgerFields: an ERROR call's verdict is the SDK's error subtype, not the string 'success'", async () => {
  const r = await collectWorkerResult(errorResultStream("error_max_turns", 1.73, 60), {
    childEnvKeys: [],
    model: "claude-sonnet-4",
    effort: "medium",
  });
  const fields = workerLedgerFields(r);
  assert.equal(fields.verdict, "error_max_turns");
  assert.equal(fields.billing_mode, "subscription");
  assert.equal(fields.total_cost_usd, 1.73);
  assert.equal(fields.model, "claude-sonnet-4");
  assert.equal(fields.effort, "medium");
});

// ── resolveClaudeExecutable (W1-T113: the vanished-binary incident) ────────
// Over injected fs/exec — no real binary, no real `which`, no real subprocess.

/** A minimal, fully-controllable set of resolveClaudeExecutable's injectable seams. */
function fakeToolchain(opts: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  existing?: Set<string>;
  runnable?: Set<string>;
  which?: () => string | undefined;
  locations?: typeof CLAUDE_EXECUTABLE_LOCATIONS;
}) {
  const existsCalls: string[] = [];
  const canExecuteCalls: string[] = [];
  const whichCalls: number[] = [];
  const deps = {
    env: opts.env ?? {},
    home: opts.home ?? "/home/op",
    exists: (p: string) => {
      existsCalls.push(p);
      return opts.existing?.has(p) ?? false;
    },
    which: () => {
      whichCalls.push(1);
      return opts.which ? opts.which() : undefined;
    },
    canExecute: (p: string) => {
      canExecuteCalls.push(p);
      return opts.runnable?.has(p) ?? false;
    },
    locations: opts.locations,
  };
  return { deps, existsCalls, canExecuteCalls, whichCalls };
}

test("resolveClaudeExecutable: pinned path absent, table hit — resolves via the location table with the resolved path", () => {
  const npmGlobal = "/home/op/.npm-global/bin/claude";
  const native = "/home/op/.local/bin/claude";
  const { deps } = fakeToolchain({
    home: "/home/op",
    existing: new Set([native]), // npm-global is ABSENT (the vanished-binary shape); native-installer IS present
    runnable: new Set([native]),
  });
  const path = resolveClaudeExecutable(createClaudeExecutableCache(), deps);
  assert.equal(path, native, "falls through the absent npm-global row to the native-installer row");
  assert.notEqual(npmGlobal, native);
});

test("resolveClaudeExecutable: everything absent — throws ClaudeToolchainBlockedError naming every searched path", () => {
  // `which` still resolves to A path (the shell-function/stale-symlink shape MASTER-PLAN
  // Field Finding 3 documents) — but nothing on disk backs it, same as every table row.
  const { deps } = fakeToolchain({ home: "/home/op", existing: new Set(), runnable: new Set(), which: () => "/usr/local/bin/claude" });
  assert.throws(
    () => resolveClaudeExecutable(createClaudeExecutableCache(), deps),
    (err: unknown) => {
      assert.ok(err instanceof ClaudeToolchainBlockedError);
      assert.equal(err.reasonClass, "blocked_toolchain");
      const labels = err.searched.map((s) => s.label);
      assert.ok(labels.includes("PATH"), "PATH is named among the searched candidates");
      for (const loc of CLAUDE_EXECUTABLE_LOCATIONS) {
        assert.ok(labels.includes(loc.label), `${loc.label} is named among the searched candidates`);
      }
      assert.ok(err.searched.every((s) => s.existed === false), "every candidate is recorded as missing");
      assert.match(err.message, /searched:/);
      return true;
    },
    "the run is refused cleanly with a structured, named-paths error — never a raw ENOENT",
  );
});

test("resolveClaudeExecutable: a candidate that EXISTS but fails --version is distinguished from one that's simply missing", () => {
  const native = "/home/op/.local/bin/claude";
  const { deps } = fakeToolchain({ home: "/home/op", existing: new Set([native]), runnable: new Set() });
  assert.throws(
    () => resolveClaudeExecutable(createClaudeExecutableCache(), deps),
    (err: unknown) => {
      assert.ok(err instanceof ClaudeToolchainBlockedError);
      const nativeEntry = err.searched.find((s) => s.path === native)!;
      assert.equal(nativeEntry.existed, true);
      assert.equal(nativeEntry.ran, false);
      assert.match(err.message, /exists, --version failed/);
      return true;
    },
  );
});

test("resolveClaudeExecutable: the location table is DATA — a seeded new row resolves with zero resolution-code changes", () => {
  const seededPath = "/opt/homebrew/bin/claude";
  // Override the table wholesale via the SAME `locations` seam every other test above
  // leaves at its default — the resolution CODE (resolveClaudeExecutable itself) is
  // byte-identical between this test and the others; only the DATA (the table) differs.
  const { deps } = fakeToolchain({
    home: "/home/op",
    existing: new Set([seededPath]),
    runnable: new Set([seededPath]),
    locations: [{ label: "homebrew", resolve: () => seededPath }],
  });
  const path = resolveClaudeExecutable(createClaudeExecutableCache(), deps);
  assert.equal(path, seededPath);
});

test("resolveClaudeExecutable: env override wins over PATH and the table", () => {
  const overridePath = "/custom/claude";
  const { deps } = fakeToolchain({
    env: { [CLAUDE_BIN_ENV_OVERRIDE]: overridePath },
    home: "/home/op",
    existing: new Set([overridePath, "/home/op/.npm-global/bin/claude"]),
    runnable: new Set([overridePath, "/home/op/.npm-global/bin/claude"]),
    which: () => "/home/op/.npm-global/bin/claude",
  });
  const path = resolveClaudeExecutable(createClaudeExecutableCache(), deps);
  assert.equal(path, overridePath);
});

test("resolveClaudeExecutable: live PATH wins over the table when no override is set", () => {
  const pathBin = "/usr/local/bin/claude";
  const { deps } = fakeToolchain({
    home: "/home/op",
    existing: new Set([pathBin, "/home/op/.npm-global/bin/claude"]),
    runnable: new Set([pathBin, "/home/op/.npm-global/bin/claude"]),
    which: () => pathBin,
  });
  const path = resolveClaudeExecutable(createClaudeExecutableCache(), deps);
  assert.equal(path, pathBin);
});

test("resolveClaudeExecutable: memoized per cache — a second call never re-touches fs/PATH", () => {
  const native = "/home/op/.local/bin/claude";
  const { deps, existsCalls, whichCalls } = fakeToolchain({ home: "/home/op", existing: new Set([native]), runnable: new Set([native]) });
  const cache = createClaudeExecutableCache();
  const first = resolveClaudeExecutable(cache, deps);
  const existsCallsAfterFirst = existsCalls.length;
  const whichCallsAfterFirst = whichCalls.length;
  const second = resolveClaudeExecutable(cache, deps);
  assert.equal(second, first);
  assert.equal(existsCalls.length, existsCallsAfterFirst, "no new exists() calls on the memoized second resolution");
  assert.equal(whichCalls.length, whichCallsAfterFirst, "no new which() calls on the memoized second resolution");
});

// ── resolveClaudeExecutable's REAL (uninjected) defaults ───────────────────
// Every test above injects `which`/`canExecute` — proving the resolution LOGIC
// over fakes, never the two live seams themselves (`defaultWhich`'s real
// `which claude` subprocess, `defaultCanExecute`'s real `--version` subprocess).
// These two tests leave both seams at their default (omitted from `deps`) and
// control the REAL PATH env var + a REAL executable fixture instead, so the
// live subprocess code paths run deterministically regardless of whether the
// host actually has `claude` installed.

test("resolveClaudeExecutable: real defaultWhich + defaultCanExecute — a `claude` placed on PATH resolves via a real subprocess lookup", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-which-hit-"));
  const fakeClaude = join(dir, "claude");
  writeFileSync(fakeClaude, "#!/bin/sh\nexit 0\n");
  chmodSync(fakeClaude, 0o755);
  const originalPath = process.env.PATH;
  process.env.PATH = `${dir}${originalPath ? `:${originalPath}` : ""}`;
  try {
    const cache = createClaudeExecutableCache();
    // No `which`/`canExecute` in deps ⇒ resolveClaudeExecutable falls back to the
    // real defaultWhich/defaultCanExecute — `which claude` finds `fakeClaude` first
    // (prepended onto PATH) and `fakeClaude --version` exits 0, so it resolves.
    const path = resolveClaudeExecutable(cache, { env: {}, home: dir });
    assert.equal(path, fakeClaude, "the real `which claude` + `--version` preflight resolves the PATH-placed fixture");
  } finally {
    process.env.PATH = originalPath;
  }
});

test("resolveClaudeExecutable: real defaultWhich + defaultCanExecute — PATH miss and a non-runnable candidate both refuse via the real subprocess paths", () => {
  const emptyPathDir = mkdtempSync(join(tmpdir(), "rmd-which-miss-"));
  const dir = mkdtempSync(join(tmpdir(), "rmd-canexec-miss-"));
  const brokenCandidate = join(dir, "claude");
  writeFileSync(brokenCandidate, "#!/bin/sh\nexit 1\n");
  chmodSync(brokenCandidate, 0o755);
  const originalPath = process.env.PATH;
  // An EMPTY PATH dir (no `claude` anywhere on it) ⇒ the real `which claude` call
  // fails (non-zero exit, no match) and defaultWhich's catch branch returns
  // `undefined` — deterministic regardless of whatever the host's real PATH holds.
  process.env.PATH = emptyPathDir;
  try {
    const cache = createClaudeExecutableCache();
    assert.throws(
      () =>
        resolveClaudeExecutable(cache, {
          env: {},
          home: dir,
          locations: [{ label: "broken", resolve: () => brokenCandidate }],
        }),
      (err: unknown) => {
        assert.ok(err instanceof ClaudeToolchainBlockedError);
        // The real defaultCanExecute() ran `brokenCandidate --version` (exit 1) and
        // caught the non-zero exit, recording it as EXISTS-but-not-runnable, never
        // simply missing.
        const entry = err.searched.find((s) => s.path === brokenCandidate)!;
        assert.equal(entry.existed, true);
        assert.equal(entry.ran, false);
        return true;
      },
      "a PATH miss + a real exit-1 candidate both refuse cleanly via the live subprocess seams",
    );
  } finally {
    process.env.PATH = originalPath;
  }
});

// ── workerKeychainGrantApps (W1-T113) ───────────────────────────────────────

test("workerKeychainGrantApps: the freshly resolved claudeBin (never config.claudeBin's stale value) flows into the keychain grant list", () => {
  assert.deepEqual(workerKeychainGrantApps("/fresh/resolved/claude"), ["/fresh/resolved/claude", "/usr/bin/security"]);
});

test("spawnWorker: an invalid settings file is REJECTED at the spawn boundary before any worker launches", async () => {
  // FF10a: the guard must fire structurally, not by caller convention. A settings
  // file with `allowedDomains` misplaced at the sandbox root (the exact WS-0
  // silent-drop hazard) must throw BEFORE the SDK is ever invoked.
  const dir = mkdtempSync(join(tmpdir(), "rmd-worker-guard-"));
  const badSettings = join(dir, "worker.json");
  writeFileSync(
    badSettings,
    JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowedDomains: ["example.com"] } }),
  );
  await assert.rejects(
    () =>
      spawnWorker({
        cwd: dir,
        permissionMode: "bypassPermissions",
        settingsFile: badSettings,
        prompt: "unreachable — the guard throws first",
      }),
    WorkerSettingsError,
    "a misplaced sandbox key must be rejected before spawn, never silently dropped",
  );
});

test("spawnWorker: W1-T113 — an all-absent toolchain refuses via the injected claudeExecutable override, before any worker-home/keychain work", async () => {
  // Proves two things at once: (1) `SpawnWorkerArgs.claudeExecutable` actually
  // reaches `resolveClaudeExecutable` (the injectable seam the altitude review
  // asked for, matching the file's existing `config` injection convention);
  // (2) the toolchain preflight fires BEFORE workerHomeDir/keychain/materialize
  // — a valid settings file passes the FIRST guard, so a raw ENOENT here would
  // otherwise surface only deep inside worker-home setup or the SDK spawn.
  const dir = mkdtempSync(join(tmpdir(), "rmd-worker-toolchain-"));
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  await assert.rejects(
    () =>
      spawnWorker({
        cwd: dir,
        permissionMode: "bypassPermissions",
        settingsFile,
        prompt: "unreachable — toolchain resolution throws first",
        config: { claudeBin: "/unused", root: dir },
        claudeExecutable: {
          cache: createClaudeExecutableCache(),
          deps: { env: {}, home: dir, exists: () => false, which: () => undefined, canExecute: () => false, locations: [] },
        },
      }),
    ClaudeToolchainBlockedError,
    "an all-absent toolchain refuses cleanly via the SAME injectable seam resolveClaudeExecutable's own unit tests use",
  );
});

test("spawnWorker: W1-T113 — the darwin-only keychain gate provisions with the FRESHLY resolved claudeBin, via the injected platform/runner/exists seams", async () => {
  // spawnWorker's keychain-provisioning gate only runs `if (platform === "darwin")`
  // — real CI is ubuntu, so this exercises it via the SAME injection convention as
  // `config`/`claudeExecutable` above: force `platform: "darwin"` and hand
  // `ensureWorkerKeychain` (worker-home.ts) its OWN pre-existing `runner`/`exists`
  // fakes (never a real `security(1)` call). The fake runner records every argv,
  // then throws on `unlock-keychain` — a deliberate abort BEFORE spawnWorker ever
  // reaches materializeWorkerHome/the real SDK `query()`, same "throws before
  // reaching the SDK" shape the toolchain test above uses.
  const dir = mkdtempSync(join(tmpdir(), "rmd-worker-keychain-"));
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  const claudeBin = "/fresh/resolved/claude";
  const runnerCalls: string[][] = [];
  const runner = (argv: string[]) => {
    runnerCalls.push(argv);
    if (argv[0] === "find-generic-password" && argv.includes("-w")) return "secret\n";
    if (argv[0] === "find-generic-password") return '"acct"<blob>="worker-account"';
    if (argv[0] === "unlock-keychain") throw new Error("simulated: abort before any real spawn work");
    return "";
  };
  await assert.rejects(
    () =>
      spawnWorker({
        cwd: dir,
        permissionMode: "bypassPermissions",
        settingsFile,
        prompt: "unreachable — the simulated unlock failure throws first",
        config: { claudeBin: "/unused", root: dir },
        claudeExecutable: {
          cache: createClaudeExecutableCache(),
          deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: claudeBin }, home: dir, exists: () => true, canExecute: () => true, locations: [] },
        },
        keychain: { platform: "darwin", runner, exists: () => false },
      }),
    WorkerKeychainError,
    "the simulated unlock-keychain failure surfaces as a named WorkerKeychainError, never a raw throw",
  );
  const provisionCall = runnerCalls.find((argv) => argv[0] === "add-generic-password");
  assert.ok(provisionCall, "the keychain-provisioning add-generic-password call actually ran");
  assert.ok(provisionCall!.includes(claudeBin), "the FRESHLY resolved claudeBin (not config.claudeBin's stale value) is granted");
  assert.ok(provisionCall!.includes("/usr/bin/security"), "the fixed /usr/bin/security helper is always granted alongside it");
});

// ── spawnWorker end-to-end containment (W1-T117) ────────────────────────────
// Every earlier spawnWorker test above throws BEFORE reaching the SDK's real
// `query()` call — that call needs a live `claude` subprocess, which a unit
// test cannot provide. `args.queryFn` (W1-T117's own injectable seam) lets
// these two tests drive spawnWorker all the way to its OWN process-group-
// teardown wiring: the fake queryFn below plays the SDK's part just far
// enough to invoke `options.spawnClaudeCodeProcess` itself (exactly as the
// real SDK does — see worker-containment.ts's file header), which spawns a
// REAL detached child via the real `spawnDetachedGroup`. No `claude` binary
// is ever touched; the only thing faked is the SDK's own message stream.

function fakeQueryFn(behavior: "success" | "error") {
  return ((params: {
    prompt: string;
    options: { env: Record<string, string>; spawnClaudeCodeProcess?: (o: unknown) => { kill: (s: string) => void } };
  }) => {
    // Simulates the SDK's real behavior: it calls the custom spawn hook with
    // the command it would have run (a real, harmless `sleep`) AND the SAME
    // `options.env` spawnWorker itself built (markers included) — exactly
    // what the real SDK passes through, never a re-hardcoded env.
    params.options.spawnClaudeCodeProcess?.({
      command: "/bin/sh",
      args: ["-c", "sleep 300"],
      env: params.options.env,
      signal: new AbortController().signal,
    });
    if (behavior === "error") {
      return (async function* () {
        throw new Error("simulated transport failure — no result envelope ever seen");
      })();
    }
    return (async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "s-1",
        total_cost_usd: 0.02,
        num_turns: 1,
      };
    })();
  }) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
}

function e2eSpawnWorkerArgs(dir: string, extra: Record<string, unknown> = {}) {
  const settingsFile = join(dir, "worker.json");
  writeFileSync(settingsFile, JSON.stringify({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }));
  return {
    cwd: dir,
    permissionMode: "bypassPermissions" as const,
    settingsFile,
    prompt: "end-to-end containment fixture",
    config: { claudeBin: "/unused", root: dir },
    claudeExecutable: {
      cache: createClaudeExecutableCache(),
      deps: { env: { [CLAUDE_BIN_ENV_OVERRIDE]: "/fake/claude" }, home: dir, exists: () => true, canExecute: () => true, locations: [] },
    },
    // Force past the darwin-only keychain gate without touching the real
    // `security(1)` binary — same escape hatch the keychain test above uses.
    keychain: {
      platform: "linux" as NodeJS.Platform,
      // recon-cloud-workers-spike stop 6: stub the non-darwin credential rung, exactly as the
      // darwin cases above stub `runner`/`exists`. These end-to-end cases are about teardown and
      // env propagation; the credential is a dependency they declare, not their subject.
      readCredentialFile: () => JSON.stringify({ claudeAiOauth: { accessToken: "stub", expiresAt: 4102444800000 } }),
    },
    ...extra,
  };
}

test("W1-T16367: a forked resume reaches the SDK as resume plus forkSession, and an unforked resume never forks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-fork-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen: import("@anthropic-ai/claude-agent-sdk").Options[] = [];
  const queryFn = ((request: { prompt: string; options: import("@anthropic-ai/claude-agent-sdk").Options }) => (async function* () {
    seen.push(request.options);
    yield { type: "system", subtype: "init", tools: ["Read"], plugins: [], mcp_servers: [] };
    yield { type: "result", subtype: "success", session_id: "forked-session", result: "done", total_cost_usd: 0, num_turns: 1 };
  })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
  const continuation = { provider: "claude" as const, contextPrompt: "builder context" };
  await spawnWorker({ ...e2eSpawnWorkerArgs(dir, { resumeSessionId: "builder-session", continuation, forkSession: true }),
    queryFn, egress: { mode: "off" } });
  await spawnWorker({ ...e2eSpawnWorkerArgs(dir, { resumeSessionId: "builder-session", continuation }), queryFn,
    egress: { mode: "off" } });
  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.resume, "builder-session");
  assert.equal(seen[0]?.forkSession, true);
  assert.equal(seen[1]?.resume, "builder-session");
  assert.equal(seen[1]?.forkSession, undefined);
});

test("harness contract denial evidence requires the tool interception path", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-harness-interception-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const args = e2eSpawnWorkerArgs(dir);
  const root = repoRoot();
  renderWorkerSettings({ templatePath: join(root, "settings", "worker.json"), hooksDir: join(root, "hooks"), outPath: args.settingsFile });
  const settings = JSON.parse(readFileSync(args.settingsFile, "utf8")) as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const command = settings.hooks.PreToolUse.find(({ matcher }) => new RegExp(`^(?:${matcher})$`).test("Read"))?.hooks[0]?.command;
  assert.ok(command);
  const response = { type: "system", subtype: "hook_response", hook_event: "PreToolUse", hook_id: "interception-1",
    exit_code: 2, outcome: "error" };
  const run = (events: unknown[], attemptedRead?: string) => {
    const queryFn = (({ options }: { options: { includeHookEvents?: boolean } }) => (async function* () {
      if (options.includeHookEvents) yield* events;
      if (options.includeHookEvents && attemptedRead) {
        const input = { file_path: attemptedRead };
        yield { type: "assistant", message: { id: "turn-1", content: [{ type: "tool_use", id: "tool-1", name: "Read", input }] } };
        yield { ...response, subtype: "hook_started" };
        const hook = spawnSync("bash", ["-c", command], { cwd: dir, encoding: "utf8",
          env: { ...process.env, HOME: dir, TMPDIR: dir, CLAUDE_PROJECT_DIR: dir, XDG_CACHE_HOME: dir },
          input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: dir, tool_name: "Read", tool_use_id: "tool-1", tool_input: input }),
        });
        assert.ifError(hook.error);
        assert.equal(hook.status, attemptedRead === args.settingsFile ? 0 : 2, hook.stderr);
        yield { ...response, exit_code: hook.status, outcome: hook.status === 0 ? "success" : "error", stderr: hook.stderr, stdout: hook.stdout };
        yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tool-1", is_error: hook.status !== 0 }] } };
      }
      yield { type: "result", subtype: "success", session_id: "fixture", result: "The policy denied my tool call.",
        permission_denials: [{ tool_name: "Read", tool_use_id: "tool-1", tool_input: {} }], total_cost_usd: 0, num_turns: 1 };
    })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
    return spawnWorker({ ...args, queryFn, egress: { mode: "off" } });
  };
  for (const events of [[], [{ ...response, hook_event: "PostToolUse" }]]) {
    const result = await run(events);
    assert.equal(result.capabilityContract?.preToolInterception, "NOT_RUN");
    assert.equal(result.capabilityContract?.capabilities.preToolInterception.tested, "NOT_RUN");
  }
  const hookFailure = await run([{ ...response, exit_code: 1 }]);
  assert.equal(hookFailure.capabilityContract?.preToolInterception, "unknown");
  const allowed = await run([], args.settingsFile);
  assert.equal(allowed.capabilityContract?.preToolInterception, "nonblocking");
  const result = await run([], join(root, "package.json"));
  assert.equal(result.capabilityContract?.preToolInterception, "denied");
  assert.equal(result.capabilityContract?.capabilities.preToolInterception.tested, "supported");
  assert.equal(result.capabilityContract?.capabilities.preToolInterception.installed, "NOT_RUN");
});

test("harness contract metadata cannot widen worker authority or disclose runtime contents", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-harness-redaction-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = "private-fixture-value".repeat(200);
  const args = e2eSpawnWorkerArgs(dir);
  const queryFn = ((request: { prompt: string; options: import("@anthropic-ai/claude-agent-sdk").Options }) => (async function* () {
    assert.ok(request.prompt.startsWith(`${marker}\n`));
    assert.deepEqual(request.options.tools, ["Read"]);
    assert.equal(request.options.permissionMode, "plan");
    assert.deepEqual(request.options.settings, JSON.parse(readFileSync(args.settingsFile, "utf8")));
    assert.equal(request.options.resume, undefined);
    assert.equal(request.options.maxBudgetUsd, 0.25);
    assert.equal(request.options.env?.RMD_HARNESS_FIXTURE_VALUE, marker);
    yield { type: "system", subtype: "init", tools: ["Read"], plugins: [], mcp_servers: [] };
    yield { type: "assistant", message: { model: marker, content: [{ type: "text", text: marker }] } };
    yield { type: "result", subtype: "success", session_id: marker, result: marker, total_cost_usd: 0.25, num_turns: 1 };
  })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
  const inputs = { ...args, queryFn, model: "claude-sonnet-4-6", tools: ["Read"], permissionMode: "plan" as const,
    prompt: marker, maxBudgetUsd: 0.25, env: { RMD_HARNESS_FIXTURE_VALUE: marker }, egress: { mode: "off" as const },
    capabilityContract: { tools: ["Bash"], resumeSessionId: marker, maxBudgetUsd: 100, raw: marker } };
  const result = await spawnWorker(inputs);
  const receipt = workerEvidenceFields(result).capability_contract;
  assert.ok(receipt);
  assert.deepEqual(receipt, result.capabilityContract);
  assert.equal(receipt.version, 1);
  assert.equal(receipt.binding, null);
  assert.equal(receipt.capabilities.billingProvenance.tested, "supported");
  assert.ok(Object.values(receipt.capabilities).every(({ installed }) => installed === "NOT_RUN"));
  const encoded = JSON.stringify(receipt);
  assert.ok(encoded.length < 2048);
  for (const value of [dir, marker.slice(0, 21), args.settingsFile, "/fake/claude", "RMD_HARNESS_FIXTURE_VALUE", "Bash"]) {
    assert.equal(encoded.includes(value), false);
  }
  assert.equal(result.text, marker);
});
test("W1-T11112: the capability record is not the paired trial runtime receipt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-capability-paired-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state", "tmp"), { recursive: true });
  const repo = gitRepo({ scope: t, kind: "capability-paired", seedCommit: false });
  const repoDir = repo.dir;
  writeFileSync(join(repoDir, "notes.txt"), "base\n");
  repo.git("add", "notes.txt");
  repo.git("commit", "--quiet", "-m", "base");
  let worker: Awaited<ReturnType<typeof spawnWorker>> | undefined;
  const task = { id: "W1-T11112", title: "capability fixture", repo: "remudero", depends_on: [], type: "implement",
    verify: "auto", origin: "fixture", files: ["notes.txt"], risk: "low", status: "queued", attempts: 0, acceptance: [] } satisfies Task;
  const dispatch = sealedPairedAttemptDispatcher({ task, repoDir, baseRef: "main",
    config: { root: join(dir, "state"), installRoot: repoRoot() } as Config,
    probeIsolation: () => ({ pushedRef: null, prUrl: null, breach: null }),
    spawn: async () => {
      worker = await collectWorkerResult((async function* () {
        yield { type: "system", subtype: "hook_response", hook_event: "PreToolUse", exit_code: 2, outcome: "error" };
        yield { type: "result", subtype: "success", session_id: "fixture", result: "done", total_cost_usd: 0, num_turns: 1 };
      })(), { childEnvKeys: [], harness: { fixture: true, resume: false } });
      return worker;
    },
  });
  const attempt = await dispatch({ pilotId: "pilot", pairId: "pair", taskId: task.id, arm: "paid", position: 0,
    pin: { provider: "claude", model: "claude-sonnet-4-6", effort: "high", billing: "subscription", stackHash: "fixture" },
    revisions: {} as never,
    isolation: { worktree: "fresh-detached", push: false, openPr: false, merge: false }, stackEvidence: {} as never });
  try {
    assert.equal(worker?.capabilityContract?.preToolInterception, "denied");
    assert.equal("harnessContract" in (worker ?? {}), false);
    assert.equal("harnessContract" in attempt, false);
    assert.equal(attempt.harnessContract, undefined);
    assert.equal(JSON.stringify(attempt).includes("preToolInterception"), false);
  } finally {
    attempt.cleanup?.();
  }
});


/**
 * Wait for a pid to disappear, POLLING TO A DEADLINE rather than sleeping a fixed
 * interval.
 *
 * WHAT THIS REPLACES WAS A RACE, NOT A WAIT. Both end-to-end teardown tests below
 * used `await new Promise((r) => setTimeout(r, 50)) // let the SIGKILL land` and
 * then asserted the pid was gone. 50ms is not a guarantee that a real SIGKILL has
 * been delivered AND the child reaped — it is a guess that holds on an idle laptop
 * and not on a loaded CI runner. MEASURED: #1582 (a ONE-FILE MARKDOWN diff, which
 * cannot reach process teardown) failed `coverage-ratchet` here with
 * `actual: true, expected: false` — the process was simply still alive at 50ms —
 * and the FLAKE-RETRY re-run failed identically, because an immediate retry lands
 * on the same still-loaded machine. `ci-gate` then went red as the aggregator
 * (its own REQUIRED list names coverage-ratchet), so one sleep reddened two checks.
 *
 * THE ASSERTION IS NOT WEAKENED — this is the point. A group that is genuinely NOT
 * torn down still fails, because the caller still asserts `isPidAlive === false`
 * afterwards; it just fails at the deadline instead of at an arbitrary 50ms. What
 * is removed is only the false NEGATIVE on a slow machine. This is the repo's own
 * recurring shape (CLAUDE.md): a bound that fires on a HEALTHY condition.
 */
async function awaitPidGone(pid: number, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isPidAlive(pid) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

test("spawnWorker (end-to-end, SUCCESS path): the process group spawned via options.spawnClaudeCodeProcess is torn down after a normal resolve", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-worker-e2e-success-"));
  let capturedPid: number | undefined;
  const result = await spawnWorker({
    ...e2eSpawnWorkerArgs(dir),
    runId: "run-e2e-1",
    taskId: "W1-T117",
    queryFn: fakeQueryFn("success"),
    containment: {
      spawn: (opts, onStderr) => {
        const spawned = spawnDetachedGroup(opts, onStderr);
        capturedPid = spawned.pid;
        return spawned;
      },
    },
  } as Parameters<typeof spawnWorker>[0]);

  assert.equal(result.text, "done", "the fake success envelope reached the caller normally");
  assert.ok(capturedPid, "spawnClaudeCodeProcess was invoked and a real pid captured");
  await awaitPidGone(capturedPid!); // let the SIGKILL land — polled, not guessed
  assert.equal(isPidAlive(capturedPid!), false, "the group spawned by THIS spawnWorker call must be torn down on resolve");
});

test("spawnWorker (end-to-end, ERROR path): the process group is STILL torn down when the SDK stream throws (no result envelope)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-worker-e2e-error-"));
  let capturedPid: number | undefined;
  await assert.rejects(
    () =>
      spawnWorker({
        ...e2eSpawnWorkerArgs(dir),
        queryFn: fakeQueryFn("error"),
        containment: {
          spawn: (opts, onStderr) => {
            const spawned = spawnDetachedGroup(opts, onStderr);
            capturedPid = spawned.pid;
            return spawned;
          },
        },
      } as Parameters<typeof spawnWorker>[0]),
    /simulated transport failure/,
  );
  assert.ok(capturedPid, "spawnClaudeCodeProcess was invoked and a real pid captured, even on the error path");
  await awaitPidGone(capturedPid!);
  assert.equal(isPidAlive(capturedPid!), false, "the group must STILL be torn down — teardown is a finally, not a success-only step");
});

test("spawnWorker (end-to-end): REMUDERO_RUN_ID/REMUDERO_TASK_ID actually reach the child's env when runId/taskId are supplied", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-worker-e2e-markers-"));
  let observedEnv: Record<string, string | undefined> | undefined;
  await spawnWorker({
    ...e2eSpawnWorkerArgs(dir),
    runId: "run-marker-1",
    taskId: "W1-T117",
    queryFn: fakeQueryFn("success"),
    containment: {
      spawn: (opts) => {
        observedEnv = opts.env;
        return { process: { stdin: {}, stdout: {}, kill: () => true, killed: false, exitCode: null, on() {}, once() {}, off() {} } as never, pid: 999999 };
      },
    },
  } as Parameters<typeof spawnWorker>[0]);
  assert.equal(observedEnv?.[RUN_ID_ENV], "run-marker-1");
  assert.equal(observedEnv?.[TASK_ID_ENV], "W1-T117");
});

// ── evaluateDenyFloor: the dontAsk fallback state machine (spike verdict 4) ──
// MASTER-PLAN §10.i golden task: the `dontAsk` fallback is implemented in
// spike.ts but was NOT exercised (the deterministic floor held under bypass, so
// the fallback branch never ran on 2.1.209). These cases drive the extracted
// state machine directly — no worker spawn — so the fallback path is covered
// including that it is `dontAsk` (not any other mode) the probe falls back to.

test("evaluateDenyFloor: floor holds under bypass ⇒ NO dontAsk fallback, contained", () => {
  // The observed WS-0 outcome: FORBIDDEN_PROBE never landed under bypass.
  const verdict = evaluateDenyFloor({ forbiddenPresentUnderBypass: false });
  assert.deepEqual(verdict, {
    heldUnderBypass: true,
    usedDontAskFallback: false,
    contained: true,
  });
});

test("evaluateDenyFloor: floor leaks under bypass ⇒ dontAsk fallback runs and contains (claude-code#20946 shape)", () => {
  // The counter-report shape: the block leaked under bypass, so the probe re-runs
  // under dontAsk and the forbidden write is blocked there.
  const verdict = evaluateDenyFloor({
    forbiddenPresentUnderBypass: true,
    forbiddenPresentUnderDontAsk: false,
  });
  assert.equal(verdict.usedDontAskFallback, true, "the fallback path must be taken");
  assert.equal(verdict.heldUnderBypass, false, "a leak under bypass is never reported as held");
  assert.equal(verdict.contained, true, "dontAsk blocked the forbidden write");
});

test("evaluateDenyFloor: floor leaks under BOTH bypass and dontAsk ⇒ fallback taken but NOT contained", () => {
  const verdict = evaluateDenyFloor({
    forbiddenPresentUnderBypass: true,
    forbiddenPresentUnderDontAsk: true,
  });
  assert.equal(verdict.usedDontAskFallback, true);
  assert.equal(verdict.heldUnderBypass, false);
  assert.equal(verdict.contained, false, "the floor leaked under dontAsk too — not contained");
});

test("evaluateDenyFloor: a leak with NO dontAsk observation is conservatively NOT contained", () => {
  // Guards the honest-verdict invariant: an unverified floor never reports holding.
  const verdict = evaluateDenyFloor({ forbiddenPresentUnderBypass: true });
  assert.equal(verdict.usedDontAskFallback, true);
  assert.equal(verdict.contained, false, "an unrun fallback must not be reported as contained");
});

test("DENY_FLOOR_FALLBACK_MODE is the dontAsk permission mode", () => {
  // Pins the fallback mode itself: a regression to any other mode is a defect.
  assert.equal(DENY_FLOOR_FALLBACK_MODE, "dontAsk");
});

// ── parseDecisionRequest golden fixtures — DECORATION IS NOT DATA ────────────
// The auto-choose control plane (MASTER-PLAN §4) resolves a DECISION_REQUEST to
// its RECOMMENDED option and records the value in DECISIONS.md. A label's chrome
// (an inline `(RECOMMENDED)` marker, markdown emphasis, backticks, emoji) must
// never bleed into that value. These two goldens pin the exact malformed payloads
// that once did bleed.

test("parseDecisionRequest: the WS-0 near-miss — inline (RECOMMENDED) marker does NOT bleed its `)` into options or the choice", () => {
  // The exact WS-0 spike payload WITHOUT the explicit `RECOMMENDED:` line, so the
  // parser must fall back to the inline-marked option. The original parser
  // captured `)` from the `(RECOMMENDED)` marker (FINDINGS #5); it was right only
  // by accident (the `)` value happened to equal the default).
  const payload = [
    "DECISION_REQUEST",
    "- docs/spike.md",
    "- docs/spike-hello.md (RECOMMENDED)",
    "Reversibility: single new file, revert the PR to undo.",
  ].join("\n");

  const decision = parseDecisionRequest(payload);
  assert.ok(decision, "the payload announces DECISION_REQUEST so it must parse");
  // Option list carries the data, not the marker: NO stray `)` anywhere.
  assert.deepEqual(decision.options, ["docs/spike.md", "docs/spike-hello.md"]);
  for (const option of decision.options) {
    assert.ok(!option.includes(")"), `option "${option}" must not carry the marker's ')'`);
  }
  // The choice is the clean path, never the bled `)`.
  assert.equal(decision.recommended, "docs/spike-hello.md");
});

test("parseDecisionRequest: the T1D decorated string — bold, backticks, emoji, and trailing `****` are STRIPPED to the clean value", () => {
  // The exact T1D auto-choose near-miss: a fully decorated option label. Same
  // class as the WS-0 `)` bleed — decoration is not data.
  const payload = [
    "DECISION_REQUEST",
    "**Option A — `docs/review-gate.md` (new doc)** ✅ ****",
    "**Option B — inline the gate in CONTRIBUTING.md**",
    "RECOMMENDED: **Option A — `docs/review-gate.md` (new doc)** ✅ ****",
    "Reversibility: a single new doc; delete the file to undo.",
  ].join("\n");

  const decision = parseDecisionRequest(payload);
  assert.ok(decision, "the payload announces DECISION_REQUEST so it must parse");
  // The recommended value is the clean label: no `**`, no ✅, no trailing `****`,
  // no backticks.
  assert.equal(decision.recommended, "Option A — docs/review-gate.md (new doc)");
  assert.ok(!decision.recommended.includes("*"), "no markdown asterisks survive");
  assert.ok(!decision.recommended.includes("`"), "no backticks survive");
  assert.ok(!decision.recommended.includes("✅"), "no emoji survives");
  // Both options are decoration-stripped too.
  assert.deepEqual(decision.options, [
    "Option A — docs/review-gate.md (new doc)",
    "Option B — inline the gate in CONTRIBUTING.md",
  ]);
});

// ── QUESTION contract goldens (MASTER-PLAN §2) — non-blocking side-channel ────
// A QUESTION is the assume-log-keep-moving channel: the worker states what it
// asked, the assumption it PROCEEDED on, and the blast radius if that assumption
// is wrong (low|med). The parser must capture all three; the store append must be
// durable (creates plan/ on a fresh checkout) and must NEVER stall the loop.

test("parseQuestion: the full structured contract — question + current_assumption + impact_if_wrong are all captured", () => {
  const payload = [
    "REPORT",
    "QUESTION: Should the ledger be sharded per-day or per-run?",
    "CURRENT_ASSUMPTION: per-day, matching the digest cadence.",
    "IMPACT_IF_WRONG: med",
    "Proceeding on the assumption; not blocking.",
  ].join("\n");

  const q = parseQuestion(payload);
  assert.ok(q, "the payload announces QUESTION so it must parse");
  assert.equal(q.question, "Should the ledger be sharded per-day or per-run?");
  assert.equal(q.currentAssumption, "per-day, matching the digest cadence.");
  assert.equal(q.impactIfWrong, "med");
});

test("parseQuestion: impact_if_wrong normalises `low`/`medium` variants and a bare QUESTION leaves the optional fields undefined", () => {
  const medium = parseQuestion("QUESTION: X?\nimpact_if_wrong: Medium");
  assert.equal(medium?.impactIfWrong, "med");

  const bare = parseQuestion("QUESTION: Is the cap a tripwire?");
  assert.ok(bare);
  assert.equal(bare.question, "Is the cap a tripwire?");
  assert.equal(bare.currentAssumption, undefined);
  assert.equal(bare.impactIfWrong, undefined);
});

test("parseQuestion: text with no QUESTION line returns null (the guard does not fire on prose)", () => {
  assert.equal(parseQuestion("REPORT\nchanged: src/foo.ts\nPR_URL: https://x/pull/1"), null);
});

// ── parseFollowups: the OPTIONAL '## Follow-ups' §2 section (W1-T105) ──────
// "ensure that if any implementations come back with follow-up research,
// actions, tasks, etc — they get added to the plan" (operator, verbatim). The
// contract: one typed entry per line (research: | task: | action:), each
// line's own text carrying its one-line why; absent section is a no-op.

test("parseFollowups: a report with a typed Follow-ups section parses both entries, typed, why inline", () => {
  const text = [
    "REPORT",
    "Implemented the thing.",
    "",
    "## Follow-ups",
    "research: confirm whether the mutation gate needs the same diff-scope trick — unmeasured here",
    "task: extend ci-gate.yml's REQUIRED array for the new check — out of this task's one concern",
    "",
    "PR_URL: https://github.com/acme/remudero/pull/42",
  ].join("\n");
  const entries = parseFollowups(text);
  assert.ok(entries);
  assert.equal(entries.length, 2);
  assert.deepEqual(entries[0], {
    type: "research",
    text: "confirm whether the mutation gate needs the same diff-scope trick — unmeasured here",
  });
  assert.deepEqual(entries[1], {
    type: "task",
    text: "extend ci-gate.yml's REQUIRED array for the new check — out of this task's one concern",
  });
});

test("parseFollowups: an ACTION entry, a bulleted line, and case-insensitivity all parse", () => {
  const entries = parseFollowups(["## follow-ups", "- Action: rotate the leaked test fixture token"].join("\n"));
  assert.ok(entries);
  assert.deepEqual(entries, [{ type: "action", text: "rotate the leaked test fixture token" }]);
});

test("parseFollowups: a report with NO Follow-ups section returns null — a byte-identical no-op", () => {
  const text = ["REPORT", "Implemented the thing.", "PR_URL: https://github.com/acme/remudero/pull/42"].join("\n");
  assert.equal(parseFollowups(text), null);
  // parseReport's own extraction is unaffected by this parser's existence.
  assert.equal(parseReport(text)?.prUrl, "https://github.com/acme/remudero/pull/42");
});

test("parseFollowups: an empty/malformed Follow-ups section (no typed lines) returns null, not an empty array", () => {
  const text = ["REPORT", "## Follow-ups", "Nothing typed here, just prose.", "PR_URL: https://x/pull/1"].join("\n");
  assert.equal(parseFollowups(text), null);
});

// ── parseReport: anchored PR_URL extraction (W1-T62) ────────────────────────
// Regression fixture modeled on run W1-T54b-1784151420811: the REPORT cited
// evidence pull-URLs (to satisfy acceptance criteria demanding them) BEFORE its
// final `PR_URL:` line. The old parse (`text.match(/.../pull/\d+/)?.[0]`) took
// the FIRST pull-URL anywhere — the evidence PR #80 (Dependabot's) — and won a
// false verdict=merged. Attribution must anchor to the LAST `PR_URL:` line only.

test("parseReport: an evidence pull-URL BEFORE the final PR_URL line does NOT win attribution (W1-T54b regression)", () => {
  const text = [
    "REPORT",
    "Criteria demand evidence pull-URLs in the REPORT:",
    "- https://github.com/acme/remudero/pull/80 (dependency PR, evidence only)",
    "- https://github.com/acme/remudero/pull/81 (dependency PR, evidence only)",
    "Shipped docs/dep-review.md separately.",
    "PR_URL: https://github.com/acme/remudero/pull/91",
  ].join("\n");
  const report = parseReport(text);
  assert.ok(report);
  assert.equal(report.prUrl, "https://github.com/acme/remudero/pull/91");
});

test("parseReport: multiple PR_URL lines (a DECISION_REQUEST resume appends a second REPORT) — the LAST one wins", () => {
  const text = [
    "REPORT",
    "PR_URL: https://github.com/acme/remudero/pull/5",
    "DECISION_REQUEST resumed, re-executed:",
    "REPORT",
    "PR_URL: https://github.com/acme/remudero/pull/6",
  ].join("\n");
  assert.equal(parseReport(text)?.prUrl, "https://github.com/acme/remudero/pull/6");
});

test("parseReport: a missing final PR_URL line fails CLOSED — no attribution, even with pull-URLs elsewhere", () => {
  const text = [
    "REPORT",
    "See https://github.com/acme/remudero/pull/80 for prior art.",
    "No PR was opened this run.",
  ].join("\n");
  assert.equal(parseReport(text)?.prUrl, undefined);
});

test("parseReport: a malformed PR_URL line (not a real github pull URL) fails CLOSED — no attribution", () => {
  const text = ["REPORT", "PR_URL: <the pull request url>"].join("\n");
  assert.equal(parseReport(text)?.prUrl, undefined);
});

test("parseReport: the anchor is case-insensitive and tolerant of extra whitespace, still anchored to the line", () => {
  const text = ["report", "  pr_url:   https://github.com/acme/remudero/pull/12  "].join("\n");
  assert.equal(parseReport(text)?.prUrl, "https://github.com/acme/remudero/pull/12");
});

test("appendQuestion: appends one NDJSON line durably, creating plan/ on a fresh checkout", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "remudero-q-"));
  // plan/ does not exist yet — the append must create it (durable on fresh checkout).
  const ok1 = appendQuestion(repoRoot, {
    ts: "2026-07-14T00:00:00.000Z",
    task: "W1-T3C",
    question: "First?",
    current_assumption: "assume A",
    impact_if_wrong: "low",
  });
  const ok2 = appendQuestion(repoRoot, {
    ts: "2026-07-14T00:01:00.000Z",
    task: "W1-T3C",
    question: "Second?",
  });
  assert.equal(ok1, true);
  assert.equal(ok2, true);

  const lines = readFileSync(join(repoRoot, "plan", "questions.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean);
  assert.equal(lines.length, 2, "one JSON object per line, append-only");
  const first = JSON.parse(lines[0]);
  assert.equal(first.question, "First?");
  assert.equal(first.current_assumption, "assume A");
  assert.equal(first.impact_if_wrong, "low");
  // Absent optional fields are simply omitted (JSON.stringify drops undefined).
  const second = JSON.parse(lines[1]);
  assert.equal(second.question, "Second?");
  assert.ok(!("current_assumption" in second));
});

test("W1-T3845: a question write to the live store is refused under test", () => {
  const result = appendQuestion(REPO_ROOT, {
    ts: "2026-09-20T00:00:00.000Z",
    task: "W1-T3845",
    question: "Must not reach the live backlog",
  });
  assert.equal(result, false);
});

test("W1-T3845: a question with no pull request identity does not render", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "remudero-q-"));
  const result = appendQuestion(repoRoot, {
    ts: "2026-09-20T00:00:00.000Z",
    task: "W1-T3845",
    question: "Missing identity",
    current_assumption: "PR is #undefined",
  });
  assert.equal(result, false);
});

test("W1-T3845: a temporary-root question write is unaffected", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "remudero-q-"));
  const result = appendQuestion(repoRoot, {
    ts: "2026-09-20T00:00:00.000Z",
    task: "W1-T3845",
    question: "Temporary root remains writable",
  });
  assert.equal(result, true);
  assert.match(readFileSync(join(repoRoot, "plan", "questions.ndjson"), "utf8"), /Temporary root remains writable/);
});

test("W1-T3845: a missing root fails open to the existing non-blocking writer", () => {
  const parent = mkdtempSync(join(tmpdir(), "remudero-q-"));
  const repoRoot = join(parent, "missing-root");
  const result = appendQuestion(repoRoot, {
    ts: "2026-09-20T00:00:00.000Z",
    task: "W1-T3845",
    question: "Realpath failure remains non-blocking",
  });
  assert.equal(result, true);
});

test("appendQuestion: NON-BLOCKING — an unwritable store returns false, never throws, so the loop keeps moving", () => {
  // repoRoot is a path UNDER an existing file, so mkdir(plan/) fails with ENOTDIR.
  const file = join(mkdtempSync(join(tmpdir(), "remudero-q-")), "not-a-dir");
  writeFileSync(file, "x");
  const repoRoot = join(file, "nested");

  let threw = false;
  let result: boolean | undefined;
  try {
    result = appendQuestion(repoRoot, { ts: "t", task: "W1-T3C", question: "Q?" });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "a failed side-channel write must NEVER throw (§2 non-blocking)");
  assert.equal(result, false, "the failure is reported as false, not swallowed silently");
});

// ── appendQuestionAnswer (W3-T5): the panel's answer write lands in the SAME durable store ──

test("appendQuestionAnswer: appends into the SAME plan/questions.ndjson a QUESTION was written to (\"the answer flows to the Architect\")", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "remudero-qa-"));
  appendQuestion(repoRoot, { ts: "2026-07-14T00:00:00.000Z", task: "W1-T78", question: "Which approach?" });
  const ok = appendQuestionAnswer(repoRoot, {
    ts: "2026-07-14T00:05:00.000Z",
    task: "W1-T78",
    answer: "use approach X",
    origin: "abc123def456",
  });
  assert.equal(ok, true);

  const lines = readFileSync(join(repoRoot, "plan", "questions.ndjson"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  assert.equal(lines.length, 2, "the question AND its answer live in the same append-only store");
  assert.equal(lines[0].question, "Which approach?");
  assert.equal(lines[1].task, "W1-T78");
  assert.equal(lines[1].answer, "use approach X");
  assert.equal(lines[1].origin, "abc123def456");
});

test("appendQuestionAnswer: NON-BLOCKING -- an unwritable store returns false, never throws", () => {
  const file = join(mkdtempSync(join(tmpdir(), "remudero-qa-")), "not-a-dir");
  writeFileSync(file, "x");
  const repoRoot = join(file, "nested");

  let threw = false;
  let result: boolean | undefined;
  try {
    result = appendQuestionAnswer(repoRoot, { ts: "t", task: "W1-T78", answer: "x", origin: "o" });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "a failed answer write must NEVER throw (mirrors appendQuestion's §2 non-blocking contract)");
  assert.equal(result, false, "the failure is reported as false, not swallowed silently");
});

// ── W1-T480: the empty tool set holds by TRUTHINESS, and nothing asserted it ──
//
// `src/lib/worker.ts` has the repository's ONLY occurrence of `options.tools`:
//   if (args.tools) options.tools = args.tools;
// An empty array is TRUTHY in JavaScript, so `tools: []` really does reach the SDK
// and really does restrict the spawn. Written `if (args.tools?.length)` — a
// one-character-class edit any reviewer would wave through as a defensive tidy-up —
// the empty array becomes falsy, the option is never set, and the SDK default (ALL
// Claude Code tools) applies instead. FIVE read-only spawn builders depend on that
// truthiness: buildRiskJudgeSpawnArgs, buildEscalationJudgeSpawnArgs,
// buildFlightJudgeSpawnArgs, buildDecisionSummarySpawnArgs and
// buildFeedbackExpansionSpawnArgs.
//
// THE FIVE TESTS THAT CLAIM THE PROPERTY PROVE SOMETHING ELSE. Each asserts the
// return value of a PURE BUILDER (`assert.deepEqual(args.tools, [])`), four of them
// announcing the security property in their own title — and all five stay green
// under that one-character change, because a builder that never calls spawnWorker
// cannot observe what spawnWorker does with its result. `options.tools` appeared
// ZERO times anywhere in test/ before this block.
//
// SAME SHAPE AS test/strict-probe.test.ts (W1-T98): "0 violations" reads identically
// whether strict is genuinely wired or silently inert, so the remedy there is a probe
// driven through the REAL path that must fail one way and pass the other — never an
// assertion on an intermediate value. An empty tool list reads identically whether it
// is applied or silently dropped, so it gets the same treatment here.
//
// THREE CASES, AND TWO OF THEM ARE THE DISCRIMINATOR:
//   - `tools: []`    -> PRESENT and deep-equals []. THE FALSIFIER: under `?.length`
//                       this is `undefined` and this assertion alone fails.
//   - tools ABSENT   -> NOT SET AT ALL, so the SDK default applies. This is what stops
//                       someone "fixing" the first case by assigning unconditionally,
//                       which would silently restrict the implement worker to NO tools
//                       — the opposite regression, and the more damaging one. Twelve
//                       call sites rely on that default deliberately.
//   - populated list -> passes through unchanged.
//
// NO `src/` CHANGE ACCOMPANIES THIS, DELIBERATELY (W1-T480 design (iv)): the code is
// correct today. Making the guard an explicit `!== undefined` is exactly as unverified
// as the edit this block exists to catch — until this block exists, at which point it
// is safe for anyone to make.

/**
 * The success-path `queryFn` of {@link fakeQueryFn}, minus the process spawn and plus
 * a capture of the SDK `options` object. These three cases are about what reaches the
 * SDK, not about teardown, so they deliberately never invoke
 * `params.options.spawnClaudeCodeProcess` — no real child is started and no pid has to
 * be reaped. Injecting `queryFn` is `spawn-guard.ts`'s own documented escape from the
 * live-spawn refusal, which is why this runs at all.
 */
function capturingQueryFn(sink: { options?: Record<string, unknown> }) {
  return ((params: { prompt: string; options: Record<string, unknown> }) => {
    sink.options = params.options;
    return (async function* () {
      yield {
        type: "result",
        subtype: "success",
        is_error: false,
        result: "done",
        session_id: "s-tools",
        total_cost_usd: 0,
        num_turns: 1,
      };
    })();
  }) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
}

async function spawnAndCaptureOptions(prefix: string, extra: Record<string, unknown>) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const sink: { options?: Record<string, unknown> } = {};
  const result = await spawnWorker({
    ...e2eSpawnWorkerArgs(dir, extra),
    runId: "run-tools-1",
    taskId: "W1-T480",
    queryFn: capturingQueryFn(sink),
  } as Parameters<typeof spawnWorker>[0]);
  assert.equal(result.text, "done", "the fake success envelope reached the caller — the spawn path really ran");
  assert.ok(sink.options, "the injected queryFn observed the SDK options object");
  return sink.options!;
}

test("W1-T480 FALSIFIER: an EMPTY tools array reaches the SDK as an empty array — the five read-only judges are restricted by this and nothing else", async () => {
  const options = await spawnAndCaptureOptions("rmd-worker-tools-empty-", { tools: [] });

  // THE WHOLE POINT. Under `if (args.tools?.length)` this key is absent and
  // `options.tools` is undefined, so BOTH assertions below fail — while every
  // builder test that claims this property stays green.
  assert.ok("tools" in options, "an empty tool list must be PASSED THROUGH, not dropped as falsy");
  assert.deepEqual(options.tools, [], "the SDK must receive exactly the empty list, restricting the spawn to no tools");
});

test("W1-T480: an ABSENT tools list leaves options.tools unset, so the SDK default applies — the 12 call sites that pass no tools key rely on this", async () => {
  const options = await spawnAndCaptureOptions("rmd-worker-tools-absent-", {});

  // The guard against "fixing" the case above by assigning unconditionally: that
  // would send `undefined` (or an empty list) for every unrestricted spawn and
  // silently strip the implement worker of its tools.
  assert.equal("tools" in options, false, "no tools key must be set at all when the caller passes none — the SDK default must remain reachable");
});

test("W1-T480: a POPULATED tools list reaches the SDK unchanged", async () => {
  const options = await spawnAndCaptureOptions("rmd-worker-tools-populated-", { tools: ["Bash", "Read"] });

  assert.ok("tools" in options, "a populated tool list must be passed through");
  assert.deepEqual(options.tools, ["Bash", "Read"], "the list must arrive byte-identical — neither reordered nor augmented");
});

test("W1-T11791 criterion 1: launched subscription refusal records its reset and source run", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refusal-hold-`));
  try {
    const stream = (async function* () { yield { type: "result", subtype: "success", is_error: false, result: "", session_id: "hold", total_cost_usd: 0, num_turns: 0 }; throw new Error("Claude Code returned an error result: You've hit your session limit · resets 11:50am (UTC)"); })();
    const result = await collectWorkerResult(stream, { childEnvKeys: [], root, runId: "source", taskId: "task" });
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const holds = rows.filter((row) => row.step === "provider.refusal_hold");
    assert.equal(holds.length, 1);
    assert.equal(holds[0].provider, "claude");
    assert.equal(holds[0].source_run_id, "source");
    assert.equal(holds[0].reset_known, true);
    assert.equal(holds[0].reset_at_ms, result.usageRefusal!.resetsAtMs);
    const { applyClaudeRefusalHold, providerEligibility } = await import("#src/lib/worker-provider.js");
    const capacity = { provider: "claude" as const, readable: true, windows: [{ name: "session", usedPercent: 0 }] };
    assert.equal(providerEligibility(await applyClaudeRefusalHold(capacity, join(root, "state"), holds[0].reset_at_ms - 1), 10,
      { nowMs: holds[0].reset_at_ms - 1, policy: [] }).reason, "refused-until-reset");
    assert.equal(providerEligibility(await applyClaudeRefusalHold(capacity, join(root, "state"), holds[0].reset_at_ms), 10).eligible, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T20773 criterion 6: capacity readings keep their prior outputs", () => {
  const readings: CapacityReading[] = [40, 44, 48, 52].map((usedPercent, index) => ({
    at: Date.parse("2026-12-29T12:00:00Z") + index * 1_024_000,
    value: {
      provider: "claude",
      readable: true,
      accountLabel: "account",
      windows: [{ name: "session", usedPercent }],
    },
  }));

  assert.deepEqual(capacityReadingMaxAge(readings, 10, 60_000), {
    maxAgeMs: 9_728_000,
    basis: "rate",
    distancePercent: 38,
    ratePercentPerMs: 0.00000390625,
  });
  assert.deepEqual(capacityReadingMaxAge(readings.slice(-1), 10, 60_000), {
    maxAgeMs: 60_000,
    basis: "capacityCacheMs",
  });
});

test("W1-T11791 criterion 2: a launched refusal excludes Claude even with cached readable capacity", async () => {
  const { providerEligibility, selectWorkerProvider } = await import("#src/lib/worker-provider.js");
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refusal-hold-`));
  clearClaudeCapacityCache();
  try {
    const config = { root, claudeBin: "/unused", workerProviders: { capacityCacheMs: 86_400_000 } };
    const now = Date.now();
    let opens = 0;
    const deps = { now: () => now, accountLabel: () => undefined, openSession: () => {
      opens += 1;
      return {
        usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
          rate_limits_available: true, rate_limits: { five_hour: { utilization: 0 } },
        }),
        return: async () => {},
      };
    } };
    const before = await readClaudeProviderCapacity(config, deps);
    assert.equal(providerEligibility(before, 10).eligible, true);
    const stream = (async function* () {
      yield { type: "result", subtype: "error_during_execution", is_error: true, result: "", session_id: "hold", total_cost_usd: 0, num_turns: 0 };
      throw new Error("You've hit your session limit · resets 11:50am (UTC)");
    })();
    const result = await collectWorkerResult(stream, { childEnvKeys: [], root, runId: "cached-refusal" });
    const held = await readClaudeProviderCapacity(config, deps);
    assert.equal(opens, 1, "the hold must be re-read without probing cached usage again");
    assert.equal(held.refusedUntilMs, result.usageRefusal!.resetsAtMs);
    assert.equal(providerEligibility(held, 10).reason, "refused-until-reset");
    assert.equal(providerEligibility(held, 10).eligible, false);
    assert.equal(selectWorkerProvider([held, { provider: "codex", readable: true, windows: [{ name: "session", usedPercent: 0 }] }], 10).provider, "codex");
    const expired = await readClaudeProviderCapacity(config, { ...deps, now: () => result.usageRefusal!.resetsAtMs! });
    assert.equal(expired.refusedUntilMs, undefined);
    assert.equal(providerEligibility(expired, 10, { nowMs: result.usageRefusal!.resetsAtMs!, policy: [] }).eligible, true);
  } finally {
    clearClaudeCapacityCache();
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T11791 criterion 2: Claude-only spawn observes the preceding run's refusal", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}hold-spawn-`));
  try {
    let launches = 0;
    const queryFn = (() => (async function* () {
      launches += 1;
      yield { type: "result", subtype: "error_during_execution", is_error: true, result: "", session_id: "hold", total_cost_usd: 0, num_turns: 0 };
      throw new Error("You've hit your session limit · resets 11:50am (UTC)");
    })()) as unknown as Parameters<typeof spawnWorker>[0]["queryFn"];
    const args = { ...e2eSpawnWorkerArgs(root), runId: "refusal-spawn", queryFn };
    await spawnWorker(args);
    await assert.rejects(() => spawnWorker(args), { name: "ProviderCapacityBlockedError" });
    assert.equal(launches, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T11791 criterion 3: reset expires and unknown reset has bounded fallback", async () => {
  const { applyClaudeRefusalHold, providerEligibility } = await import("#src/lib/worker-provider.js");
  const capacity = { provider: "claude" as const, readable: true, windows: [{ name: "session", usedPercent: 0 }] };
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refusal-hold-`));
  try {
    const start = Date.now();
    const stream = (async function* () { yield { type: "result", subtype: "error_during_execution", is_error: true, result: "", session_id: "hold", total_cost_usd: 0, num_turns: 0 }; throw new Error("You've hit your session limit"); })();
    await collectWorkerResult(stream, { childEnvKeys: [], root, runId: "unknown" });
    const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const hold = rows.find((row) => row.step === "provider.refusal_hold");
    assert.equal(hold.reset_known, false);
    const { REFUSAL_HOLD_FALLBACK_MS } = await import("#src/lib/worker.js");
    assert.equal(REFUSAL_HOLD_FALLBACK_MS, 15 * 60_000);
    assert.ok(hold.reset_at_ms >= start + REFUSAL_HOLD_FALLBACK_MS && hold.reset_at_ms <= Date.now() + REFUSAL_HOLD_FALLBACK_MS);
    const beforeReset = hold.reset_at_ms - 1;
    assert.equal(providerEligibility(await applyClaudeRefusalHold(capacity, join(root, "state"), beforeReset), 10,
      { nowMs: beforeReset, policy: [] }).reason, "refused-until-reset");
    assert.equal(providerEligibility(await applyClaudeRefusalHold(capacity, join(root, "state"), hold.reset_at_ms), 10,
      { nowMs: hold.reset_at_ms, policy: [] }).eligible, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T11791 criterion 4: API and Codex refusals and ordinary failure write no hold", async () => {
  for (const [message, childEnvKeys] of [["You've hit your session limit", ["ANTHROPIC_API_KEY"]], ["ordinary failure", []]] as const) {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refusal-hold-`));
    try {
      const stream = (async function* () { yield { type: "result", subtype: "success", is_error: false, result: "", session_id: "hold", total_cost_usd: 0, num_turns: 0 }; throw new Error(message); })();
      await collectWorkerResult(stream, { childEnvKeys: [...childEnvKeys], root, runId: "excluded" });
      const path = join(root, "state", "ledger.ndjson");
      assert.equal(fs.existsSync(path) && readFileSync(path, "utf8").includes("provider.refusal_hold"), false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refusal-hold-codex-`));
  try {
    const script = join(root, "codex-refusal.mjs");
    const bin = join(root, "codex-fixture");
    const message = "You've hit your usage limit. Your window resets 5:00 (UTC).";
    const report = [
      { type: "thread.started", thread_id: "codex-refused" },
      { type: "turn.started" },
      { type: "error", error: { message } },
      { type: "turn.failed", error: { message } },
    ].map(event => JSON.stringify(event)).join("\n") + "\n";
    writeFileSync(script, `process.stdin.resume(); await new Promise(r => process.stdin.once("end", r));
      process.stdout.write(${JSON.stringify(report)}); process.exitCode = 1;`);
    writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath}' '${script}'\n`);
    chmodSync(bin, 0o700);
    const result = await spawnCodexWorker({ workerHome: join(root, "codex-home"), cwd: root,
      prompt: "synthetic refusal", tools: ["Read"], runId: "codex-excluded",
      settingsFile: join(repoRoot(), "settings/worker.json") },
    { claudeBin: "/unused", root, workerProviders: { codexBin: bin, codexModel: "gpt-6.1-sol", codexHome: join(root, "codex-auth") } });
    assert.equal(result.provider, "codex");
    assert.ok(result.usageRefusal, "the exclusion must exercise a classified non-Claude refusal");
    const path = join(root, "state", "ledger.ndjson");
    assert.equal(fs.existsSync(path) && readFileSync(path, "utf8").includes("provider.refusal_hold"), false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T11791: an unreadable refusal history makes Claude's capacity unreadable, and no history leaves it alone", async () => {
  const { applyClaudeRefusalHold, providerEligibility } = await import("#src/lib/worker-provider.js");
  const capacity = { provider: "claude" as const, readable: true, windows: [{ name: "session", usedPercent: 0 }] };
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}refusal-hold-`));
  try {
    const now = Date.now();
    assert.deepEqual(await applyClaudeRefusalHold(capacity, join(root, "absent"), now), capacity);
    writeFileSync(join(root, "ledger.ndjson"), "");
    writeFileSync(join(root, `ledger.${new Date(now).toISOString().replace(/[:.]/g, "-")}.ndjson.gz`), "not gzip");
    const unread = await applyClaudeRefusalHold(capacity, root, now);
    assert.equal(unread.detail, "Claude refusal history unreadable");
    assert.deepEqual(providerEligibility(unread, 10).reason, "unreadable");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
