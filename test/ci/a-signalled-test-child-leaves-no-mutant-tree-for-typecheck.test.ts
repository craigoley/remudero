import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { describe, test, type TestContext } from "node:test";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

async function startWriter(t: TestContext, hold = true) {
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
    import { writeMutantModule } from "#test/helpers/mutant-module.js";
    console.log(JSON.stringify([
      writeMutantModule("first.ts", "export const first = 1;"),
      writeMutantModule("second.ts", "export const second = 2;")
    ]));
    ${hold ? "setInterval(() => {}, 1000);" : 'process.stdin.once("data", () => { process.exitCode = 7; process.stdin.destroy(); });'}
  `], {
    cwd: REPO_ROOT, stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: "" },
  });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  let paths: string[] = [];
  t.after(async () => {
    lines.close();
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    for (const path of paths) rmSync(dirname(path), { recursive: true, force: true });
  });
  const [line] = await Promise.race([once(lines, "line", { signal: t.signal }), closed]);
  lines.close();
  assert.equal(typeof line, "string", stderr);
  paths = JSON.parse(line);
  assert.equal(paths.length, 2);
  assert.notEqual(dirname(paths[0]!), dirname(paths[1]!));
  for (const path of paths) assert.equal(existsSync(path), true, `child wrote ${path}`);
  return { child, closed, paths };
}

describe("test/ci/a-signalled-test-child-leaves-no-mutant-tree-for-typecheck.test.ts", () => {
  const signalOptions = { skip: process.platform === "win32", timeout: 15_000 };

  test("W1-T10374: a mutant writer sent SIGTERM removes its copies and exits by the signal", signalOptions, async t => {
    const { child, closed, paths } = await startWriter(t);
    assert.equal(child.kill("SIGTERM"), true);
    assert.deepEqual(await closed, [null, "SIGTERM"]);
    for (const path of paths) assert.equal(existsSync(dirname(path)), false, path);
  });

  test("SIGINT removes every mutant directory and preserves the signal exit", signalOptions, async t => {
    const { child, closed, paths } = await startWriter(t);
    assert.equal(child.kill("SIGINT"), true);
    assert.deepEqual(await closed, [null, "SIGINT"]);
    for (const path of paths) assert.equal(existsSync(dirname(path)), false, path);
  });

  test("normal exit still removes mutant directories and preserves the exit code", { timeout: 15_000 }, async t => {
    const { child, closed, paths } = await startWriter(t, false);
    child.stdin.end("exit");
    assert.deepEqual(await closed, [7, null]);
    for (const path of paths) assert.equal(existsSync(dirname(path)), false, path);
  });

  test("typecheck omits mutant copies left by SIGKILL while retaining real tests", signalOptions, async t => {
    const { child, closed, paths } = await startWriter(t);
    assert.equal(child.kill("SIGKILL"), true);
    assert.deepEqual(await closed, [null, "SIGKILL"]);
    for (const path of paths) assert.equal(existsSync(path), true);
    const require = createRequire(import.meta.url);
    const compiler = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");
    const config = spawnSync(process.execPath, [compiler, "-p", "tsconfig.json", "--showConfig"], {
      cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" },
    });
    assert.equal(config.status, 0, config.stderr);
    const files = new Set<string>(JSON.parse(config.stdout).files.map((file: string) => resolve(REPO_ROOT, file)));
    assert.equal(files.has(join(REPO_ROOT, "test/helpers/mutant-module.ts")), true);
    for (const path of paths) assert.equal(files.has(resolve(path)), false, path);
  });
});
