import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { measuredTypecheckArgs, takeTypecheckObservation } from "#src/lib/typecheck-buildinfo.js";

const graceMs = 3_000;
const signalOptions = { skip: process.platform === "win32", timeout: 15_000 };

async function stopCompiler(t: TestContext, signal: "SIGTERM" | "SIGINT", exitsPromptly = false, viaLauncher = false) {
  const compiler = `
    ${viaLauncher ? 'process.title = "tsc";' : ""}
    process.on(${JSON.stringify(signal)}, () => {
      console.log("forwarded " + ${JSON.stringify(signal)});
      ${exitsPromptly ? "process.exit(23);" : ""}
    });
    console.log("ready");
    setTimeout(() => process.exit(42), 6000);
  `;
  const program = viaLauncher ? `
    const result = require("node:child_process").spawnSync(process.execPath, ["-e", ${JSON.stringify(compiler)}], {
      stdio: "inherit",
    });
    process.exitCode = result.status ?? 1;
  ` : compiler;
  const wrapper = spawn(process.execPath, measuredTypecheckArgs("sandbox", process.execPath, ["-e", program]), {
    stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_V8_COVERAGE: "" },
  });
  t.after(() => { wrapper.kill("SIGKILL"); });
  let stdout = "", stderr = "";
  wrapper.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  wrapper.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const closed = once(wrapper, "close");
  const lines = createInterface({ input: wrapper.stdout });
  const [firstLine] = await Promise.race([once(lines, "line"), closed]);
  lines.close();
  assert.equal(firstLine, "ready", stderr);
  const started = performance.now();
  assert.equal(wrapper.kill(signal), true);
  const [status, exitSignal] = await closed;
  return { status, exitSignal, elapsedMs: performance.now() - started, stdout, stderr };
}

test("W1-T15176 criterion 1: a compiler that traps SIGTERM is killed after the grace period", signalOptions, async t => {
  const result = await stopCompiler(t, "SIGTERM");
  assert.equal(result.stdout, "ready\nforwarded SIGTERM\n");
  assert.equal(result.status, null);
  assert.equal(result.exitSignal, "SIGKILL");
  assert.ok(result.elapsedMs >= graceMs - 10, `observer exited after ${result.elapsedMs}ms`);
});

test("W1-T15176 criterion 2: a compiler that exits promptly keeps its own status", signalOptions, async t => {
  const result = await stopCompiler(t, "SIGTERM", true);
  assert.equal(result.stdout, "ready\nforwarded SIGTERM\n");
  assert.equal(result.status, 23);
  assert.equal(result.exitSignal, null);
  assert.equal(result.stderr, "\nrmd-typecheck-observation:{}\n");
});

test("W1-T15176 criterion 3: an unsignalled compiler keeps its stdout, status and observation bytes", () => {
  const result = spawnSync(process.execPath, measuredTypecheckArgs("stream", process.execPath, ["-e", `
    console.log("compiler diagnostic\\nFiles rechecked: 4");
    process.exitCode = 5;
  `]), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"], env: { ...process.env, NODE_V8_COVERAGE: "" } });
  assert.equal(result.status, 5, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, "compiler diagnostic\nFiles rechecked: 4\n");
  assert.equal(result.stderr, "");
  assert.equal(result.output[3], '\nrmd-typecheck-observation:{"rechecked":4}\n');
});

test("W1-T15176 criterion 4: SIGINT escalation records the grace once", signalOptions, async t => {
  const result = await stopCompiler(t, "SIGINT", false, process.platform === "linux");
  const { stderr, observation } = takeTypecheckObservation(result.stderr);
  assert.equal(observation?.killedAfterGraceMs, graceMs);
  assert.equal(result.stderr.match(/"killedAfterGraceMs"/g)?.length, 1);
  assert.equal(stderr, "");
  assert.equal(result.stdout, "ready\nforwarded SIGINT\n");
  assert.equal(result.exitSignal, "SIGKILL");
});
