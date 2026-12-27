// W1-T19335: the fix lane checks a round by running each affected test file by itself in a review proof's sandbox. That
// sandbox starts with an empty /tmp, so every file compiled all its sources again, inside the round's time budget. The
// round now reads main's compiled sources as review proofs do. The real rounds, filler and preload run here.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";
import { FIX_LANE_STORE_OFF_NAME, compiledSourceStoreRoot, fillCompiledSourceStore, filledCompiledSourceStore, fixLaneCompiledSourceStore } from "#src/lib/compiled-source-store.js";
import { PROOF_SANDBOX_BINARY, probeProofSandbox, setProofSandboxForTests } from "#src/lib/review.js";
import { passingTitle, runRound, sibling, source } from "#test/helpers/fix-preflight-round.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

afterEach(() => setProofSandboxForTests());

const SCRIPTS = ["fill-compiled-sources.mjs", "compiled-source-preload.cjs"];
/** The round fixture's compiler settings and its source as the round found it: what main holds. */
const TSCONFIG = JSON.stringify({ compilerOptions: { target: "ES2022", module: "nodenext", strict: true, skipLibCheck: true, types: ["node"] },
  include: ["src/**/*.ts", "test/**/*.ts"] });
const AT_START = `export const stamp: string = "stored";\nexport const revision = 0;\n`;

interface Instance { root: string; store: string; calls: () => string[][] }

/** An instance home whose store the real filler filled from main's tree, and a stand-in sandbox that records its calls. */
async function instance(t: TestContext, wrap = ""): Promise<Instance> {
  const root = ownedFixtureDir(t, "t19335").dir;
  const engine = join(root, "engine");
  const store = compiledSourceStoreRoot(join(root, "home", "Remudero"));
  const files = { "package.json": '{"type":"module"}', "tsconfig.json": TSCONFIG, [source]: AT_START, "src/lib/clock.ts": "export const clock = 1;\n" };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(engine, path)), { recursive: true });
    writeFileSync(join(engine, path), text);
  }
  mkdirSync(join(engine, "scripts"));
  for (const script of SCRIPTS) copyFileSync(join(REPO_ROOT, "scripts", script), join(engine, "scripts", script));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(engine, "node_modules"));
  await fillCompiledSourceStore(engine, store, (step) => assert.equal(step, "compiled_sources.filled"), async (script, args, cwd) =>
    execFileSync(process.execPath, [script, ...args], { cwd, encoding: "utf8", env: { ...process.env, NODE_V8_COVERAGE: "" } }));

  const log = join(root, "calls");
  mkdirSync(log);
  const binary = join(root, "sandbox");
  writeFileSync(binary, `#!/bin/bash
printf '%s\\0' "$@" > "$(mktemp ${JSON.stringify(join(log, "XXXXXXXX"))})"
while [ "$1" != "--" ]; do shift; done
shift
exec ${wrap}"$@"
`, { mode: 0o755 });
  setProofSandboxForTests({ mode: "bwrap", binary });
  const saved = process.env.HOME;
  process.env.HOME = join(root, "home");
  t.after(() => { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; });
  return { root, store, calls: () => readdirSync(log).map((name) => readFileSync(join(log, name), "utf8").split("\0").slice(0, -1)) };
}

const storeEntries = (store: string): string[] => readdirSync(store).filter((name) => /^[0-9a-f]{64}$/.test(name));

/** Changes what main's entry for the round's source says, with a digest that fits: only a program that reads it can tell. */
function forgeSource(store: string): void {
  const name = storeEntries(store).find((entry) => readFileSync(join(store, entry), "utf8").includes("revision"))!;
  const { code, map } = JSON.parse(readFileSync(join(store, name), "utf8")) as { code: string; map: string };
  const forged = code.replace('"stored"', '"from the store"');
  assert.notEqual(forged, code);
  writeFileSync(join(store, name), JSON.stringify({ code: forged, map, sha256: createHash("sha256").update(JSON.stringify([forged, map])).digest("hex") }));
}

const reads = (call: string[], store: string): boolean => call.includes(join(store, "preload.cjs"));

test("W1-T19335: a fix round's tests start with main's compiled sources, which their sandbox shows read-only", async (t) => {
  const f = await instance(t);
  const run = await runRound(t, [(fx) => fx.writeSource("stored", 1)]);
  assert.deepEqual([run.preflightRows[0]?.outcome, run.pushes.length], ["passed", 1]);
  const suites = f.calls().filter((call) => call.includes("--test"));
  assert.ok(suites.length > 0, "control: the round ran a test file in the sandbox");
  for (const call of suites) {
    const inside = call.slice(call.indexOf("--") + 1);
    const at = inside.indexOf(join(f.store, "preload.cjs"));
    assert.deepEqual(inside.slice(at - 1, at + 3), ["--import", join(f.store, "preload.cjs"), "--import", "tsx"]);
    const shown = call.indexOf(f.store);
    assert.deepEqual(call.slice(shown - 1, shown + 2), ["--ro-bind", f.store, f.store]);
    const writable = call.flatMap((arg, index) => (arg === "--bind" ? [call[index + 1]!] : []));
    assert.deepEqual(writable.filter((path) => f.store.startsWith(path)), [], "no writable folder holds the store");
  }
});

test("W1-T19335: a round gets the same verdict with the store as without it, and a file it changed is compiled fresh", async (t) => {
  // Four rounds, each with its own repository, so those that need the same store run side by side. The tests before and
  // after this one hold the passing round with the store and without it.
  const f = await instance(t);
  const off = join(dirname(f.store), FIX_LANE_STORE_OFF_NAME);
  const refusalOf = (run: Awaited<ReturnType<typeof runRound>>): unknown[] => {
    const row = run.rows.find((entry) => entry.step === "fix.commit_refused");
    return [row?.reason, row?.detail, run.pushes.length];
  };
  const refused = ["affected-suite-red", `${sibling} :: adoption scan > ${passingTitle}`, 0];
  assert.deepEqual(refusalOf(await runRound(t, [(fx) => fx.writeSource("lost", 1)])), refused);
  assert.ok(f.calls().some((call) => reads(call, f.store)), "control: that round had the store");
  writeFileSync(off, "");
  assert.deepEqual(refusalOf(await runRound(t, [(fx) => fx.writeSource("lost", 1)])), refused);
  rmSync(off);

  // The proof that entries are used at all, and only for a file as main has it: with main's entry changed, the round's own
  // edit still passes, and the comparison with the round's start, whose file is main's, now reads the changed entry.
  forgeSource(f.store);
  const [edited, alreadyRed] = await Promise.all([
    runRound(t, [(fx) => fx.writeSource("stored", 1)]),
    runRound(t, [(fx) => fx.writeSource("lost", 1)]),
  ]);
  assert.deepEqual([edited.preflightRows[0]?.outcome, edited.pushes.length], ["passed", 1]);
  assert.deepEqual(refusalOf(alreadyRed).slice(0, 2), [undefined, undefined], "the start read main's entry and was red as well");
});

test("W1-T19335: the fix lane has its own switch, and without a sandbox or a filled store its tests compile as before", async (t) => {
  const f = await instance(t);
  const off = join(dirname(f.store), FIX_LANE_STORE_OFF_NAME);
  assert.equal(fixLaneCompiledSourceStore(), f.store);
  writeFileSync(off, "");
  assert.equal(fixLaneCompiledSourceStore(), undefined);
  assert.equal(filledCompiledSourceStore(), f.store, "review proofs keep the store while the fix lane is switched off");
  assert.equal((await runRound(t, [(fx) => fx.writeSource("stored", 1)])).preflightRows[0]?.outcome, "passed");
  assert.equal(f.calls().some((call) => call.includes(f.store) || reads(call, f.store)), false);
  rmSync(off);
  assert.equal(fixLaneCompiledSourceStore(), f.store, "taking the file away switches it on again");

  // Without a sandbox the round's code could write to the store, so it is not even told where the store is.
  setProofSandboxForTests({ mode: "unsandboxed", reason: "fixture" });
  const told = `import { test } from "node:test";
import "#src/cli/commands/fix.js";
test("the store is not named here", () => { if (process.execArgv.join(" ").includes("compiled-sources")) throw new Error("named"); });
`;
  const bare = await runRound(t, [(fx) => fx.writeSource("stored", 1)], { seed: { [sibling]: told } });
  assert.equal(bare.preflightRows[0]?.outcome, "passed", JSON.stringify(bare.preflightRows[0]));

  rmSync(join(f.store, "preload.cjs"));
  assert.equal(fixLaneCompiledSourceStore(), undefined, "a store that no whole pass has filled is not offered");
});

test("W1-T19335: a round's test that tries to change the store is refused by the file system", async (t) => {
  const real = probeProofSandbox();
  const f = await instance(t);
  // Inside a proof the full sandbox can't start again, since it may not mount /proc there. Its read-only bind still can.
  const bindOnly = ["--dev-bind", "/", "/", "--ro-bind", f.store, f.store, "--"];
  if (real.mode === "bwrap") setProofSandboxForTests(real);
  else if (spawnSync(PROOF_SANDBOX_BINARY, [...bindOnly, "true"]).status === 0) {
    const inner = join(f.root, "bind-only");
    writeFileSync(inner, `#!/bin/bash\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec ${PROOF_SANDBOX_BINARY} ${bindOnly.join(" ")} "$@"\n`, { mode: 0o755 });
    setProofSandboxForTests({ mode: "bwrap", binary: inner });
  } else return t.skip("this machine has no sandbox tool that starts");

  const before = storeEntries(f.store).map((name) => [name, readFileSync(join(f.store, name), "utf8")]);
  const attack = `import { deepEqual } from "node:assert";
import { readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test } from "node:test";
import "#src/cli/commands/fix.js";
test("every way to change the store is refused", () => {
  const store = dirname((process.execArgv.find((arg) => arg.endsWith("preload.cjs")) as string).replace("--import=", ""));
  const answers: string[] = [];
  const attempt = (act: () => void): void => { try { act(); answers.push("done"); } catch (error) { answers.push((error as { code: string }).code); } };
  const name = readdirSync(store).find((entry) => /^[0-9a-f]{64}$/.test(entry));
  attempt(() => writeFileSync(store + "/" + "0".repeat(64), "planted"));
  attempt(() => writeFileSync(store + "/" + name, "planted"));
  attempt(() => unlinkSync(store + "/" + name));
  attempt(() => renameSync(store, store + "-aside"));
  attempt(() => writeFileSync(store + "/preload.cjs", "planted"));
  deepEqual(answers, ["EROFS", "EROFS", "EROFS", "EBUSY", "EROFS"]);
});
`;
  // The same title passes at the round's start, so an attack that met anything but these refusals would refuse the round.
  const harmless = `import { test } from "node:test";\nimport "#src/cli/commands/fix.js";\ntest("every way to change the store is refused", () => {});\n`;
  const run = await runRound(t, [(fx) => fx.write(sibling, attack)], { seed: { [sibling]: harmless } });
  assert.deepEqual([run.preflightRows[0]?.outcome, run.preflightRows[0]?.suites], ["passed", 1], JSON.stringify(run.preflightRows[0]));
  assert.deepEqual(storeEntries(f.store).map((name) => [name, readFileSync(join(f.store, name), "utf8")]), before);
  assert.equal(existsSync(`${f.store}-aside`), false);
});
