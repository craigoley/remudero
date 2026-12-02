import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test, type TestContext } from "node:test";

import { childGardenPassSpawn, GARDEN_PASS_STEP, startGardenOffLoop } from "#src/lib/garden-registry.js";
import {
  descendantCpuMsFromStat, GARDEN_CPU_FD, GARDEN_CPU_FD_ENV, GARDEN_CPU_REPORT_MAX_BYTES, gardenChildCpuReporter, parseGardenChildCpu,
} from "#src/lib/garden-child-cpu.js";
import type { GardenerRuntimeEvent } from "#src/lib/gardener-runtime.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

type Fields = Record<string, unknown>;

function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-garden-cpu-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// The child loads tsx by absolute path, so it can import the reporter's TypeScript source from a scratch cwd.
const tsxLoader = pathToFileURL(join(REPO_ROOT, "node_modules/tsx/dist/esm/index.mjs")).href;
const reporterUrl = pathToFileURL(join(REPO_ROOT, "src/lib/garden-child-cpu.ts")).href;
/** Busy-loops until this process has used `ms` more of CPU, however loaded the host is. */
const burn = (ms: number) => `{ const t0 = process.cpuUsage(); let x = 0; while ((process.cpuUsage(t0).user + process.cpuUsage(t0).system) < ${ms * 1000}) x++; }`;

/** One real pass of the config garden through the real child spawn and off-loop scheduler. */
async function gardenPass(t: TestContext, childSource: string) {
  const root = scratch(t);
  const entry = join(root, "garden.mts");
  writeFileSync(entry, childSource);
  let finish!: (row: Fields) => void;
  const finished = new Promise<Fields>(resolve => { finish = resolve; });
  const events: GardenerRuntimeEvent[] = [];
  const log = (step: string, fields: Fields = {}) => { if (step === GARDEN_PASS_STEP) finish(fields); };
  const spawnPass = childGardenPassSpawn({ entry, execArgv: ["--import", tsxLoader], root, cwd: root,
    env: { ...process.env }, reserve: () => undefined, setPriority: () => {}, ionice: "/bin/true", log });
  const garden = startGardenOffLoop("config", 60_000, { spawnPass, log, observe: event => { events.push(event); } });
  try {
    const row = await finished;
    const event = events.at(-1)!;
    assert.equal(event.passId, row.passId);
    return { row, event };
  } finally {
    garden.stop();
  }
}

/** A child that burns CPU itself and in one waited-for descendant, then reports through the real reporter. */
const reportingChild = (exit: number) => `
import { spawnSync } from "node:child_process";
import { gardenChildCpuReporter } from ${JSON.stringify(reporterUrl)};
const report = gardenChildCpuReporter();
if (process.env.${GARDEN_CPU_FD_ENV} !== undefined) throw new Error("the descriptor variable reached the pass");
const seen = spawnSync(process.execPath, ["-e", ${JSON.stringify(`if (process.env.${GARDEN_CPU_FD_ENV} !== undefined) process.exit(9); ${burn(200)}`)}]);
if (seen.status !== 0) throw new Error("a descendant inherited the descriptor variable: " + seen.status);
${burn(200)}
if (!report()) throw new Error("the report was not written");
process.exitCode = ${exit};
`;

test("W1-T15616 criterion 1: a completed garden pass's lifecycle row carries its child's CPU-seconds", { timeout: 60_000 }, async t => {
  const { row, event } = await gardenPass(t, reportingChild(0));
  assert.equal(event.phase, "completed", String(row.stderr));
  assert.equal(event.reason, "process-completed");
  assert.ok(typeof event.cpuMs === "number" && event.cpuMs >= 150, `the child's own CPU is on the row: ${event.cpuMs}`);
  assert.ok(typeof event.descendantCpuMs === "number" && event.descendantCpuMs >= 150,
    `the waited-for descendant's CPU is on the row: ${event.descendantCpuMs}`);
  // Wall time cannot stand in: the descendant ran before the child's own burn, so cpuMs alone undercounts the pass.
  assert.equal(row.cpuMs, event.cpuMs, "the pass row carries the same figure");
  assert.equal(row.descendantCpuMs, event.descendantCpuMs);
});

test("W1-T15616 criterion 2: a failed pass carries its CPU too, and a child that reports nothing or garbage carries none", { timeout: 60_000 }, async t => {
  const failed = await gardenPass(t, reportingChild(4));
  assert.equal(failed.event.phase, "failed");
  assert.ok(typeof failed.event.cpuMs === "number" && failed.event.cpuMs >= 150);

  const silent = await gardenPass(t, `${burn(50)}\n`);
  assert.equal(silent.event.phase, "completed");
  assert.equal("cpuMs" in silent.event, false, "no report is no figure, not a zero");
  assert.equal("descendantCpuMs" in silent.event, false);
  assert.equal("cpuMs" in silent.row, false);

  for (const garbage of ["not json\n", `${JSON.stringify({ cpuMs: -1, descendantCpuMs: null })}\n`, `${"x".repeat(GARDEN_CPU_REPORT_MAX_BYTES * 4)}\n`]) {
    const { event } = await gardenPass(t, `import { writeSync } from "node:fs"; writeSync(${GARDEN_CPU_FD}, ${JSON.stringify(garbage)});\n`);
    assert.equal(event.phase, "completed", "a bad report never fails the pass");
    assert.equal("cpuMs" in event, false);
  }
});

test("W1-T15616 criterion 3: the reporter takes the descriptor out of the environment and writes nowhere without its pipe", () => {
  const writes: Array<[number, string]> = [];
  const closes: number[] = [];
  const ports = (env: NodeJS.ProcessEnv, isPipe: (fd: number) => boolean = () => true) => ({
    env, isPipe, cpuUsage: () => ({ user: 1_500, system: 500 }), readStat: () => "1 (a) S" + " 0".repeat(12) + " 25 5 0",
    write: (fd: number, text: string) => void writes.push([fd, text]), close: (fd: number) => void closes.push(fd),
  });

  const env: NodeJS.ProcessEnv = { [GARDEN_CPU_FD_ENV]: String(GARDEN_CPU_FD), KEEP: "1" };
  const report = gardenChildCpuReporter(ports(env));
  assert.deepEqual(env, { KEEP: "1" }, "the variable is gone before the pass spawns anything");
  assert.equal(report(), true);
  assert.equal(report(), false, "it reports once");
  assert.deepEqual(writes, [[GARDEN_CPU_FD, `${JSON.stringify({ cpuMs: 2, descendantCpuMs: 300 })}\n`]]);
  assert.deepEqual(closes, [GARDEN_CPU_FD]);

  writes.length = 0;
  assert.equal(gardenChildCpuReporter(ports({}))(), false, "a pass run by hand has no variable and writes nothing");
  assert.equal(gardenChildCpuReporter(ports({ [GARDEN_CPU_FD_ENV]: "7" }))(), false, "only the descriptor the parent opens is trusted");
  assert.equal(gardenChildCpuReporter(ports({ [GARDEN_CPU_FD_ENV]: "3" }, () => false))(), false, "a descriptor that is not a pipe is not written");
  assert.deepEqual(writes, []);
});

test("W1-T15616 criterion 4: an unreadable /proc, a closed pipe and a missing descriptor each leave the pass's report safe", () => {
  const base = { cpuUsage: () => ({ user: 1_000, system: 0 }), close: () => {} };
  const writes: string[] = [];
  const noProc = gardenChildCpuReporter({ ...base, env: { [GARDEN_CPU_FD_ENV]: "3" }, isPipe: () => true,
    readStat: () => { throw new Error("ENOENT: /proc/self/stat"); }, write: (_fd, text) => void writes.push(text) });
  assert.equal(noProc(), true);
  assert.deepEqual(JSON.parse(writes[0]!), { cpuMs: 1, descendantCpuMs: null }, "no /proc is an unmeasured descendant, not a zero");

  const closedPipe = gardenChildCpuReporter({ ...base, env: { [GARDEN_CPU_FD_ENV]: "3" }, isPipe: () => true, readStat: () => "",
    write: () => { throw new Error("EPIPE"); }, close: () => { throw new Error("EBADF"); } });
  assert.equal(closedPipe(), false);

  const noDescriptor = gardenChildCpuReporter({ ...base, env: { [GARDEN_CPU_FD_ENV]: "3" }, readStat: () => "",
    isPipe: () => { throw new Error("EBADF"); }, write: () => assert.fail("nothing to write to") });
  assert.equal(noDescriptor(), false);

  // The real defaults, in this process: a variable naming no pipe is never written to.
  const env: NodeJS.ProcessEnv = { [GARDEN_CPU_FD_ENV]: "3" };
  assert.equal(typeof gardenChildCpuReporter({ env })(), "boolean");
});

test("W1-T15616 criterion 5: the stat and report parsers read only well-formed input", () => {
  const fields = (cutime: string, cstime: string) => ["S", ...Array(12).fill("0"), cutime, cstime, "0"].join(" ");
  assert.equal(descendantCpuMsFromStat(`42 (node) ${fields("7", "3")}`), 100, "ticks are USER_HZ, 100 a second");
  assert.equal(descendantCpuMsFromStat(`42 (a b) c) ${fields("1", "1")}`), 20, "a command name holding spaces and ')' is skipped");
  assert.equal(descendantCpuMsFromStat("no parenthesis"), undefined);
  assert.equal(descendantCpuMsFromStat(`42 (node) ${fields("x", "1")}`), undefined);
  assert.equal(descendantCpuMsFromStat(`42 (node) ${fields("-1", "1")}`), undefined);

  assert.deepEqual(parseGardenChildCpu('{"cpuMs":12.5,"descendantCpuMs":null}'), { cpuMs: 12.5, descendantCpuMs: null });
  for (const bad of ["", "[]", "null", "{", '{"cpuMs":"1","descendantCpuMs":0}', '{"cpuMs":1}', '{"cpuMs":1,"descendantCpuMs":-2}',
    `{"cpuMs":1,"descendantCpuMs":0,"pad":"${"x".repeat(GARDEN_CPU_REPORT_MAX_BYTES)}"}`]) {
    assert.equal(parseGardenChildCpu(bad), undefined, bad.slice(0, 40));
  }
  assert.equal(parseGardenChildCpu('{"cpuMs":1,"descendantCpuMs":0,"extra":true}')?.cpuMs, 1, "extra fields are not forwarded");
  assert.deepEqual(Object.keys(parseGardenChildCpu('{"cpuMs":1,"descendantCpuMs":0,"extra":true}')!), ["cpuMs", "descendantCpuMs"]);
});
