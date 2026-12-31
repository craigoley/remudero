import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { applyDaemonMemoryPolicy, childHeapPolicyArgs, DEFAULT_DAEMON_MEMORY_POLICY } from "#src/lib/daemon-memory-policy.js";
import { preopenGateLaunch, type GateLog } from "#src/lib/preopen-gate.js";
import { startRunChildProbe } from "#src/lib/run-child.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const flag = "--heap-growing-percent=37";
const build = createRequire(import.meta.url)(join(REPO_ROOT, "scripts/build-child-entries.mjs")) as {
  buildChildEntries(opts: { root: string; entries: { name: string; source: string }[] }): Promise<unknown>;
};
function scratch(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-t10276-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
async function gateTree(t: TestContext): Promise<string> {
  const root = scratch(t);
  mkdirSync(join(root, "src"));
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  writeFileSync(join(root, "package-lock.json"), '{"lockfileVersion":3}');
  writeFileSync(join(root, "src/run-task.ts"), "console.log(JSON.stringify({flags:process.execArgv,args:process.argv.slice(2)}));");
  await build.buildChildEntries({ root, entries: [{ name: "run-task", source: "src/run-task.ts" }] });
  return root;
}
function policy(): void {
  applyDaemonMemoryPolicy({ ...DEFAULT_DAEMON_MEMORY_POLICY, heapGrowingPercent: 37 }, { setFlags: () => {}, env: {} });
}

test("W1-T10276: the pre-open gate child starts under the heap growth percent", async (t) => {
  policy();
  const root = await gateTree(t);
  const rows: Record<string, unknown>[] = [];
  const command = preopenGateLaunch(root, (step, extra) => { if (step === "child_entry.spawned") rows.push(extra!); }, "/unused/rmd", root);
  assert.equal(command.file, process.execPath);
  assert.equal(command.args[0], flag);
  assert.deepEqual(rows[0]!.node_args, [flag]);
  const child = spawnSync(command.file, command.args, { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { flags: [flag], args: ["preflight", "--fast", "--repo-root", root] });
});

test("W1-T10276: the shadow-probe child starts under the heap growth percent", async (t) => {
  policy();
  const root = scratch(t);
  const state = join(root, "state");
  const engine = join(state, "engines", "a".repeat(64));
  const sha = "b".repeat(40);
  mkdirSync(engine, { recursive: true });
  writeFileSync(join(engine, "engine.json"), JSON.stringify({ sha, sourceHash: "a".repeat(64), builtAt: Date.now() }));
  const observed = join(root, "flags.json");
  let args: readonly string[] = [];
  const rows: Record<string, unknown>[] = [];
  const outcome = await startRunChildProbe({
    taskId: "W1-T10276", stateRoot: state, repoDir: root, root,
    plan: Promise.resolve({ plan: { tasks: [] } }), options: {},
    log: (step, extra) => { if (step === "run_child.shadow") rows.push(extra!); },
  }, {
    readMode: () => "shadow", mainSha: async () => sha, engine: { isCurrent: () => true },
    launch: () => ({ kind: "bundle", reason: "test", cwd: root, engineRoot: engine,
      argv: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(observed)},JSON.stringify(process.execArgv));`, "--"] }),
    spawn: (command, argv, options) => { args = argv; return spawn(command, [...argv], { cwd: options.cwd, stdio: ["ignore", "ignore", "pipe"] }); },
    ledger: { location: () => ({ dir: join(root, "memory"), scope: "local" }), instance: () => ({ name: "test", hostUnique: false }), root },
    store: { location: () => ({ dir: join(root, "memory") }), root },
  });
  assert.ok(outcome.started);
  assert.equal(args[0], flag);
  assert.ok(JSON.parse(readFileSync(observed, "utf8")).includes(flag));
  assert.deepEqual(rows[0]!.node_args, [flag]);
});

test("W1-T10276: a run child passes its own heap growth flag to the gate it spawns", async (t) => {
  const root = await gateTree(t);
  const source = `
    import { preopenGateLaunch } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/preopen-gate.ts")).href)};
    import { childHeapPolicyArgs } from ${JSON.stringify(pathToFileURL(join(REPO_ROOT, "src/lib/daemon-memory-policy.ts")).href)};
    import { spawnSync } from 'node:child_process';
    const rows = [];
    const command = preopenGateLaunch(${JSON.stringify(root)}, (step, row) => { if (step === 'child_entry.spawned') rows.push(row); }, '/unused/rmd', ${JSON.stringify(root)});
    const gate = spawnSync(command.file, command.args, {encoding:'utf8'});
    if (gate.status !== 0) throw new Error(gate.stderr);
    console.log(JSON.stringify({ inherited: childHeapPolicyArgs(), rows, gate: JSON.parse(gate.stdout) }));
  `;
  const child = spawnSync(process.execPath, [flag, "--import", "tsx", "--input-type=module", "-e", source], {
    cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" },
  });
  assert.equal(child.status, 0, child.stderr);
  const seen = JSON.parse(child.stdout);
  assert.deepEqual(seen.inherited, [flag]);
  assert.deepEqual(seen.rows[0].node_args, [flag]);
  assert.deepEqual(seen.gate.flags, [flag]);
});

test("W1-T10276: a tsx-launched gate records why it carries no heap flag", (t) => {
  policy();
  assert.deepEqual(childHeapPolicyArgs(), [flag]);
  const root = scratch(t);
  const rows: Record<string, unknown>[] = [];
  const log: GateLog = (step, extra) => { if (step === "child_entry.spawned") rows.push(extra!); };
  const command = preopenGateLaunch(root, log, "/h/bin/rmd", root);
  assert.deepEqual(command, { file: "/h/bin/rmd", args: ["preflight", "--fast", "--repo-root", root] });
  assert.deepEqual(rows[0]!.node_args, []);
  assert.equal(rows[0]!.node_args_unavailable, "tsx launcher");
});
