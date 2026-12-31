import assert from "node:assert/strict";
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ledgerFileRangeDigests } from "#src/lib/ledger-union.js";
import { childMeasurementCadenceSpawn, measurementCadenceChildLogPath } from "#src/lib/measurement-cadence.js";
import { ratifyCliGateway } from "#src/lib/panel-graph.js";
import { defaultRunChildSpawn } from "#src/lib/run-child.js";
import { readServePlanAtRef } from "#src/lib/serve-plan-reload.js";
import { clusterSpawn } from "#src/lib/serve-supervisor.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

/** Wait for the `error` event, which Node emits after the call that failed. An unheard one fails the running test. */
async function until(holds: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 200; tries++) {
    if (holds()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`never saw ${what}`);
}

test("W1-T20369 criterion 3: a child process that cannot start leaves its parent running", async (t) => {
  const { dir } = ownedFixtureDir(t, "no-start");
  const missing = join(dir, "no-such-program");

  const fd = openSync(join(dir, "stderr"), "a");
  const runChild = defaultRunChildSpawn(missing, [], { cwd: dir, env: process.env, stderrFd: fd });
  closeSync(fd);
  assert.equal(runChild.pid, undefined, "a build's child");

  const statePath = join(dir, "cadence.json");
  const cadence = childMeasurementCadenceSpawn({ entry: "entry.ts", execArgv: [], execPath: missing, cwd: dir, env: {}, gitCredentialSocket: () => undefined });
  assert.throws(() => cadence("RUN-1", statePath), /measurement cadence child did not start/);
  const cadenceLog = measurementCadenceChildLogPath(statePath);
  await until(() => readFileSync(cadenceLog, "utf8").includes("ENOENT"), "the cadence child's error in its log");

  const logs = join(dir, "logs");
  ratifyCliGateway(dir, logs).approve("fb-1");
  const approveLog = join(logs, readdirSync(logs)[0]);
  await until(() => /could not start approve: spawn .*ENOENT/.test(readFileSync(approveLog, "utf8")), "the hand-off's error in its log");

  const { execPath } = process;
  let ended: unknown[] | undefined;
  try {
    process.execPath = missing;
    clusterSpawn({ exec: "x.js", execArgv: [], args: [], cwd: dir }, {}).onExit((...end) => { ended = end; });
  } finally { process.execPath = execPath; }
  await until(() => ended !== undefined, "the end of the serve generation");
  assert.deepEqual(ended, [null, null]);
});

test("W1-T20369 criterion 4: a ledger archive that is gone fails its read and nothing else", async (t) => {
  const { dir } = ownedFixtureDir(t, "no-archive");
  await assert.rejects(ledgerFileRangeDigests(join(dir, "ledger.gone.ndjson.gz"), "gzip", [{ start: 0, end: 10 }]), { code: "ENOENT" });
});

test("W1-T20369 criterion 5: a git that ends before it reads its input fails the plan read and nothing else", async (t) => {
  const { dir } = ownedFixtureDir(t, "git-ends");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // 20,000 names make a request larger than a pipe holds, so the write is still going when this git is gone.
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
  *"cat-file --batch"*) exec 0<&-; echo "git gave up" >&2; exit 3 ;;
  *"ls-tree --name-only"*) i=0; while [ $i -lt 20000 ]; do echo "plan/tasks.d/W1-T$i-a-task.yaml"; i=$((i+1)); done ;;
esac
`, { mode: 0o755 });
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await assert.rejects(readServePlanAtRef(dir, "origin/main"), /git gave up/);
  } finally { process.env.PATH = path; }
});
