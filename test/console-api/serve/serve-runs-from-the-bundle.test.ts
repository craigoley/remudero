// @census-reads: scripts/build-child-entries.mjs — each fixture slot carries a copy of the real resolver, run as the supervisor runs it.
// W1-T9117 (docs/adr/0008-the-daemon-main-runs-from-the-bundle.md, "Serve"): a serve generation starts from its slot's
// run-task bundle under plain node with source maps on when the slot's own resolver says the bundle is current, and on
// tsx, unchanged and with the reason named, on any doubt. A bundled generation that never reached ready leaves its
// attempt unsettled, so the next generation of that source starts on tsx. These tests drive `generationCommand` and the
// supervisor against fixture slots built by the real recipe; no real serve starts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import { execArgvWithoutTsx } from "#src/lib/child-entry-argv.js";
import type { GenerationMessage } from "#src/lib/serve-generation.js";
import { supervisorEntry } from "#src/lib/serve-supervisor-main.js";
import {
  createServeSupervisor, generationCommand, generationEntryOf, slotGenerationEntry, type GenerationEntry, type GenerationProcess, type PreparedSlot,
  type ServeSupervisorOptions,
} from "#src/lib/serve-supervisor.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const SCRIPT = join(REPO_ROOT, "scripts", "build-child-entries.mjs");
interface BuildModule {
  OUT_DIR: string;
  CHILD_ENTRIES: ReadonlyArray<{ name: string; source: string }>;
  WORKER_ENTRIES: readonly string[];
  MAIN_OFF_NAME: string;
  workerBundleName(module: string): string;
  buildChildEntries(opts: { root: string }): Promise<unknown>;
  readMainAttempt(root: string): { sourceHash: string; settled?: boolean; verb?: string } | null;
  mainEntry(root: string, verb: string): Promise<{ kind: string; reason: string; bundle?: string }>;
}
/** Required, as src/lib/serve-supervisor.ts requires it: one instance of the script per process. */
const build = createRequire(import.meta.url)(SCRIPT) as BuildModule;

/** The fixture main prints what a generation would know of itself: bundled or not, its maps, its argv and node flags. */
const FIXTURE_MAIN = [
  "const facts = { bundled: (globalThis as { __rmd_bundled?: boolean }).__rmd_bundled === true, maps: process.sourceMapsEnabled,",
  "  argv: process.argv.slice(2), execArgv: process.execArgv, stack: String(new Error(\"probe\").stack) };",
  "console.log(JSON.stringify(facts));",
].join("\n");

/** Fixture children run with the coverage session blanked: enrolled, they would name fixture files gone by report time. */
const quietEnv = (): NodeJS.ProcessEnv => ({ ...process.env, NODE_V8_COVERAGE: undefined });
const resolveQuietly = (dir: string): GenerationEntry => slotGenerationEntry(dir, { env: quietEnv() });

/** A slot: every declared entry and worker (trivial modules), the real resolver, and this repo's install (tsx, esbuild). */
function makeSlot(t: TestContext): string {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-bundle-slot-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "package.json"), '{ "name": "fixture", "type": "module" }\n');
  writeFileSync(join(root, "package-lock.json"), '{ "lockfileVersion": 3 }\n');
  for (const source of [...build.CHILD_ENTRIES.map((e) => e.source), ...build.WORKER_ENTRIES]) {
    mkdirSync(dirname(join(root, source)), { recursive: true });
    writeFileSync(join(root, source), source === "src/run-task.ts" ? `${FIXTURE_MAIN}\n` : `export const at = ${JSON.stringify(source)};\n`);
  }
  mkdirSync(join(root, "scripts"));
  copyFileSync(SCRIPT, join(root, "scripts", "build-child-entries.mjs"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"), "dir");
  return root;
}

async function builtSlot(t: TestContext): Promise<string> {
  const root = makeSlot(t);
  await build.buildChildEntries({ root });
  return root;
}

const out = (root: string, file: string): string => join(root, build.OUT_DIR, file);
const loaderOf = (dir: string): string => pathToFileURL(join(dir, "node_modules", "tsx", "dist", "loader.mjs")).href;
/** The tsx command a generation ran with before W1-T9117, byte for byte. */
const tsxCommand = (dir: string, args: string[]) => ({ exec: join(dir, "src", "run-task.ts"), execArgv: ["--expose-gc", "--import", loaderOf(dir)], args, cwd: dir });

test("W1-T9117: a current bundle starts a serve generation from the bundle", async (t) => {
  const slot = await builtSlot(t);
  const args = ["serve", "--port", "4317"];
  const command = generationCommand(args, resolveQuietly)({ dir: slot, sha: "s" });
  assert.equal(command.exec, out(slot, "run-task.mjs"), "the slot's own run-task bundle, not src/run-task.ts");
  assert.deepEqual(command.execArgv.slice(0, 2), ["--expose-gc", "--enable-source-maps"]);
  assert.deepEqual(execArgvWithoutTsx(command.execArgv), command.execArgv, "no tsx loader on the generation's node line");
  assert.equal(command.execArgv.includes(loaderOf(slot)), false);
  assert.deepEqual([command.args, command.cwd], [args, slot]);
  assert.deepEqual(generationEntryOf(command), { kind: "bundle", reason: "source-hash-match", bundle: out(slot, "run-task.mjs") });
  assert.deepEqual(build.readMainAttempt(slot), { ...build.readMainAttempt(slot)!, verb: "serve-generation", settled: false },
    "a bundled start leaves the attempt the next generation reads");

  // Run the fixture main exactly as the generation would start (a fixture, not serve).
  const run = spawnSync(process.execPath, [...command.execArgv, command.exec, ...command.args], { cwd: slot, encoding: "utf8", env: quietEnv() });
  assert.equal(run.status, 0, run.stderr);
  const facts = JSON.parse(run.stdout.trim().split("\n").pop() ?? "{}") as { bundled: boolean; maps: boolean; argv: string[]; execArgv: string[]; stack: string };
  assert.equal(facts.bundled, true, "the generation runs the bundle");
  assert.equal(facts.maps, true, "with source maps on");
  assert.deepEqual(facts.argv, args);
  assert.match(facts.stack, /src[\\/]run-task\.ts:2:/, "a bundled frame is named by its .ts source through the linked map");
  assert.deepEqual(facts.execArgv.slice(-2), ["--import", loaderOf(slot)], "children it starts from .ts sources inherit tsx's loader");
});

test("W1-T9117: any doubt starts a serve generation on tsx and says why", async (t) => {
  const args = ["serve"];
  const commandIn = (dir: string) => generationCommand(args, resolveQuietly)({ dir, sha: "s" });
  const expectTsx = (dir: string, reason: string | RegExp, why: string): void => {
    const command = commandIn(dir);
    assert.deepEqual(command, tsxCommand(dir, args), `${why}: today's tsx command, unchanged`);
    const entry = generationEntryOf(command);
    assert.equal(entry?.kind, "tsx", why);
    if (typeof reason === "string") assert.equal(entry?.reason, reason, why);
    else assert.match(String(entry?.reason), reason, why);
  };

  const bare = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-bundle-bare-`));
  t.after(() => rmSync(bare, { recursive: true, force: true }));
  expectTsx(bare, "resolver-absent", "a slot at a sha from before the resolver");

  const unbuilt = makeSlot(t);
  expectTsx(unbuilt, "no-manifest", "a slot with no build");
  assert.equal(existsSync(out(unbuilt, "manifest.json")), false, "the supervisor never builds a slot; preparing it does");

  const slot = await builtSlot(t);
  const map = out(slot, "run-task.mjs.map");
  const mapBytes = readFileSync(map);
  unlinkSync(map);
  expectTsx(slot, "map-missing", "a bundle without its linked map");
  writeFileSync(map, mapBytes);
  const worker = out(slot, build.workerBundleName(build.WORKER_ENTRIES[0]!));
  const workerBytes = readFileSync(worker);
  unlinkSync(worker);
  expectTsx(slot, `worker-not-bundled: ${build.WORKER_ENTRIES[0]}: bundle-missing`, "a worker that cannot start from a bundle");
  writeFileSync(worker, workerBytes);
  writeFileSync(out(slot, build.MAIN_OFF_NAME), "");
  expectTsx(slot, "switched-off", "the slot's off switch");
  rmSync(out(slot, build.MAIN_OFF_NAME));
  assert.equal(generationEntryOf(commandIn(slot))?.kind, "bundle", "control: the same slot, every doubt removed, starts bundled");

  // A resolver whose answer cannot be trusted.
  const answering = (body: string): string => {
    const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}serve-bundle-resolver-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "scripts"));
    writeFileSync(join(dir, "scripts", "build-child-entries.mjs"), body);
    return dir;
  };
  expectTsx(answering('process.exit(3);\n'), /^resolver-failed: Command failed/, "a resolver that fails");
  expectTsx(answering('process.stdout.write("maybe\\tso\\t\\n");\n'), "resolver-gave-no-answer", "a resolver that answers neither");
  expectTsx(answering('process.stdout.write("tsx\\t\\t\\n");\n'), "resolver-unnamed", "a tsx answer with no reason");
  expectTsx(answering(`process.stdout.write("bundle\\tok\\t${out(slot, "run-task.mjs")}\\n");\n`), "bundle-outside-slot", "another tree's bundle");
  const ghost = answering("");
  writeFileSync(join(ghost, "scripts", "build-child-entries.mjs"), `process.stdout.write("bundle\\tok\\t${out(ghost, "run-task.mjs")}\\n");\n`);
  expectTsx(ghost, "bundle-missing", "a bundle the resolver named that is not there");
  const unnamed = answering("");
  mkdirSync(join(unnamed, build.OUT_DIR), { recursive: true });
  writeFileSync(out(unnamed, "run-task.mjs"), "");
  writeFileSync(join(unnamed, "scripts", "build-child-entries.mjs"), `process.stdout.write("bundle\\t\\t${out(unnamed, "run-task.mjs")}\\n");\n`);
  assert.deepEqual(generationEntryOf(commandIn(unnamed)), { kind: "bundle", reason: "resolver-unnamed", bundle: out(unnamed, "run-task.mjs") });
  assert.equal(generationEntryOf({ exec: "x", execArgv: [], args: [], cwd: "/" }), undefined, "a hand-made command names no entry");

  // The supervisor's own entry: what the launcher named, only when this process really runs that entry.
  const env: NodeJS.ProcessEnv = { RMD_MAIN_ENTRY: "tsx:demoted: x" };
  assert.deepEqual(supervisorEntry(env, { bundled: () => false }), { entry_kind: "tsx", entry_reason: "demoted: x" });
  assert.equal(env.RMD_MAIN_ENTRY, undefined, "no generation inherits the supervisor's choice");
  assert.deepEqual(supervisorEntry({ RMD_MAIN_ENTRY: "bundle:source-hash-match" }, { bundled: () => false }), { entry_kind: "tsx", entry_reason: "launcher-unnamed" });
  assert.deepEqual(supervisorEntry({}), { entry_kind: "tsx", entry_reason: "launcher-unnamed" }, "this test runs on tsx");
  const settled: string[] = [];
  assert.deepEqual(supervisorEntry({ RMD_MAIN_ENTRY: "bundle:" }, { bundled: () => true, ownRoot: "/app", settleOwnEntry: (root) => (settled.push(root), true) }),
    { entry_kind: "bundle", entry_reason: "unnamed", entry_settled: true });
  assert.deepEqual(settled, ["/app"], "a bundled supervisor settles its own attempt");
  assert.deepEqual(supervisorEntry({}, { bundled: () => true, settleOwnEntry: () => { throw new Error("read-only dist"); } }),
    { entry_kind: "bundle", entry_reason: "launcher-unnamed", entry_settled: false, entry_settle_error: "read-only dist" });
  // The image's resolver answers for the supervisor's own bundle, by the same rules.
  const image = await builtSlot(t);
  assert.deepEqual(await build.mainEntry(image, "serve-supervisor"), { kind: "bundle", reason: "source-hash-match", bundle: out(image, "serve-supervisor-main.mjs") });
  assert.deepEqual(await build.mainEntry(image, "serve-supervisor"),
    { kind: "tsx", reason: "demoted: a bundled serve-supervisor boot of this source never reached its start" });
  assert.deepEqual(await build.mainEntry(image, "serve"), { kind: "tsx", reason: "verb-not-bundled" }, "`rmd serve` itself stays on tsx");
});

/** A generation the fake spawn starts: it dies at once, or answers promote and drain as a healthy one does. */
function fakeSpawn(behaviour: () => "dies" | "healthy") {
  const commands: Array<ReturnType<ReturnType<typeof generationCommand>>> = [];
  const shas = new Map<string, string>();
  const spawn: ServeSupervisorOptions["spawn"] = (command, env) => {
    commands.push(command);
    shas.set(env.RMD_SERVE_READY_SOCKET!, command.cwd);
    const onMessage: Array<(m: GenerationMessage) => void> = [];
    const onExit: Array<(c: number | null, s: string | null) => void> = [];
    const mode = behaviour();
    if (mode === "dies") queueMicrotask(() => onExit.forEach((l) => l(1, null)));
    return {
      pid: commands.length,
      send(message) {
        if (message.type === "rmd.promote") queueMicrotask(() => onMessage.forEach((l) => l({ type: "rmd.promoted" })));
        if (message.type === "rmd.shed_workers") queueMicrotask(() => onMessage.forEach((l) => l({ type: "rmd.shed_workers_done", workers: 0 })));
        if (message.type === "rmd.drain") queueMicrotask(() => onExit.forEach((l) => l(0, null)));
      },
      onMessage: (l) => void onMessage.push(l),
      onExit: (l) => void onExit.push(l),
      kill: () => onExit.forEach((l) => l(null, "SIGKILL")),
    } satisfies GenerationProcess;
  };
  return { spawn, commands, shas };
}

type Row = { step: string; extra?: Record<string, unknown> };
function supervisorOn(cold: PreparedSlot, extra: Partial<ServeSupervisorOptions> & Pick<ServeSupervisorOptions, "spawn">) {
  const logs: Row[] = [];
  const exits: number[] = [];
  const supervisor = createServeSupervisor({
    coldSlot: cold,
    prepare: async () => { throw new Error("no handoff in this supervisor"); },
    get: async () => ({ status: 200, body: JSON.stringify({ sha: cold.sha, ready: true, criteria: [] }) }),
    log: (step, fields) => void logs.push({ step, extra: fields }),
    exit: (code) => void exits.push(code),
    sleep: async () => {},
    every: () => () => {},
    freeMemory: () => undefined, rss: () => undefined, peakRss: () => 1_000,
    hostPressure: async () => ({ atMs: Date.now(), memAvailableBytes: 2 ** 40, swapInPagesPerSec: 0, psiSomeAvg10: 0, psiFullAvg10: 0, unread: [] }),
    upgradeThresholds: () => ({ hostReserveBytes: 0, swapInPagesPerSecMax: 256, psiSomeAvg10Max: 10, psiFullAvg10Max: 2, staleMs: 600_000 }),
    socketPathFor: (n) => `/sock/${n}`,
    command: generationCommand(["serve"], resolveQuietly),
    ...extra,
  });
  const rows = (step: string) => logs.filter((l) => l.step === step).map((l) => l.extra ?? {});
  return { supervisor, logs, exits, rows };
}

test("W1-T9117: a bundled generation that never reached ready demotes the next one to tsx", async (t) => {
  const dir = await builtSlot(t);
  const cold = { dir, sha: "sha-1" };

  // 1. A bundled cold generation dies before it ever answers: the supervisor fails its start.
  const dying = fakeSpawn(() => "dies");
  const first = supervisorOn(cold, { spawn: dying.spawn });
  await first.supervisor.start();
  assert.deepEqual(first.exits, [1]);
  assert.deepEqual(first.rows("serve.generation_forked").map((r) => [r.entry_kind, r.entry_reason]), [["bundle", "source-hash-match"]]);
  assert.equal(dying.commands[0]!.exec, out(dir, "run-task.mjs"));
  assert.deepEqual(first.rows("serve.generation_entry_settled"), [], "it never reached ready, so nothing settled it");
  assert.equal(build.readMainAttempt(dir)?.settled, false);

  // 2. The next generation of that source, under the restarted supervisor, starts on tsx and says why.
  const healthy = fakeSpawn(() => "healthy");
  const second = supervisorOn(cold, { spawn: healthy.spawn });
  await second.supervisor.start();
  assert.deepEqual(second.exits, []);
  assert.deepEqual(second.rows("serve.generation_forked").map((r) => [r.entry_kind, r.entry_reason]),
    [["tsx", "demoted: a bundled serve-generation boot of this source never reached ready"]]);
  assert.deepEqual(healthy.commands[0], tsxCommand(dir, ["serve"]), "today's tsx command");
  assert.deepEqual(second.rows("serve.generation_entry_settled"), [], "a tsx generation settles nothing");
  await second.supervisor.shutdown("test");

  // 3. Ready settles it: a bundled generation that reaches ready keeps the next one of its source bundled.
  const fresh = await builtSlot(t);
  const third = supervisorOn({ dir: fresh, sha: "sha-1" }, { spawn: fakeSpawn(() => "healthy").spawn });
  await third.supervisor.start();
  assert.deepEqual(third.rows("serve.generation_forked").map((r) => r.entry_kind), ["bundle"]);
  assert.deepEqual(third.rows("serve.generation_entry_settled"), [{ generation: 1, sha: "sha-1", dir: fresh, settled: true }]);
  assert.equal(build.readMainAttempt(fresh)?.settled, true);
  assert.deepEqual(generationEntryOf(generationCommand(["serve"], resolveQuietly)({ dir: fresh, sha: "sha-1" })),
    { kind: "bundle", reason: "source-hash-match", bundle: out(fresh, "run-task.mjs") });
  await third.supervisor.shutdown("test");

  // 4. An earlier ready does not cover a later start: the same slot restarts bundled, dies before ready, and the next is tsx.
  const again = await builtSlot(t);
  const slot = { dir: again, sha: "sha-1" };
  const entries = (s: ReturnType<typeof supervisorOn>) => s.rows("serve.generation_forked").map((r) => [r.entry_kind, r.entry_reason]);
  const ready = supervisorOn(slot, { spawn: fakeSpawn(() => "healthy").spawn });
  await ready.supervisor.start();
  await ready.supervisor.shutdown("test");
  assert.equal(build.readMainAttempt(again)?.settled, true, "control: the first generation reached ready");
  const restarted = supervisorOn(slot, { spawn: fakeSpawn(() => "dies").spawn });
  await restarted.supervisor.start();
  assert.deepEqual([entries(restarted), restarted.exits], [[["bundle", "source-hash-match"]], [1]]);
  assert.equal(build.readMainAttempt(again)?.settled, false, "the restart armed the attempt again");
  const after = supervisorOn(slot, { spawn: fakeSpawn(() => "healthy").spawn });
  await after.supervisor.start();
  assert.deepEqual(entries(after), [["tsx", "demoted: a bundled serve-generation boot of this source never reached ready"]]);
  await after.supervisor.shutdown("test");
});

test("W1-T9117: every ready a bundled generation reaches settles its slot once, and a failed settle is named", async () => {
  const bundled = (dir: string): GenerationEntry => ({ kind: "bundle", reason: "fixture", bundle: join(dir, "dist", "child-entries", "run-task.mjs") });
  const settled: string[] = [];
  let readyAsks = 0;
  let sha = 1;
  const slots = new Map<string, string>();
  const spawn = fakeSpawn(() => "healthy");
  const s = supervisorOn({ dir: "/cold", sha: "sha-1" }, {
    spawn: (command, env) => (slots.set(env.RMD_SERVE_READY_SOCKET!, `sha-${command.cwd === "/cold" ? 1 : sha}`), spawn.spawn!(command, env)),
    prepare: async () => ({ dir: "/slot-a", sha: `sha-${++sha}` }),
    // The cold generation's gate is unmet at first (a degraded cold start), then met.
    get: async (socketPath, path) => {
      if (path === "/v1/version") return { status: 200, body: JSON.stringify({ sha: slots.get(socketPath) }) };
      if (path === "/v1/ready" && socketPath === "/sock/1" && ++readyAsks === 1) return { status: 503, body: JSON.stringify({ ready: false, criteria: [{ name: "read_model_warm", ok: false }] }) };
      return { status: 200, body: JSON.stringify({ ready: true, criteria: [] }) };
    },
    command: generationCommand(["serve"], bundled),
    settleEntry: (dir) => (settled.push(dir), true),
  });
  await s.supervisor.start();
  for (let i = 0; i < 50 && s.rows("serve.cold_start_ready").length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.equal(s.rows("serve.cold_start_degraded").length, 1, "control: the cold start was degraded first");
  assert.deepEqual(settled, ["/cold"], "a degraded cold generation settles when its gate is met");
  await s.supervisor.requestHandoff();
  assert.equal(s.supervisor.activeSha(), "sha-2", "the handoff completed");
  assert.deepEqual(settled, ["/cold", "/slot-a"], "a standby settles when it passes readiness");
  await s.supervisor.shutdown("test");

  const failing = supervisorOn({ dir: "/cold", sha: "sha-1" }, {
    spawn: fakeSpawn(() => "healthy").spawn,
    command: generationCommand(["serve"], bundled),
    settleEntry: () => { throw new Error("EROFS: read-only file system"); },
  });
  await failing.supervisor.start();
  assert.deepEqual(failing.rows("serve.generation_entry_settled"), [{ generation: 1, sha: "sha-1", dir: "/cold", settled: false, error: "EROFS: read-only file system" }]);
  await failing.supervisor.shutdown("test");
});
