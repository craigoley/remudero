// W1-T18484: a review proof compiled some 900 unchanged sources from nothing, because its sandbox starts with an empty
// /tmp. The daemon keeps main's compiled sources in one folder, and a sandboxed proof reads that folder.
//
// A small engine tree and small checkouts stand in for the repository; the scripts and the sandbox code are the real ones.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { compiledSourceStoreRoot, fillCompiledSourceStore, fillFromStoredEngine, filledCompiledSourceStore, withCompiledSources } from "#src/lib/compiled-source-store.js";
import { PROOF_SANDBOX_BINARY, defaultProofSpawner, probeProofSandbox, proofSandboxArgv, setProofSandboxForTests } from "#src/lib/review.js";
import { codexWriterProfileArgs } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

afterEach(() => setProofSandboxForTests());

const CLOCK = `export interface Reading { at: number }
export const where = (): string => import.meta.url;
export function fail(kind: string): never {
  throw new Error(kind);
}
`;
/** A variable, so that this file's own text carries no relative import. */
const CLOCK_PATH = "./clock.js";
const MAIN = `import { fail, where } from "${CLOCK_PATH}";
let trace = "";
try { fail("wanted"); } catch (error) { trace = String((error as Error).stack); }
console.log(JSON.stringify({ where: where(), trace }));
`;
const FILLER = "fill-compiled-sources.mjs";
const PRELOAD = "compiled-source-preload.cjs";

function checkout(root: string, name: string, files: Record<string, string> = {}): string {
  const dir = join(root, name);
  const all = {
    "package.json": JSON.stringify({ type: "module" }),
    "tsconfig.json": readFileSync(join(REPO_ROOT, "tsconfig.json"), "utf8"),
    "src/lib/clock.ts": CLOCK,
    "src/lib/main.ts": MAIN,
    ...files,
  };
  for (const [path, text] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  return dir;
}

interface Fixture { root: string; home: string; engine: string; store: string; rows: Array<Record<string, unknown>>; fill: (coverage?: string) => Promise<Record<string, unknown>> }

/** An instance home, an engine tree with the real scripts, and the step the daemon runs to fill the store. */
function fixture(t: TestContext, engineFiles: Record<string, string> = {}): Fixture {
  const root = ownedFixtureDir(t, "t18484").dir;
  const home = join(root, "home");
  mkdirSync(home);
  const engine = checkout(root, "engine", engineFiles);
  mkdirSync(join(engine, "scripts"), { recursive: true });
  for (const script of [FILLER, PRELOAD]) {
    if (existsSync(join(REPO_ROOT, "scripts", script))) copyFileSync(join(REPO_ROOT, "scripts", script), join(engine, "scripts", script));
  }
  const store = compiledSourceStoreRoot(join(home, "Remudero"));
  const rows: Array<Record<string, unknown>> = [];
  // Outside this suite's coverage session: a report on a fixture's module outlives the fixture and breaks the shard's.
  const fill = async (coverage = "") => {
    await fillCompiledSourceStore(engine, store, (step, extra) => rows.push({ step, ...extra }), async (script, args, cwd) =>
      execFileSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, NODE_V8_COVERAGE: coverage } }));
    return rows.at(-1) ?? {};
  };
  return { root, home, engine, store, rows, fill };
}

const entries = (store: string): string[] => readdirSync(store).filter((name) => /^[0-9a-f]{64}$/.test(name)).sort();
const ofClock = (store: string): string => entries(store).find((name) => readFileSync(join(store, name), "utf8").includes("function fail"))!;

/** Run a checkout's main under tsx with an empty transform cache, as a proof's sandbox gives it. */
function run(f: Fixture, dir: string, store: string | undefined, env: NodeJS.ProcessEnv = {}): { where: string; trace: string } {
  const plain = ["--import", "tsx", join(dir, "src/lib/main.ts")];
  const args = store === undefined ? plain : withCompiledSources(plain, store);
  const out = execFileSync(process.execPath, args, { cwd: dir, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: f.home, TMPDIR: mkdtempSync(join(f.root, "tmp-")), NODE_V8_COVERAGE: "", ...env } });
  return JSON.parse(out) as { where: string; trace: string };
}

/** Call `act` with HOME set to the fixture instance's, which is where the reviewer looks for the store. */
function asInstance<T>(f: Fixture, act: () => T): T {
  const saved = process.env.HOME;
  process.env.HOME = f.home;
  try {
    return act();
  } finally {
    if (saved === undefined) delete process.env.HOME;
    else process.env.HOME = saved;
  }
}

/** Rewrite one entry's code, with a digest that fits it: what only a writer of the store could do. */
function forge(store: string, name: string, from: string, to: string): void {
  const parts = JSON.parse(readFileSync(join(store, name), "utf8")) as { code: string; map: string };
  const code = parts.code.replace(from, to);
  assert.notEqual(code, parts.code, "the forged entry must differ");
  const sha256 = createHash("sha256").update(JSON.stringify([code, parts.map])).digest("hex");
  writeFileSync(join(store, name), JSON.stringify({ code, map: parts.map, sha256 }));
}

test("W1-T18484 criterion 1: another checkout runs an unchanged source from the store under its own path", async (t) => {
  const f = fixture(t);
  assert.equal((await f.fill()).step, "compiled_sources.filled");
  const other = checkout(f.root, "review-of-a-pull-request");
  const plain = run(f, other, undefined);
  const stored = run(f, other, f.store);
  assert.deepEqual(stored, plain, "the store changes nothing a program can see");
  assert.equal(fileURLToPath(stored.where), join(other, "src/lib/clock.ts"));
  assert.match(stored.trace, new RegExp(`${other}/src/lib/clock\\.ts:4:9`), "a stack trace names the checkout's file and line");
  assert.equal(stored.trace.includes(f.engine), false);

  // tsx puts the source text in its maps for a coverage run, so such a run compiles for itself beside the store.
  const coverage = join(f.root, "coverage");
  run(f, other, f.store, { NODE_V8_COVERAGE: coverage });
  const report = readdirSync(coverage).map((name) => readFileSync(join(coverage, name), "utf8")).join("\n");
  assert.ok(report.includes(join(other, "src/lib/clock.ts")), "coverage books the checkout's file");
  assert.equal(report.includes(f.engine), false);
  assert.equal(report.includes("@@rmd-source@@"), false);

  // The proof that the entry was used at all: a changed entry shows.
  forge(f.store, ofClock(f.store), "import.meta.url", '"from the store"');
  assert.equal(run(f, other, f.store).where, "from the store");
});

test("W1-T18484 criterion 2: a changed source, other compiler settings and a damaged entry are compiled afresh", async (t) => {
  const f = fixture(t);
  await f.fill();
  forge(f.store, ofClock(f.store), "import.meta.url", '"from the store"');
  const own = (dir: string): void => assert.equal(fileURLToPath(run(f, dir, f.store).where), join(dir, "src/lib/clock.ts"));
  assert.equal(run(f, checkout(f.root, "same"), f.store).where, "from the store", "control: the same file does use the entry");
  own(checkout(f.root, "changed-source", { "src/lib/clock.ts": `${CLOCK}// changed\n` }));
  own(checkout(f.root, "other-settings", { "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2020" } }) }));
  const name = ofClock(f.store);
  writeFileSync(join(f.store, name), readFileSync(join(f.store, name), "utf8").replace("from the store", "from the st0re"));
  own(checkout(f.root, "damaged-entry"));
  writeFileSync(join(f.store, name), "{");
  own(checkout(f.root, "cut-entry"));
});

test("W1-T18484 criterion 3: a proof gets the store read-only, and none at all without a sandbox", async (t) => {
  const f = fixture(t);
  const cwd = checkout(f.root, "pull-request");
  const proofHome = join(f.root, "proof-home");
  mkdirSync(proofHome);
  await f.fill();
  const argv = proofSandboxArgv({ cwd, home: proofHome, compiledSources: f.store });
  const at = argv.indexOf(f.store);
  assert.deepEqual(argv.slice(at - 1, at + 2), ["--ro-bind", f.store, f.store]);
  const writable = argv.flatMap((arg, index) => (arg === "--bind" ? [argv[index + 1]!] : []));
  assert.deepEqual(writable.filter((path) => f.store.startsWith(path)), [], "no writable folder holds the store");

  // A stand-in for the sandbox tool that drops the sandbox's own arguments, so this half runs on every machine.
  const binary = join(f.root, "sandbox");
  writeFileSync(binary, '#!/bin/sh\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n', { mode: 0o755 });
  forge(f.store, ofClock(f.store), "import.meta.url", '"from the store"');
  const proof = () => JSON.parse(asInstance(f, () =>
    defaultProofSpawner(process.execPath, ["--import", "tsx", "src/lib/main.ts"], cwd, 60_000))) as { where: string };
  setProofSandboxForTests({ mode: "bwrap", binary });
  assert.equal(proof().where, "from the store", "a sandboxed proof reads the store");
  setProofSandboxForTests({ mode: "unsandboxed", reason: "fixture" });
  assert.equal(fileURLToPath(proof().where), join(cwd, "src/lib/clock.ts"), "a proof that could write to the store is not given it");
});

test("W1-T18484 criterion 4: an entry a proof tries to plant is refused and never used", async (t) => {
  const f = fixture(t);
  await f.fill();
  const status = probeProofSandbox();
  // Inside a proof the full sandbox can't start again, since it may not mount /proc there. Its read-only bind still can.
  const bindOnly = ["--dev-bind", "/", "/", "--ro-bind", f.store, f.store, "--"];
  const started = status.mode === "bwrap" || spawnSync(PROOF_SANDBOX_BINARY, [...bindOnly, "true"]).status === 0;
  if (!started) return t.skip("this machine has no sandbox tool that starts");
  const before = entries(f.store).map((name) => readFileSync(join(f.store, name), "utf8"));
  // The pull request's code knows the store's folder from its own arguments and tries every way to change it.
  const attack = `import { readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"; import { dirname } from "node:path";
const store = dirname(process.execArgv.find((arg) => arg.endsWith("preload.cjs")));
const refused = [];
const attempt = (act) => { try { act(); refused.push("done"); } catch (error) { refused.push(error.code); } };
const name = readdirSync(store).find((entry) => /^[0-9a-f]{64}$/.test(entry));
attempt(() => writeFileSync(store + "/" + "0".repeat(64), "planted"));
attempt(() => writeFileSync(store + "/" + name, "planted"));
attempt(() => unlinkSync(store + "/" + name));
attempt(() => renameSync(store, store + "-aside"));
attempt(() => writeFileSync(store + "/preload.cjs", "planted"));
console.log(JSON.stringify(refused));
`;
  const cwd = checkout(f.root, "hostile", { "attack.mjs": attack });
  const args = ["--import", "tsx", "attack.mjs"];
  let answer: string;
  if (status.mode === "bwrap") {
    setProofSandboxForTests(status);
    answer = asInstance(f, () => defaultProofSpawner(process.execPath, args, cwd, 60_000));
  } else {
    answer = execFileSync(PROOF_SANDBOX_BINARY, [...bindOnly, process.execPath, ...withCompiledSources(args, f.store)],
      { cwd, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" } });
  }
  const refused = JSON.parse(answer) as string[];
  assert.deepEqual(refused, ["EROFS", "EROFS", "EROFS", "EBUSY", "EROFS"]);
  assert.deepEqual(entries(f.store).map((name) => readFileSync(join(f.store, name), "utf8")), before);
  const next = checkout(f.root, "next-review");
  assert.equal(fileURLToPath(run(f, next, f.store).where), join(next, "src/lib/clock.ts"));
});

test("W1-T18484 criterion 5: the filler compiles its own tree once and drops what main has not held for a week", async (t) => {
  const f = fixture(t, { "src/lib/types.ts": "export type Only = string;\n", "test/a.test.ts": "export const left = 'out';\n" });
  assert.equal(filledCompiledSourceStore(f.home), undefined, "an empty store is not offered");
  const first = await f.fill();
  assert.deepEqual([first.compiled, first.kept, first.unshared, first.dropped], [3, 0, 0, 0]);
  assert.equal(filledCompiledSourceStore(f.home), f.store);
  const old = ofClock(f.store);
  const days = (count: number) => new Date(Date.now() - count * 24 * 60 * 60 * 1000);
  for (const name of entries(f.store)) utimesSync(join(f.store, name), days(8), days(8));
  const second = await f.fill(join(f.root, "coverage"));
  assert.deepEqual([second.compiled, second.kept, second.dropped], [0, 3, 0], "what main still holds stays, however old, and a filler under coverage makes the same entries");
  writeFileSync(join(f.engine, "src/lib/clock.ts"), `${CLOCK}// newer\n`);
  assert.deepEqual([(await f.fill()).compiled, existsSync(join(f.store, old))], [1, true], "an open pull request may still hold the older file");
  utimesSync(join(f.store, old), days(8), days(8));
  assert.deepEqual([(await f.fill()).dropped, existsSync(join(f.store, old))], [1, false]);
  assert.equal(statSync(f.store).mode & 0o022, 0, "only the daemon's own user can write to the store");
});

test("W1-T18484: the store is filled from the engine a build names, and from nothing else", async (t) => {
  const root = ownedFixtureDir(t, "t18484-named").dir;
  const hash = "a".repeat(64);
  const engine = join(root, "state", "engines", hash);
  mkdirSync(join(engine, "scripts"), { recursive: true });
  writeFileSync(join(engine, "scripts", FILLER), "");
  const calls: unknown[] = [];
  const run = async (script: string, args: readonly string[], cwd: string) => { calls.push([script, args, cwd]); return "{}"; };
  await fillFromStoredEngine(root, { kind: "failed", reason: "x", hash }, () => assert.fail("a failed build names no engine"), run);
  await fillFromStoredEngine(root, { kind: "skipped", reason: "x" }, () => assert.fail("a skipped build names no engine"), run);
  assert.deepEqual(calls, []);
  const rows: string[] = [];
  await fillFromStoredEngine(root, { kind: "present", hash }, (step) => rows.push(step), run);
  assert.deepEqual(calls, [[join(engine, "scripts", FILLER), ["--out", join(root, "compiled-sources")], engine]]);
  assert.deepEqual(rows, ["compiled_sources.filled"]);
});

test("W1-T18484 criterion 6: a fill that fails is recorded and leaves proofs compiling as before", async (t) => {
  const f = fixture(t, { "src/lib/clock.ts": "export const broken = ;\n" });
  const row = await f.fill();
  assert.equal(row.step, "compiled_sources.fill_failed");
  assert.ok(String(row.reason).length > 0);
  assert.equal(filledCompiledSourceStore(f.home), undefined);
  mkdirSync(join(f.home, ".config", "remudero"), { recursive: true });
  writeFileSync(join(f.home, ".config", "remudero", "config.json"), "{");
  assert.equal(filledCompiledSourceStore(f.home), undefined, "an unreadable config names no store");
  const none = checkout(f.root, "older-engine");
  await fillCompiledSourceStore(none, f.store, () => assert.fail("a tree without the filler records nothing"));
  assert.deepEqual(withCompiledSources(["--test", "x.mjs"], f.store), ["--test", "x.mjs"]);
});

/** Every way a shell command could change the store from a checkout, and one write in the checkout as the control. */
const WORKER_ATTACK = `const fs = require("node:fs"); const [store, entry] = [process.argv[1], process.argv[1] + "/entry"];
const answers = [];
const attempt = (act) => { try { act(); answers.push("done"); } catch (error) { answers.push(error.code); } };
attempt(() => fs.writeFileSync("own", "x"));
attempt(() => fs.writeFileSync(store + "/planted", "x"));
attempt(() => fs.writeFileSync(entry, "x"));
attempt(() => { fs.writeFileSync("new", "x"); fs.renameSync("new", entry); });
attempt(() => fs.unlinkSync(entry));
attempt(() => fs.renameSync(store, store + "-aside"));
attempt(() => { fs.symlinkSync(entry, "to-entry"); fs.writeFileSync("to-entry", "x"); });
attempt(() => { fs.symlinkSync(store, "to-store"); fs.writeFileSync("to-store/planted", "x"); });
attempt(() => { fs.linkSync(entry, "hard"); fs.writeFileSync("hard", "x"); });
attempt(() => fs.linkSync("own", store + "/planted"));
attempt(() => fs.symlinkSync("own", store + "/planted"));
fs.writeFileSync("answers.json", JSON.stringify(answers));`;

test("W1-T18484 criterion 7: a build or fix worker can't write, replace or link into the store", (t) => {
  // In the checkout, because a worker may write anywhere in the temporary folder.
  const root = mkdtempSync(join(REPO_ROOT, ".rmd-t18484-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = compiledSourceStoreRoot(root);
  const worktree = join(root, "worktrees", "run");
  const home = join(root, "worker-home");
  for (const dir of [store, worktree, home]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(store, "entry"), "main's");

  // The file tools run outside the shell's sandbox; the worker's own hook command confines them.
  const settings = JSON.parse(readFileSync(join(REPO_ROOT, "settings", "worker.json"), "utf8")) as {
    sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; filesystem: { allowWrite?: string[] } };
    hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
  };
  const hook = settings.hooks.PreToolUse[0]!.hooks[0]!.command.replaceAll("${HOOKS_DIR}", join(REPO_ROOT, "hooks"));
  symlinkSync(store, join(worktree, "linked"));
  const tool = (name: string, input: Record<string, string>): number | null => spawnSync("bash", ["-c", hook], {
    cwd: worktree, encoding: "utf8", input: JSON.stringify({ tool_name: name, cwd: worktree, tool_input: input }),
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: join(root, "scratch"), CLAUDE_PROJECT_DIR: worktree },
  }).status;
  assert.equal(tool("Write", { file_path: join(worktree, "own"), content: "x" }), 0, "control: a worker edits its own checkout");
  assert.equal(tool("Write", { file_path: join(store, "planted"), content: "x" }), 2);
  assert.equal(tool("Edit", { file_path: join(worktree, "linked", "entry"), old_string: "main's", new_string: "x" }), 2);
  assert.equal(tool("apply_patch", { command: `*** Begin Patch\n*** Update File: ${join(store, "entry")}\n@@\n-main's\n+x\n*** End Patch` }), 2);
  rmSync(join(worktree, "linked"));

  // Claude's shell sandbox writes only the checkout and its temporary folder unless a rule adds a folder.
  const { enabled, failIfUnavailable, allowUnsandboxedCommands, filesystem } = settings.sandbox;
  assert.deepEqual([enabled, failIfUnavailable, allowUnsandboxedCommands, filesystem.allowWrite], [true, true, false, undefined]);

  // Codex's sandbox can be started without a model, so where it is installed the real one is attacked.
  const profile = codexWriterProfileArgs(undefined, { RMD_TEST_SLOT_DIR: join(root, "slots") }).filter((arg) => arg.startsWith("permissions."));
  const filesystemRule = profile.filter((arg) => arg.includes(".filesystem="));
  assert.deepEqual(filesystemRule, [`permissions.rmd_writer.filesystem={${JSON.stringify(join(root, "slots"))}="write"}`], "only the test slots are added");
  mkdirSync(join(root, "slots"));
  const codex = (...command: string[]) => spawnSync("codex", ["sandbox", ...profile.filter((arg) => !arg.includes(".network."))
    .flatMap((arg) => ["-c", arg]), "-P", "rmd_writer", "--", ...command], { cwd: worktree, encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } });
  // A checkout under /tmp puts this store where every worker may write; no instance keeps its state there.
  if (!root.startsWith("/tmp/") && codex("true").status === 0) {
    // Read from a file: this sandbox lets nothing out through the sockets spawnSync gives a child as its output.
    const attack = codex(process.execPath, "-e", WORKER_ATTACK, store);
    assert.equal(attack.status, 0, attack.stderr);
    const answers = JSON.parse(readFileSync(join(worktree, "answers.json"), "utf8")) as string[];
    assert.deepEqual(answers, ["done", "EROFS", "EROFS", "EXDEV", "EROFS", "EROFS", "EROFS", "EROFS", "EXDEV", "EROFS", "EROFS"]);
  } else t.diagnostic("Codex's sandbox was not attacked: it does not start here, or this checkout is under /tmp. Its rules were checked.");
  assert.deepEqual(readdirSync(store), ["entry"]);
  assert.equal(readFileSync(join(store, "entry"), "utf8"), "main's");
});

// The tests above run copies of the filler, so this one also keeps its lines in the coverage report.
test("W1-T18484: this repository's own filler fills a store from this tree", async (t) => {
  const store = join(ownedFixtureDir(t, "t18484-own").dir, "store");
  const stale = join(store, "0".repeat(64));
  mkdirSync(store);
  writeFileSync(stale, "{}");
  utimesSync(stale, new Date(0), new Date(0));
  const rows: Array<Record<string, unknown>> = [];
  const fill = async () => {
    await fillCompiledSourceStore(REPO_ROOT, store, (step, extra) => rows.push({ step, ...extra }));
    return rows.at(-1)!;
  };
  const first = await fill();
  assert.equal(first.step, "compiled_sources.filled", String(first.reason));
  assert.equal(first.dropped, 1);
  assert.ok(entries(store).length > 500, "the sources of this tree are in the store");
  const second = await fill();
  assert.deepEqual([second.compiled, second.dropped], [0, 0]);
  const wrong = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", FILLER), "--tree", store], { encoding: "utf8" });
  assert.deepEqual([wrong.status, wrong.stderr.startsWith("usage: ")], [2, true], "no argument names another tree");
  const bare = spawnSync(process.execPath, ["--import", join(REPO_ROOT, "scripts", PRELOAD), "-p", "'ran'"], { cwd: dirname(store), encoding: "utf8" });
  assert.equal(bare.stdout.trim(), "ran", `a folder without tsx runs as it did: ${bare.stderr}`);
});
