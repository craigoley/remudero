// @census-reads: scripts/build-child-entries.mjs — the test slot runs its own copy of the real resolver.
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { CHILD_ENTRY_SPAWNED_STEP, execArgvWithoutTsx } from "#src/lib/child-entry-argv.js";
import type { GenerationMessage } from "#src/lib/serve-generation.js";
import { clusterSpawn, createServeSupervisor, generationCommand, type GenerationEntry, type ServeSupervisorOptions } from "#src/lib/serve-supervisor.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const build = createRequire(import.meta.url)("#scripts/build-child-entries.mjs") as {
  CHILD_ENTRIES: readonly { source: string }[];
  WORKER_ENTRIES: readonly string[];
  buildChildEntries(opts: { root: string }): Promise<unknown>;
};
const args = ["serve", "--host", "127.0.0.1", "--port", "4317"];
const bundleAt = (dir: string) => join(dir, "dist", "child-entries", "run-task.mjs");
const tsxCommand = (dir: string) => ({
  exec: join(dir, "src", "run-task.ts"),
  execArgv: ["--expose-gc", "--import", pathToFileURL(join(dir, "node_modules", "tsx", "dist", "loader.mjs")).href],
  args,
  cwd: dir,
});

async function buildSlot(t: TestContext) {
  const fixture = ownedFixtureDir(t, "serve-entry");
  const { dir } = fixture;
  writeFileSync(join(dir, "package.json"), '{"type":"module"}\n');
  for (const source of [...build.CHILD_ENTRIES.map((entry) => entry.source), ...build.WORKER_ENTRIES]) {
    const path = join(dir, source);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "export {};\n");
  }
  writeFileSync(join(dir, "src", "run-task.ts"), `
    const bundled: boolean = globalThis.__rmd_bundled === true;
    process.on("message", (message) => {
      if (message.type === "rmd.promote") process.send({
        type: "rmd.promoted", bundled, argv: process.argv.slice(2), cwd: process.cwd(), gc: typeof globalThis.gc,
      });
      if (message.type === "rmd.drain") process.exit(0);
    });
  `);
  mkdirSync(join(dir, "scripts"));
  copyFileSync(join(REPO_ROOT, "scripts", "build-child-entries.mjs"), join(dir, "scripts", "build-child-entries.mjs"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"), "dir");
  await build.buildChildEntries({ root: dir });
  return fixture;
}

function observeGeneration(dir: string, spawn: NonNullable<ServeSupervisorOptions["spawn"]>, options: Partial<ServeSupervisorOptions> = {}) {
  const rows: unknown[] = [];
  const supervisor = createServeSupervisor({
    coldSlot: { dir, sha: "current" },
    prepare: async () => { throw new Error("unexpected handoff"); },
    serveArgs: args,
    spawn,
    log: (step, fields) => { if (step === CHILD_ENTRY_SPAWNED_STEP) rows.push(fields); },
    get: async () => ({ status: 200, body: JSON.stringify({ sha: "current", ready: true }) }),
    exit: (code) => assert.equal(code, 0, "supervisor exit code"),
    ...options,
  });
  return { supervisor, rows };
}

const launchRow = (kind: "bundle" | "tsx", reason: string) => ({
  name: "run-task", verb: "serve", kind, reason, hash: { computed: 0, reused: 0, bytes_read: 0, ms: 0 },
});

test("W1-T13986 criterion 1: a current slot bundle runs in the cluster generation without the tsx loader", async (t) => {
  const fixture = await buildSlot(t);
  const { dir } = fixture;
  const commands: ReturnType<ReturnType<typeof generationCommand>>[] = [];
  const promoted: unknown[] = [];
  const { supervisor, rows } = observeGeneration(dir, (command, env) => {
    commands.push(command);
    const proc = clusterSpawn(command, { ...env, NODE_V8_COVERAGE: "" });
    proc.onMessage((message) => { if (message.type === "rmd.promoted") promoted.push(message); });
    fixture.until(new Promise<void>((resolve) => proc.onExit(() => resolve())));
    return proc;
  });
  try {
    await supervisor.start();
    assert.equal(commands.length, 1);
    const [command] = commands;
    assert.equal(command!.exec, bundleAt(dir));
    assert.equal(command!.execArgv[0], "--expose-gc");
    assert.deepEqual(execArgvWithoutTsx(command!.execArgv), command!.execArgv);
    assert.deepEqual(promoted, [{ type: "rmd.promoted", bundled: true, argv: args, cwd: realpathSync(dir), gc: "function" }]);
    assert.deepEqual(rows, [launchRow("bundle", "source-hash-match")]);
  } finally {
    await supervisor.shutdown("test");
  }
});

const ackGeneration = (command: ReturnType<ReturnType<typeof generationCommand>>, commands: unknown[]) => {
  commands.push(command);
  const messages: Array<(message: GenerationMessage) => void> = [];
  const exits: Array<(code: number | null, signal: string | null) => void> = [];
  return {
    pid: undefined,
    send: (message: GenerationMessage) => {
      if (message.type === "rmd.promote") for (const send of messages) send({ type: "rmd.promoted" });
      if (message.type === "rmd.drain") for (const exit of exits) exit(0, null);
    },
    onMessage: (listener: (message: GenerationMessage) => void) => void messages.push(listener),
    onExit: (listener: (code: number | null, signal: string | null) => void) => void exits.push(listener),
    kill: (signal: string) => { for (const exit of exits) exit(null, signal); },
  };
};

test("W1-T13986 criterion 2: missing, stale and unjudged entries fork through the slot's tsx with one reason row", async (t) => {
  const { dir } = ownedFixtureDir(t, "serve-entry-fallback");
  const cases: Array<{ reason: string; judge: () => GenerationEntry }> = [
    { reason: "bundle-missing", judge: () => ({ kind: "tsx", reason: "bundle-missing" }) },
    { reason: "source-changed", judge: () => ({ kind: "tsx", reason: "source-changed" }) },
    { reason: "currency-check-unavailable: cannot read tree", judge: () => { throw new Error("cannot read tree"); } },
  ];
  for (const { reason, judge } of cases) {
    const commands: unknown[] = [];
    const { supervisor, rows } = observeGeneration(dir, (command) => ackGeneration(command, commands), { command: generationCommand(args, judge) });
    try {
      await supervisor.start();
      assert.deepEqual(commands, [tsxCommand(dir)], reason);
      assert.deepEqual(rows, [launchRow("tsx", reason)]);
    } finally {
      await supervisor.shutdown("test");
    }
  }
});

test("W1-T13986 criterion 3: the entry choice preserves slot launch inputs, readiness probes and boot spacing", async (t) => {
  const { dir } = ownedFixtureDir(t, "serve-entry-contract");
  const getPaths: string[] = [];
  const commands: ReturnType<ReturnType<typeof generationCommand>>[] = [];
  const { supervisor, rows } = observeGeneration(dir, (command) => ackGeneration(command, commands), {
    command: generationCommand(args, (slot) => ({ kind: "bundle", reason: "source-hash-match", bundle: bundleAt(slot) })),
    settleEntry: () => true,
    spacingBaseMs: 60_000,
    spaceFromBoot: true,
    get: async (_socket, path) => {
      getPaths.push(path);
      return { status: 200, body: JSON.stringify({ sha: "current", ready: true }) };
    },
  });
  try {
    await supervisor.start();
    assert.deepEqual(getPaths, ["/v1/ready?bodies=0", "/v1/ready", "/v1/version", "/v1/status", "/v1/views/versions"]);
    await supervisor.requestHandoff();
    assert.equal(supervisor.activeSha(), "current");
    assert.equal(commands.length, 1, "spacing holds the first handoff");
    assert.deepEqual([commands[0]?.args, commands[0]?.cwd, commands[0]?.execArgv[0]], [args, dir, "--expose-gc"]);
    assert.deepEqual(rows, [launchRow("bundle", "source-hash-match")]);
  } finally {
    await supervisor.shutdown("test");
  }
});
