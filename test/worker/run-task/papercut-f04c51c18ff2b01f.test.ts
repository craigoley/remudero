import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildWorkerEnv } from "#src/lib/env.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runInChildWhenOn, type RunInChildInput } from "#test/helpers/run-task-test.js";

function isolatedPath(t: TestContext): string {
  const path = mkdtempSync(join(tmpdir(), "rmd-preflight-path-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  symlinkSync(process.execPath, join(path, "node"));
  symlinkSync("/bin/bash", join(path, "bash"));
  for (const command of ["cat", "dirname", "git", "readlink"]) {
    const executable = execFileSync("/bin/sh", ["-c", 'command -v "$1"', "sh", command], { encoding: "utf8" }).trim();
    symlinkSync(executable, join(path, command));
  }
  return path;
}

function preflight(pathEnv: NodeJS.ProcessEnv) {
  return spawnSync("/bin/bash", ["--noprofile", "--norc", "-c", "command -v rmd; rmd preflight --fast --light --help"], {
    cwd: REPO_ROOT,
    env: { ...buildWorkerEnv({}, pathEnv), NODE_V8_COVERAGE: "" },
    encoding: "utf8",
  });
}

async function preflightInRunChild(path: string) {
  const env = { PATH: path, TMPDIR: path };
  let result: ReturnType<typeof preflight> | undefined;
  await runInChildWhenOn({
    taskId: "W1-T20549",
    config: { root: path, installRoot: REPO_ROOT } as RunInChildInput["config"],
    repoDir: REPO_ROOT,
    allowStale: false,
    options: { selectedRegistryIntent: undefined },
    planSync: () => assert.fail("the launch stub does not read a plan"),
    log: () => {},
  }, {
    readMode: () => "on",
    ports: { env },
    spawn: async ({ taskId }, ports) => {
      result = preflight(ports?.env ?? env);
      return { started: true, runId: "test", dir: path, pid: 1,
        settled: Promise.resolve({ verdict: "no_pr", taskId, runId: "test", costUsd: 0, merged: false }),
        abort: async () => ({ signalled: false, reason: "test" }) };
    },
  });
  assert.ok(result, "the daemon must reach the run child launch");
  return result;
}

test("W1-T20549: reproduces and resolves the recurring rmd preflight problem (missing)", async (t) => {
  const path = isolatedPath(t);
  const missing = preflight({ PATH: path, TMPDIR: path });
  assert.equal(missing.status, 127);
  assert.match(missing.stderr, /rmd: command not found/);

  const result = await preflightInRunChild(path);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], join(REPO_ROOT, "bin", "rmd"));
  assert.match(result.stdout, /rmd preflight \[--from/);
});

test("W1-T20549: existing successful use of rmd preflight is preserved", async (t) => {
  const path = isolatedPath(t);
  const existing = join(path, "rmd");
  symlinkSync(join(REPO_ROOT, "bin", "rmd"), existing);

  const result = await preflightInRunChild(path);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.split("\n")[0], existing);
  assert.match(result.stdout, /rmd preflight \[--from/);
});
