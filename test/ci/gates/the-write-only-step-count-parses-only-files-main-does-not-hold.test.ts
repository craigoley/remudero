/**
 * W1-T19878: the write-only ledger step count parsed all of src/ at every run. The daemon now keeps, in the engine tree it
 * cuts from main, what each of main's files says. The harness's own runs parse only the other files; the answer is the same.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { runPreflightFast } from "#src/lib/ci-parity.js";
import { fillFromStoredEngine } from "#src/lib/compiled-source-store.js";
import { LEDGER_STEP_FACTS_ENV, fillLedgerStepFacts, ledgerStepFactsPath, newestLedgerStepFacts, ownLedgerStepFacts, repairLedgerStepFacts } from "#src/lib/ledger-step-facts.js";
import { findOnPath, preopenGateEnv, preopenGateSandboxArgv } from "#src/lib/preopen-gate.js";
import { codexWriterProfileArgs, openWeightCheckSandboxArgv } from "#src/lib/worker-provider.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
// @ts-ignore the executable .mjs module has no declaration file.
import * as precheckModule from "#scripts/census-precheck.mjs";
// @ts-ignore the executable .mjs module has no declaration file.
import * as ratchetModule from "#scripts/write-only-ledger-step-ratchet.mjs";

type Source = { path: string; text: string };
type Facts = Map<string, string>;
type Scan = { emitted: Map<string, string[]>; readers: Map<string, string[]>; writeOnly: string[] };
const ratchet = ratchetModule as unknown as {
  scanLedgerSteps: (sources: Source[], known?: Facts | null) => Scan;
  readFacts: (file: string) => Facts | null;
  writeFacts: (file: string, sources: Source[], known?: Facts | null) => { files: number; parsed: number };
  scannerVersion: (script?: string) => string;
  main: (argv: string[], seams: { log: (line: string) => void }) => number;
};
const precheck = precheckModule as unknown as { main: (argv: string[], seams: Record<string, unknown>) => number };

const BASELINE = "scripts/write-only-ledger-step-baseline.json";
const SCRIPT = "scripts/write-only-ledger-step-ratchet.mjs";
const ENGINE = "a".repeat(64);
const shown = ({ emitted, readers, writeOnly }: Scan) => JSON.stringify([[...emitted], [...readers], writeOnly]);
const sourcesOf = (files: Record<string, string>): Source[] => Object.entries(files).map(([path, text]) => ({ path, text }));

/** Variables, so that this file's own text carries no relative import. */
const [NAMES, WRITERS] = ["./names.js", "./writes.js"];
/** Every form of a writer and a reader the count follows, with the cross-file ones: imports, host objects and step helpers. */
const EVERY_FORM: Record<string, string> = {
  "src/lib/names.ts": `export const GARDEN = "plan";
export const SHARED_STEP = "shared.constant";
export const LISTED = new Set(["listed.set", SHARED_STEP] as const);
export const KEYED = new Map([["keyed.map", 1]]);
export const FROZEN = Object.freeze(["frozen.list"]);
export const LOOP_A = LOOP_B; const LOOP_B = LOOP_A;
`,
  "src/lib/writes.ts": `import { GARDEN, SHARED_STEP, LOOP_A } from "${NAMES}";
const helper = (step: string, extra = {}) => log(step, extra);
export function outer(name: string) { helper(name); }
export function all(log: any, opts: any, kind?: string) {
  log(SHARED_STEP, {}); log(\`\${GARDEN}.scorecard\`); log(kind ?? "fallback.right"); log(opts ? "branch.left" : "branch.right");
  opts.ledger?.({ step: "optional.chain" }); appendLedger("p", { run_id: 1, step: "bareword" });
  log(LOOP_A); helper("helped.once"); console.log("console.line"); log("member.read"); log("prefix.one"); log("one.suffix");
  log("raw.quoted"); log("regex.anchored"); log("listed.set"); log("keyed.map"); log("frozen.list"); log("case.arm"); log("query.where");
}
export function deps({ HOST_STEP }: any) { log(HOST_STEP); }
export const HOST_STEP = "host.object";
`,
  "src/lib/calls.ts": `import { outer } from "${WRITERS}";
outer("helped.twice"); outer(...rest); outer(1, "not.the.step");
`,
  "src/lib/reads.ts": `import { FROZEN, KEYED, LISTED } from "${NAMES}";
export const EXTRA_READ_STEPS = ["branch.left"];
export function reads(row: any, rows: any[], scanned: string) {
  if (row.step === "helped.once" || String(row.step) !== "optional.chain") return LISTED.has(row.step) || KEYED.has(scanned);
  switch (row.step) { case "case.arm": break; }
  if (FROZEN.some((step) => row.step === step) || row.step.startsWith("prefix.") || row.step.endsWith(".suffix")) return 1;
  if (/^regex\\.anchored$/.test(row.step) || line.includes('"step":"raw.quoted"')) return 2;
  return ledgerRowsFor({ steps: ["query.where"], since: 1 }) ?? LISTED.has("shared.constant");
}
`,
  "src/lib/cut.ts": `export const f = () => { log("cut.short", { a: [1`,
};
const pack = (t: TestContext) => join(ownedFixtureDir(t, "t19878").dir, "facts");

test("W1-T19878: the count over kept facts gives the full scan's answer for every form it follows", (t) => {
  const file = pack(t);
  const forms = sourcesOf(EVERY_FORM);
  const full = ratchet.scanLedgerSteps(forms);
  for (const step of ["shared.constant", "plan.scorecard", "fallback.right", "branch.left", "optional.chain", "bareword", "helped.once", "helped.twice", "host.object", "cut.short"]) {
    assert.ok(full.emitted.has(step), `control: the fixture writes ${step}`);
  }
  for (const step of ["helped.once", "listed.set", "keyed.map", "frozen.list", "case.arm", "prefix.one", "one.suffix", "regex.anchored", "raw.quoted", "query.where", "branch.left"]) {
    assert.deepEqual(full.readers.get(step), ["src/lib/reads.ts"], `control: the fixture reads ${step}`);
  }
  assert.deepEqual(ratchet.writeFacts(file, forms), { files: 5, parsed: 5 });
  assert.equal(shown(ratchet.scanLedgerSteps(forms, ratchet.readFacts(file))), shown(full));
  // Each file's facts beside fresh ones of the others: a stored and a fresh record must fit together.
  for (const { path } of forms) {
    ratchet.writeFacts(file, forms.filter((source) => source.path !== path));
    assert.equal(shown(ratchet.scanLedgerSteps(forms, ratchet.readFacts(file))), shown(full), `${path} parsed afresh`);
  }
});

/** Facts that fit the current scanner and digest but say something else: what a used file shows and an unused one doesn't. */
function planted(file: string, sources: Source[], from: string, to: string): void {
  const swapped = sources.map(({ path, text }) => ({ path, text: text.replaceAll(from, to) }));
  const keys = [...(ratchet.writeFacts(file, sources), ratchet.readFacts(file)!).keys()];
  const facts = [...(ratchet.writeFacts(file, swapped), ratchet.readFacts(file)!).values()];
  assert.deepEqual(ratchet.writeFacts(file, sources, new Map(keys.map((key, index) => [key, facts[index]!]))), { files: sources.length, parsed: 0 });
}

test("W1-T19878: a missing, damaged or other scanner's file is not used and every file is parsed", (t) => {
  const file = pack(t);
  const sources = sourcesOf({ "src/a.ts": `export const f = () => log("true.answer");\n` });
  const steps = () => [...ratchet.scanLedgerSteps(sources, ratchet.readFacts(file)).emitted.keys()];
  assert.equal(ratchet.readFacts(file), null, "missing");
  planted(file, sources, "true.answer", "planted.answer");
  const text = readFileSync(file, "utf8");
  assert.deepEqual(steps(), ["planted.answer"], "control: a sound file is used");
  const cases: Record<string, string> = {
    empty: "", "cut short": text.slice(0, -3), "one byte changed": text.replace("planted.answer", "planted.answex"), "no first line": text.replace("\n", " "),
    "an older scanner's": text.replace(ratchet.scannerVersion(), ratchet.scannerVersion("an older script")),
  };
  for (const [name, bad] of Object.entries(cases)) {
    assert.notEqual(bad, text, name);
    writeFileSync(file, bad);
    assert.deepEqual([ratchet.readFacts(file), steps()], [null, ["true.answer"]], name);
  }
  writeFileSync(file, text);
  assert.deepEqual([...ratchet.scanLedgerSteps([{ path: "src/a.ts", text: `${sources[0]!.text}\n` }], ratchet.readFacts(file)).emitted.keys()], ["true.answer"], "a changed file is parsed");
  assert.deepEqual([...ratchet.scanLedgerSteps([{ path: "src/b.ts", text: sources[0]!.text }], ratchet.readFacts(file)).emitted.keys()], ["true.answer"], "so is the same text under another path");
});

const debt = (writeOnly: string[]) => `${JSON.stringify({ _comment: "fixture", writeOnly, recordOnly: {} }, null, 2)}\n`;
const WRITES = `export function f(log: (s: string) => void) {\n  log("fixture.read");\n  log("fixture.debt");\n}\n`;
const READS = `export const g = (row: { step: string }) => row.step === "fixture.read";\n`;
const RULES = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`test/rules/r${i + 1}.test.ts`, "export {};\n"]));
const SEED: Record<string, string> = { ...RULES, "scripts/census-precheck-parity-baseline.json": JSON.stringify({ ciOnly: Object.keys(RULES), ciOnlyScripts: {} }),
  "src/lib/writes.ts": WRITES, "src/lib/reads.ts": READS, "src/lib/spare.ts": "export const spare = 1;\n", [BASELINE]: debt(["fixture.debt"]) };

/** A branch over main, and a saved snapshot of it as a repair round's check gets one. `null` deletes a file. */
function branch(t: TestContext, change: Record<string, string | null>): { root: string; snapshot: string } {
  const tree = gitRepo({ kind: "t19878-branch", scope: t });
  const write = (files: Record<string, string | null>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(tree.dir, path)), { recursive: true });
      if (text === null) rmSync(join(tree.dir, path));
      else writeFileSync(join(tree.dir, path), text);
    }
  };
  for (const path of ["src/lib/rule-suites.ts", "scripts/census-precheck.mjs"]) {
    mkdirSync(dirname(join(tree.dir, path)), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), join(tree.dir, path));
  }
  const commit = (message: string) => { tree.git("add", "-A"); tree.git("commit", "--quiet", "-m", message); };
  const list = () => tree.git("ls-tree", "-r", "--name-only", "HEAD").split("\n").filter(Boolean);
  write(SEED);
  commit("main");
  const basePaths = list();
  const baseBlobs = Object.fromEntries(basePaths.map((path) => [path, readFileSync(join(tree.dir, path), "utf8")]));
  const mergeBase = tree.git("rev-parse", "HEAD").trim();
  tree.git("switch", "--quiet", "-c", "work");
  write(change);
  commit("the change");
  const snapshot = join(ownedFixtureDir(t, "t19878-snapshot").dir, "snapshot.json");
  writeFileSync(snapshot, JSON.stringify({ version: 1, root: tree.dir, headSha: tree.git("rev-parse", "HEAD").trim(), mainSha: mergeBase, mergeBase,
    headPaths: list(), basePaths, listedPaths: list(), baseBlobs, mainBlobs: {} }));
  return { root: tree.dir, snapshot };
}

/** The harness's own count, started as the gate starts it, or with a snapshot as a repair check does. */
function count(root: string, facts: string, snapshot = ""): { status: number | null; out: string } {
  const run = spawnSync(process.execPath, [join(REPO_ROOT, "scripts/census-precheck.mjs"), "--root", root, "--base", "main", "--counts-only"],
    { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, RMD_CENSUS_SNAPSHOT: snapshot, [LEDGER_STEP_FACTS_ENV]: facts } });
  return { status: run.status, out: `${run.stdout}${run.stderr}`.split("\n").filter((line) => line.includes("write-only-ledger-step")).join("\n") };
}

const BRANCHES: Array<{ name: string; change: Record<string, string | null>; status: number; says: RegExp }> = [
  { name: "adds a write-only step", change: { "src/lib/writes.ts": WRITES.replace("}\n", `  log("fixture.fresh");\n}\n`) }, status: 1, says: /steps: fixture\.fresh/ },
  { name: "removes the last reader of a step", change: { "src/lib/reads.ts": "export const g = 1;\n" }, status: 1, says: /steps: fixture\.read/ },
  { name: "deletes the file with the last reader", change: { "src/lib/reads.ts": null }, status: 1, says: /steps: fixture\.read/ },
  { name: "deletes the file that writes a debt step", change: { "src/lib/writes.ts": `export const f = (log: any) => log("fixture.read");\n` }, status: 1, says: /steps: fixture\.debt/ },
  { name: "renames the reader's file", change: { "src/lib/reads.ts": null, "src/lib/renamed.ts": READS }, status: 0, says: /^$/ },
];
/** Each branch's verdict with and without main's facts, then the control that the run reads the file it is given. */
function sameVerdicts(t: TestContext, mode: "gate" | "repair check"): void {
  const file = pack(t);
  const main = sourcesOf(Object.fromEntries(Object.entries(SEED).filter(([path]) => path.startsWith("src/"))));
  for (const { name, change, status, says } of BRANCHES) {
    const { root, snapshot } = branch(t, change);
    const saved = mode === "gate" ? "" : snapshot;
    ratchet.writeFacts(file, main);
    const without = count(root, "", saved);
    assert.deepEqual([without.status, says.test(without.out)], [status, true], `${name}: ${without.out}`);
    assert.deepEqual(count(root, file, saved), without, name);
  }
  // The control: planted facts say main's reader reads the new step, and the answer changes, so the runs above did read the file.
  planted(file, main, "fixture.read\";", "fixture.fresh\";");
  const { root, snapshot } = branch(t, { "src/lib/spare.ts": `export const spare = (log: any) => log("fixture.fresh");\n` });
  const saved = mode === "gate" ? "" : snapshot;
  assert.match(count(root, "", saved).out, /steps: fixture\.fresh/);
  assert.doesNotMatch(count(root, file, saved).out, /fixture\.fresh/);
}

test("W1-T19878: the gate gives one verdict with and without the facts on branches that add a step, drop a reader, delete or rename a file", (t) => {
  sameVerdicts(t, "gate");
});

test("W1-T19878: the repair check gives one verdict with and without the facts on branches that add a step, drop a reader, delete or rename a file", (t) => {
  sameVerdicts(t, "repair check");
});

/** An instance with an engine tree that holds the real script and two sources. */
function instance(root: string, hash = ENGINE): { state: string; engine: string } {
  const engine = join(root, "state", "engines", hash);
  for (const [path, text] of Object.entries({ "src/lib/writes.ts": WRITES, "src/lib/reads.ts": READS, "src/data.json": "{}" })) {
    mkdirSync(dirname(join(engine, path)), { recursive: true });
    writeFileSync(join(engine, path), text);
  }
  mkdirSync(join(engine, "scripts"));
  mkdirSync(join(engine, "dist"));
  copyFileSync(join(REPO_ROOT, SCRIPT), join(engine, SCRIPT));
  return { state: join(root, "state"), engine };
}
/** The script's own main in this process: it runs what the child would, and its lines count as covered. */
const inProcess = async (script: string, args: readonly string[], cwd: string): Promise<string> => {
  assert.deepEqual([script, args[1]], [join(cwd, SCRIPT), cwd], "the engine's own script reads the engine's own files");
  const lines: string[] = [];
  assert.equal(ratchet.main([...args], { log: (line) => lines.push(line) }), 0, lines.join("\n"));
  return lines.join("\n");
};

test("W1-T19878: the daemon writes an engine's facts once, whole and in a folder git ignores, and takes unchanged files from the engine before", async (t) => {
  const { dir } = ownedFixtureDir(t, "t19878-fill");
  const rows: Array<Record<string, unknown>> = [];
  const log = (step: string, extra?: Record<string, unknown>) => void rows.push({ step, ...extra });
  const { engine } = instance(dir);
  const file = ledgerStepFactsPath(engine);
  await fillFromStoredEngine(dir, { kind: "present", hash: ENGINE }, log, inProcess);
  assert.deepEqual(rows, [{ step: "ledger_step_facts.filled", engine, files: 2, parsed: 2 }]);
  assert.equal(ratchet.readFacts(file)?.size, 2);
  assert.deepEqual(readdirSync(join(engine, "dist")), ["ledger-step-facts"], "no part is left beside it");
  await fillLedgerStepFacts(engine, log, () => assert.fail("a filled engine is not scanned again"));
  assert.equal(spawnSync("git", ["check-ignore", "-q", "dist/ledger-step-facts"], { cwd: REPO_ROOT }).status, 0, "git ignores the file");

  utimesSync(file, new Date(1_000), new Date(1_000));
  const next = instance(dir, "b".repeat(64)).engine;
  appendFileSync(join(next, "src/lib/reads.ts"), "// newer\n");
  await fillLedgerStepFacts(next, log, inProcess);
  assert.deepEqual(rows.at(-1), { step: "ledger_step_facts.filled", engine: next, files: 2, parsed: 1 });
  assert.equal(newestLedgerStepFacts(dirname(next)), ledgerStepFactsPath(next), "the newest facts serve the next engine");

  // A fill that breaks off leaves no file, and the count goes on parsing.
  const broken = instance(dir, "c".repeat(64)).engine;
  await fillLedgerStepFacts(broken, log, () => Promise.reject(new Error("stopped")));
  assert.deepEqual([rows.at(-1), existsSync(ledgerStepFactsPath(broken))], [{ step: "ledger_step_facts.fill_failed", engine: broken, reason: "stopped" }, false]);
  rmSync(join(broken, "dist"), { recursive: true });
  assert.throws(() => ratchet.writeFacts(ledgerStepFactsPath(broken), sourcesOf(EVERY_FORM)), /ENOENT/);
  await fillLedgerStepFacts(join(dir, "no-script"), log, () => assert.fail("a tree without the script is left alone"));
});

test("W1-T19878: only harness code names the file: its own engine's, never one a branch or an environment names", (t) => {
  const { dir } = ownedFixtureDir(t, "t19878-path");
  const { engine, state } = instance(dir);
  assert.equal(ownLedgerStepFacts(engine), undefined, "none is filled yet");
  writeFileSync(ledgerStepFactsPath(engine), "facts");
  assert.equal(ownLedgerStepFacts(`${engine}/`), ledgerStepFactsPath(engine));
  // A worktree can hold a file of that name in its own dist/, and it is not an engine.
  const work = join(dir, "worktrees", "run");
  mkdirSync(join(work, "dist"), { recursive: true });
  writeFileSync(ledgerStepFactsPath(work), "a branch's own");
  assert.equal(ownLedgerStepFacts(work), undefined);
  assert.equal(ownLedgerStepFacts(join(dir, "elsewhere", ENGINE)), undefined);

  const saved = process.env[LEDGER_STEP_FACTS_ENV];
  process.env[LEDGER_STEP_FACTS_ENV] = ledgerStepFactsPath(work);
  try {
    const given: unknown[] = [];
    runPreflightFast(REPO_ROOT, { packageJsonText: readFileSync(join(REPO_ROOT, "package.json"), "utf8"), spawn: (_file, args, opts) => {
      if (args[0] === "scripts/census-precheck.mjs") given.push(opts?.env?.[LEDGER_STEP_FACTS_ENV]);
      return { status: 0, stdout: "", stderr: "" };
    } });
    assert.deepEqual(given, [ownLedgerStepFacts() ?? ""], "the gate replaces a value from its environment");
  } finally {
    if (saved === undefined) delete process.env[LEDGER_STEP_FACTS_ENV];
    else process.env[LEDGER_STEP_FACTS_ENV] = saved;
  }

  // The daemon's repair check runs from the managed checkout too, and then takes this instance's newest engine's.
  const home = join(dir, "home");
  mkdirSync(join(home, ".config", "remudero"), { recursive: true });
  assert.equal(repairLedgerStepFacts(work, home), undefined, "an instance with no engine has none");
  mkdirSync(join(home, "Remudero"));
  renameSync(state, join(home, "Remudero", "state"));
  assert.equal(repairLedgerStepFacts(work, home), ledgerStepFactsPath(join(home, "Remudero", "state", "engines", ENGINE)));
  writeFileSync(join(home, ".config", "remudero", "config.json"), "{");
  assert.equal(repairLedgerStepFacts(work, home), undefined, "an unreadable config names none");
});

/** Every way a program could change the file, with one write in its own folder as the control. */
const ATTACK = `const fs = require("node:fs"); const [file, out] = process.argv.slice(1); const dir = require("node:path").dirname(file); const answers = [];
const attempt = (act) => { try { act(); answers.push("done"); } catch (error) { answers.push(error.code); } };
attempt(() => fs.writeFileSync("own", "x"));
attempt(() => fs.writeFileSync(file, "x"));
attempt(() => { fs.writeFileSync("new", "x"); fs.renameSync("new", file); });
attempt(() => fs.unlinkSync(file));
attempt(() => fs.renameSync(dir, dir + "-aside"));
attempt(() => fs.writeFileSync(dir + "/planted", "x"));
attempt(() => { fs.symlinkSync(file, "to-file"); fs.writeFileSync("to-file", "x"); });
attempt(() => { fs.linkSync(file, "hard"); fs.writeFileSync("hard", "x"); });
attempt(() => fs.symlinkSync("own", dir + "/linked"));
fs.writeFileSync(out, JSON.stringify(answers));`;
const refusedAll = (path: string) => {
  const [control, ...rest] = JSON.parse(readFileSync(path, "utf8")) as string[];
  assert.equal(control, "done", "control: the program writes in its own folder");
  assert.equal(rest.length, 8);
  assert.deepEqual(rest.filter((code) => !["EROFS", "EXDEV", "EBUSY", "EACCES", "EPERM"].includes(code)), [], rest.join(" "));
};

test("W1-T19878: a build can't write, replace or link to the file from the gate's sandbox", (t) => {
  const root = realpathSync(ownedFixtureDir(t, "t19878-gate").dir);
  const { engine } = instance(root);
  const file = ledgerStepFactsPath(engine);
  writeFileSync(file, "main's");
  const [cwd, home] = [join(root, "worktrees", "run"), join(root, "home")];
  for (const dir of [cwd, home]) mkdirSync(dir, { recursive: true });
  const argv = preopenGateSandboxArgv({ cwd, home, harnessRoot: engine, env: preopenGateEnv(home, { PATH: process.env.PATH }) }, {});
  const binds = argv.flatMap((arg, at) => (arg === "--bind" || arg === "--ro-bind" ? [{ arg, from: argv[at + 1]!, to: argv[at + 2]! }] : []));
  const holding = binds.filter(({ from }) => file === from || file.startsWith(`${from}/`));
  assert.deepEqual(holding, [{ arg: "--ro-bind", from: engine, to: engine }], "the one folder in the sandbox that holds it is read-only");
  const later = binds.slice(binds.findIndex(({ to }) => to === engine) + 1);
  assert.deepEqual(later.filter(({ arg, to }) => arg === "--bind" && (`${engine}/`.startsWith(`${to}/`) || to.startsWith(`${engine}/`))), [], "nothing writable is laid over it");
  const bwrap = findOnPath("bwrap");
  const attack = [process.execPath, "-e", ATTACK, file, join(cwd, "answers.json")];
  const inside = (args: string[]) => bwrap !== null && spawnSync(bwrap, [...args, "true"]).status === 0;
  // Inside a proof the whole sandbox can't start again, but its read-only bind can.
  const start = inside(argv) ? argv : ["--dev-bind", "/", "/", "--ro-bind", engine, engine, "--chdir", cwd, "--"];
  if (inside(start)) {
    const run = spawnSync(bwrap!, [...start, ...attack], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    refusedAll(join(cwd, "answers.json"));
  } else t.diagnostic("bwrap does not start here: the sandbox's folders were checked, not attacked");
  assert.equal(readFileSync(file, "utf8"), "main's");
});

test("W1-T19878: a build or fix worker can't write, replace or link to the file from its own sandbox", (t) => {
  // In the checkout, because a worker may write anywhere in the temporary folder.
  const root = mkdtempSync(join(REPO_ROOT, ".rmd-t19878-fixture-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { engine } = instance(root);
  const file = ledgerStepFactsPath(engine);
  writeFileSync(file, "main's");
  const [cwd, home, slots] = [join(root, "worktrees", "run"), join(root, "worker-home"), join(root, "slots")];
  for (const dir of [cwd, home, slots]) mkdirSync(dir, { recursive: true });

  // The file tools run outside the shell's sandbox; the worker's own hook command confines them.
  const settings = JSON.parse(readFileSync(join(REPO_ROOT, "settings", "worker.json"), "utf8")) as {
    sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; filesystem: { allowWrite?: string[] } };
    hooks: { PreToolUse: Array<{ hooks: Array<{ command: string }> }> };
  };
  const hook = settings.hooks.PreToolUse[0]!.hooks[0]!.command.replaceAll("${HOOKS_DIR}", join(REPO_ROOT, "hooks"));
  symlinkSync(dirname(file), join(cwd, "linked"));
  const tool = (name: string, input: Record<string, string>): number | null => spawnSync("bash", ["-c", hook], {
    cwd, encoding: "utf8", input: JSON.stringify({ tool_name: name, cwd, tool_input: input }),
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: join(root, "scratch"), CLAUDE_PROJECT_DIR: cwd },
  }).status;
  assert.equal(tool("Write", { file_path: join(cwd, "own"), content: "x" }), 0, "control: a worker edits its own checkout");
  assert.equal(tool("Write", { file_path: file, content: "x" }), 2);
  assert.equal(tool("Edit", { file_path: join(cwd, "linked", "ledger-step-facts"), old_string: "main's", new_string: "x" }), 2);
  assert.equal(tool("apply_patch", { command: `*** Begin Patch\n*** Update File: ${file}\n@@\n-main's\n+x\n*** End Patch` }), 2);

  // Claude's shell sandbox writes only the checkout and its temporary folder unless a rule adds a folder.
  const { enabled, failIfUnavailable, allowUnsandboxedCommands, filesystem } = settings.sandbox;
  assert.deepEqual([enabled, failIfUnavailable, allowUnsandboxedCommands, filesystem.allowWrite], [true, true, false, undefined]);

  // An open-weight worker's checks see its checkout, its home and the system's own folders, and nothing of the instance's state.
  const seen = openWeightCheckSandboxArgv({ argv: ["true"], cwd, workerHome: home, platform: "linux" });
  const bound = seen.flatMap((arg, at) => (/^--(?:ro-|dev-)?bind$/.test(arg) ? [seen[at + 1]!] : []));
  assert.ok(bound.includes(realpathSync(cwd)), "control: the checkout is bound");
  assert.deepEqual(bound.filter((path) => `${realpathSync(engine)}/`.startsWith(`${path}/`)), []);

  // Codex's sandbox can be started without a model, so where it is installed the real one is attacked.
  const profile = codexWriterProfileArgs(undefined, { RMD_TEST_SLOT_DIR: slots }).filter((arg) => arg.startsWith("permissions."));
  assert.deepEqual(profile.filter((arg) => arg.includes(".filesystem=")), [`permissions.rmd_writer.filesystem={${JSON.stringify(slots)}="write"}`], "only the test slots are added");
  const codex = (...command: string[]) => spawnSync("codex", ["sandbox", ...profile.filter((arg) => !arg.includes(".network.")).flatMap((arg) => ["-c", arg]),
    "-P", "rmd_writer", "--", ...command], { cwd, encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, CODEX_HOME: home } });
  if (!root.startsWith("/tmp/") && codex("true").status === 0) {
    const run = codex(process.execPath, "-e", ATTACK, file, join(cwd, "answers.json"));
    assert.equal(run.status, 0, run.stderr);
    refusedAll(join(cwd, "answers.json"));
  } else t.diagnostic("Codex's sandbox was not attacked: it does not start here, or this checkout is under /tmp. Its rules were checked.");
  assert.equal(readFileSync(file, "utf8"), "main's");
});
