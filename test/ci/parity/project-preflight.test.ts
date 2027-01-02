import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { resolveProjectPreflight, runProjectPreflight } from "#src/lib/ci-project-preflight.js";
import { parseTargetProfiles, targetDeclaredEmpty, targetProfileFor } from "#src/lib/target-profiles.js";
import { preflightCommand } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { unwrapLowPriority, type TestSlotOptions } from "#src/lib/test-slot.js";

const consoleScripts = {
  typecheck: "tsc --noEmit", "test:unit": "vitest run tests/unit",
  build: "next build", "test:e2e": "playwright test",
};
const wreckterraScripts = {
  typecheck: "tsc --noEmit", test: "vitest run --maxWorkers=1",
  "test:coverage": "vitest run --coverage --maxWorkers=1",
  build: "tsc --noEmit && vite build", security: "npm audit --audit-level=low",
};
const consoleChecks = ["check-plan-dependencies", "check-core-contract-compatibility", "check-core-write-parity", "check-core-read-contract"];
const passing: PreflightSpawn = () => ({ status: 0, stdout: "", stderr: "" });

function fixture(repo = "remudero-console") {
  const f = gitRepo({ kind: "project-preflight" });
  f.addRemote("origin", `https://github.com/craigoley/${repo}.git`);
  const scripts = repo === "wreckterra" ? wreckterraScripts : consoleScripts;
  const put = (path: string, text: string) => {
    mkdirSync(join(f.dir, path, ".."), { recursive: true });
    writeFileSync(join(f.dir, path), text);
  };
  put("package.json", JSON.stringify({ type: "module", scripts }));
  put("tsconfig.json", "{}");
  const commands = Object.keys(scripts).map(name => `npm run ${name}`);
  if (repo !== "wreckterra") commands.push(...consoleChecks.map(name => `node scripts/${name}.mjs`), "npm audit --audit-level=high");
  put(".github/workflows/ci.yml", `jobs:\n  quality:\n    steps:\n${commands.map(run => `      - run: ${run}`).join("\n")}\n`);
  const record = `import {appendFileSync} from 'node:fs'; appendFileSync('commands.ndjson', JSON.stringify({file:process.argv[1],args:process.argv.slice(2),cwd:process.cwd()})+'\\n');`;
  for (const name of consoleChecks) put(`scripts/${name}.mjs`, record);
  for (const name of ["tsc", "vitest", "vite", "next", "playwright"]) {
    put(`node_modules/.bin/${name}`, `#!${process.execPath}\n${record}`);
    chmodSync(join(f.dir, "node_modules/.bin", name), 0o755);
  }
  const testSlot: TestSlotOptions = {
    dir: join(f.dir, "slots"), slots: 1, memoryBytes: 512 * 1024 ** 2,
    memoryHeadroom: () => 4 * 1024 ** 3, load: () => ({ cores: 1, load1: 0 }), waitBoundMs: 0,
  };
  return { ...f, put, testSlot };
}

test("W1-T10674: consumer preflight runs the target checkout declared quality commands", async t => {
  for (const repo of ["remudero-console", "wreckterra"]) {
    const f = fixture(repo);
    t.after(() => f.cleanup());
    const profile = resolveProjectPreflight(f.dir);
    assert.equal(profile.kind, "consumer");
    const calls: string[][] = [];
    const result = runProjectPreflight(profile, { testSlot: f.testSlot, spawn: (file, args, opts) => {
      assert.equal(opts?.cwd, f.dir);
      const command = unwrapLowPriority(file, args);
      calls.push([command.file, ...command.args]);
      return passing(file, args, opts);
    } });
    assert.equal(result.ok, true);
    const flat = calls.map(call => call.join(" ")).join("\n");
    assert.match(flat, /run typecheck/);
    if (repo === "remudero-console") {
      for (const check of consoleChecks) assert.ok(flat.includes(`scripts/${check}.mjs`));
      assert.match(flat, /run test:unit/);
    } else {
      for (const name of ["test", "build", "security"]) assert.ok(calls.some(call => call.join(" ") === `npm run ${name}`));
    }
    assert.ok(calls.some(call => call.includes(join(REPO_ROOT, "node_modules/.bin/commitlint"))));
    assert.ok(calls.some(call => call.includes(join(REPO_ROOT, "commitlint.config.mjs"))));
    const full = resolveProjectPreflight(f.dir, { ciParity: true });
    assert.equal(full.kind, "consumer");
    if (full.kind === "consumer") {
      assert.deepEqual(full.commands.map(command => command.name), repo === "wreckterra"
        ? ["typecheck", "test:coverage", "build", "security"]
        : [...consoleChecks, "typecheck", "test:unit", "build", "test:e2e", "security"]);
    }
    if (repo === "wreckterra") {
      const coverage = resolveProjectPreflight(f.dir, { coverage: true });
      assert.equal(coverage.kind, "consumer");
      if (coverage.kind === "consumer") assert.ok(coverage.commands.some(command => command.name === "test:coverage"));
    }
  }
  const f = fixture();
  t.after(() => f.cleanup());
  // The quality children use the production bounded subprocess, not a recording fake.
  f.git("commit", "--allow-empty", "-m", "test(preflight): verify target commands");
  const range = { from: "HEAD^", to: "HEAD" };
  const result = runProjectPreflight(resolveProjectPreflight(f.dir), { range, testSlot: f.testSlot });
  assert.equal(result.ok, true, result.steps.map(step => step.detail).join("\n"));
  const records = readFileSync(join(f.dir, "commands.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records.length, 6);
  assert.ok(records.every(row => row.cwd === f.dir));
  assert.ok(records.some(row => row.file === join(f.dir, "node_modules/.bin/vitest") && row.args.join(" ") === "run tests/unit --maxWorkers=1"));
  f.put("scripts/check-core-read-contract.mjs", "process.stderr.write('fixture read failure'); process.exitCode = 1;");
  const failed = runProjectPreflight(resolveProjectPreflight(f.dir), { range, testSlot: f.testSlot });
  assert.equal(failed.ok, false);
  assert.match(failed.steps.find(step => step.name === "project:check-core-read-contract")!.detail, /fixture read failure/);
});

test("W1-T10674: Core and unknown targets preserve their quality boundaries", async t => {
  assert.equal(resolveProjectPreflight(REPO_ROOT).kind, "core");
  const unknown = fixture("unregistered");
  t.after(() => unknown.cleanup());
  assert.equal(resolveProjectPreflight(unknown.dir).kind, "unavailable");
  unknown.git("remote", "set-url", "origin", "https://github.com/someone/remudero-console.git");
  assert.equal(resolveProjectPreflight(unknown.dir).kind, "unavailable");
  unknown.put("package.json", JSON.stringify({ name: "remudero", browser: true, scripts: consoleScripts }));
  assert.equal(resolveProjectPreflight(unknown.dir).kind, "unavailable");
  unknown.git("remote", "set-url", "origin", "https://github.com/craigoley/remudero.git");
  assert.equal(resolveProjectPreflight(unknown.dir).kind, "core");
  const f = fixture();
  t.after(() => f.cleanup());
  const calls: string[][] = [];
  const log = console.log;
  console.log = () => {};
  try {
    const summary = join(f.dir, "summary.json");
    assert.equal(await preflightCommand(["--summary-file", summary], { projectRoot: f.dir, projectTestSlot: f.testSlot, spawn: (file, args, opts) => {
      const command = unwrapLowPriority(file, args);
      calls.push([command.file, ...command.args]);
      return passing(file, args, opts);
    } }), 0);
    assert.ok(calls.some(call => call.join(" ") === "npm run test:unit -- --maxWorkers=1"));
    assert.equal(calls.some(call => call.some(arg => /census|console-parity|diff-coverage/.test(arg))), false);
    assert.equal(JSON.parse(readFileSync(summary, "utf8")).qualityProfile, "craigoley/remudero-console");
    calls.length = 0;
    assert.equal(await preflightCommand(["--no-fast"], { spawn: (file, args, opts) => {
      calls.push([file, ...args]);
      return passing(file, args, opts);
    } }), 0);
    assert.ok(calls.some(call => call.includes(join(REPO_ROOT, "node_modules/.bin/tsc"))));
  } finally { console.log = log; }
});

test("W1-T10674: consumer failures and unavailable checks never become success", async t => {
  const f = fixture();
  t.after(() => f.cleanup());
  for (const response of [
    { status: 7, stdout: "", stderr: "fixture failure" },
    { status: null, stdout: "", stderr: "", error: "ENOENT" },
    { status: null, stdout: "", stderr: "", signal: "SIGKILL" },
  ]) {
    const result = runProjectPreflight(resolveProjectPreflight(f.dir), { testSlot: f.testSlot, spawn: (file, args, opts) => args.includes("typecheck") ? response : passing(file, args, opts) });
    assert.equal(result.ok, false);
    assert.equal(result.steps.find(step => step.name === "project:typecheck")?.ok, false);
    assert.equal(result.steps.find(step => step.name === "project:test:unit")?.ok, true);
  }
  const thrown = runProjectPreflight(resolveProjectPreflight(f.dir), { testSlot: f.testSlot, spawn: () => { throw new Error("fixture thrown spawn"); } });
  assert.equal(thrown.ok, false);
  assert.ok(thrown.steps.some(step => /fixture thrown spawn/.test(step.detail)));
  for (const options of [{ coverage: true }, { proofs: true }]) {
    assert.equal(runProjectPreflight(resolveProjectPreflight(f.dir, options), { spawn: passing }).ok, false);
  }
  const memoryUnknown = runProjectPreflight(resolveProjectPreflight(f.dir), { spawn: passing, testSlot: { memoryHeadroom: () => undefined } });
  assert.equal(memoryUnknown.ok, false);
  assert.match(memoryUnknown.steps.at(-1)!.detail, /memory headroom unavailable/);
  for (const memory of [NaN, Infinity, 0]) {
    const result = runProjectPreflight(resolveProjectPreflight(f.dir), { spawn: passing, testSlot: { ...f.testSlot, memoryHeadroom: () => memory } });
    assert.equal(result.ok, false);
    assert.match(result.steps.at(-1)!.detail, /memory/);
    assert.equal(result.steps.some(step => step.name === "project:typecheck"), false);
  }
  const slotRefused = runProjectPreflight(resolveProjectPreflight(f.dir), {
    spawn: passing, testSlot: { ...f.testSlot, dir: join(f.dir, "absent-parent"), privateCoordinationRequired: true, privateParentPolicy: "require-entry-protection" },
  });
  assert.equal(slotRefused.ok, false);
  assert.match(slotRefused.steps.at(-1)!.detail, /resource admission refused/);
  const slotThrows = runProjectPreflight(resolveProjectPreflight(f.dir), { spawn: passing, testSlot: { ...f.testSlot, maxConcurrency: 0 } });
  assert.equal(slotThrows.ok, false);
  assert.match(slotThrows.steps.at(-1)!.detail, /worker ceiling/);
  assert.equal(runProjectPreflight(resolveProjectPreflight(REPO_ROOT), { spawn: passing }).ok, false);
  rmSync(join(f.dir, "node_modules/.bin/vitest"));
  assert.equal(resolveProjectPreflight(f.dir).kind, "unavailable");
  f.put("node_modules/.bin/vitest", "stub");
  chmodSync(join(f.dir, "node_modules/.bin/vitest"), 0o755);
  f.put("package.json", "{");
  assert.equal(resolveProjectPreflight(f.dir).kind, "unavailable");
  f.put("package.json", JSON.stringify({ scripts: { ...consoleScripts, typecheck: "echo skipped" } }));
  assert.equal(resolveProjectPreflight(f.dir).kind, "unavailable");
  f.put("package.json", JSON.stringify({ scripts: consoleScripts }));
  f.put(".github/workflows/ci.yml", "jobs: {}");
  assert.equal(resolveProjectPreflight(f.dir).kind, "unavailable");
  f.put(".github/workflows/ci.yml", "jobs: [");
  assert.equal(resolveProjectPreflight(f.dir).kind, "unavailable");
  rmSync(join(f.dir, ".git"), { recursive: true, force: true });
  const unavailable = resolveProjectPreflight(f.dir);
  assert.equal(unavailable.kind, "unavailable");
  let calls = 0;
  const result = runProjectPreflight(unavailable, { spawn: () => { calls++; return passing("", []); } });
  assert.equal(result.ok, false);
  assert.equal(calls, 0);
  assert.match(result.steps[0]!.detail, /unavailable/i);
});

test("W1-T15686 criterion 1: isolated consumer fixture runs its declared quality command from the target checkout and preserves failure", async t => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.git("commit", "--allow-empty", "-m", "test(preflight): isolated consumer quality command");
  const range = { from: "HEAD^", to: "HEAD" };
  const record = `import {appendFileSync} from 'node:fs'; appendFileSync('commands.ndjson', JSON.stringify({file:process.argv[1],args:process.argv.slice(2),cwd:process.cwd()})+'\\n');`;
  // The declared typecheck command is the one real child that fails; its siblings stay green.
  f.put("node_modules/.bin/tsc", `#!${process.execPath}\n${record}\nprocess.stderr.write('isolated typecheck failure'); process.exitCode = 3;`);
  chmodSync(join(f.dir, "node_modules/.bin/tsc"), 0o755);
  const result = runProjectPreflight(resolveProjectPreflight(f.dir), { range, testSlot: f.testSlot });
  assert.equal(result.ok, false);
  const typecheck = result.steps.find(step => step.name === "project:typecheck")!;
  assert.equal(typecheck.ok, false);
  assert.match(typecheck.detail, /isolated typecheck failure/);
  assert.equal(result.steps.find(step => step.name === "project:test:unit")?.ok, true);
  const records = readFileSync(join(f.dir, "commands.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line));
  const ran = records.find(row => row.file === join(f.dir, "node_modules/.bin/tsc"));
  assert.ok(ran, "the target's own declared typecheck binary ran");
  assert.deepEqual(ran.args, ["--noEmit"]);
  assert.ok(records.every(row => row.cwd === f.dir), "every quality command ran in the target checkout");
});

test("W1-T15686 criterion 2: Core preflight keeps its existing command selection and failure behavior", async t => {
  const core = resolveProjectPreflight(REPO_ROOT);
  assert.equal(core.kind, "core");
  let spawned = 0;
  const refused = runProjectPreflight(core, { spawn: () => { spawned++; return passing("", []); } });
  assert.equal(refused.ok, false);
  assert.equal(spawned, 0);
  assert.match(refused.steps[0]!.detail, /Core requires its existing preflight engine/);
  const f = fixture();
  t.after(() => f.cleanup());
  assert.equal(resolveProjectPreflight(f.dir).kind, "consumer");
  const calls: string[][] = [];
  const log = console.log;
  console.log = () => {};
  try {
    assert.equal(await preflightCommand(["--no-fast"], { spawn: (file, args, opts) => {
      calls.push([file, ...args]);
      return passing(file, args, opts);
    } }), 0);
    assert.ok(calls.some(call => call.includes(join(REPO_ROOT, "node_modules/.bin/tsc"))));
    assert.equal(calls.some(call => call.some(arg => /console-parity|scripts\/check-core-/.test(arg))), false);
    const failing = await preflightCommand(["--no-fast"], { spawn: () => ({ status: 7, stdout: "", stderr: "core fixture failure" }) });
    assert.notEqual(failing, 0);
  } finally { console.log = log; }
});

/** The sandbox as it is: an origin and a commit, with no package.json, ci.yml, tsconfig.json or tool. */
function sandbox(t: TestContext, owner = "craigoley") {
  const f = gitRepo({ kind: "sandbox-preflight", scope: t });
  f.addRemote("origin", `https://github.com/${owner}/remudero-sandbox.git`);
  return f;
}

function assertDeclaredEmpty(dir: string, options = {}) {
  const profile = resolveProjectPreflight(dir, options);
  if (profile.kind !== "consumer") assert.fail(JSON.stringify(profile));
  assert.equal(profile.repository, "craigoley/remudero-sandbox");
  assert.deepEqual(profile.commands, []);
  return profile;
}

test("W1-T15863: the remudero-sandbox profile resolves to zero quality commands", t => {
  const f = sandbox(t);
  for (const options of [{}, { ciParity: true }]) assertDeclaredEmpty(f.dir, options);
  // Files that would refuse any profile that read them: the declared-empty one never opens them.
  mkdirSync(join(f.dir, ".github/workflows"), { recursive: true });
  writeFileSync(join(f.dir, "package.json"), "{");
  writeFileSync(join(f.dir, ".github/workflows/ci.yml"), "jobs: [");
  const profile = assertDeclaredEmpty(f.dir, { ciParity: true });
  assert.equal(profile.recordLint, undefined);
  assert.equal(profile.harnessRoot, join(REPO_ROOT, "/"));
});

test("W1-T15863: registered consumer profiles keep their commands beside the sandbox profile", t => {
  assertDeclaredEmpty(sandbox(t).dir);
  const unit = [...consoleChecks, "typecheck", "test:unit"];
  for (const [repo, defaults, parity, tool] of [
    ["remudero-console", unit, [...unit, "build", "test:e2e", "security"], "vitest"],
    ["wreckterra", ["typecheck", "test", "build", "security"], ["typecheck", "test:coverage", "build", "security"], "vite"],
  ] as const) {
    const f = fixture(repo);
    t.after(() => f.cleanup());
    for (const [ciParity, names] of [[false, defaults], [true, parity]] as const) {
      const profile = resolveProjectPreflight(f.dir, { ciParity });
      if (profile.kind !== "consumer") assert.fail(JSON.stringify(profile));
      assert.deepEqual(profile.commands.map(command => command.name), names);
    }
    rmSync(join(f.dir, "node_modules/.bin", tool));
    assert.equal(resolveProjectPreflight(f.dir).kind, "unavailable");
    f.put(`node_modules/.bin/${tool}`, "");
    chmodSync(join(f.dir, "node_modules/.bin", tool), 0o755);
    f.put(".github/workflows/ci.yml", "jobs: {}");
    const undeclared = resolveProjectPreflight(f.dir);
    assert.match(undeclared.kind === "unavailable" ? undeclared.reason : "", /CI declaration missing/);
  }
});

test("W1-T15863: remudero-sandbox under another owner stays unavailable", t => {
  assertDeclaredEmpty(sandbox(t).dir);
  const other = resolveProjectPreflight(sandbox(t, "someone").dir);
  assert.equal(other.kind, "unavailable");
  assert.match(other.kind === "unavailable" ? other.reason : "", /unregistered quality profile: someone\/remudero-sandbox/);
});

test("W1-T15863: sandbox preflight runs commit policy and no target command", t => {
  const f = sandbox(t);
  f.git("commit", "--allow-empty", "-m", "test(preflight): sandbox commit policy");
  const range = { from: "HEAD^", to: "HEAD" };
  // No memory reading at all: a run that asked for admission would refuse.
  const testSlot: TestSlotOptions = { memoryHeadroom: () => undefined };
  const profile = assertDeclaredEmpty(f.dir);
  const calls: string[][] = [];
  const recorded = runProjectPreflight(profile, { range, testSlot, spawn: (file, args, opts) => {
    calls.push([file, ...args]);
    return passing(file, args, opts);
  } });
  assert.equal(recorded.ok, true);
  assert.deepEqual(recorded.steps.map(step => step.name), ["commitlint", "emitter-checks"]);
  assert.ok(calls.some(call => call.includes(join(REPO_ROOT, "node_modules/.bin/commitlint"))));
  assert.deepEqual(calls.filter(call => call[0] !== "git" && call[0] !== process.execPath), []);
  assert.ok(calls.every(call => !call.some(arg => arg.startsWith(join(f.dir, "node_modules")))));
  // The real subprocesses, in a checkout with no package.json of its own.
  const passed = runProjectPreflight(profile, { range, testSlot });
  assert.equal(passed.ok, true, passed.steps.map(step => step.detail).join("\n"));
  f.git("commit", "--allow-empty", "-m", "not a conventional subject");
  const failed = runProjectPreflight(profile, { range, testSlot });
  assert.equal(failed.ok, false);
  assert.equal(failed.steps.find(step => step.name === "commitlint")?.ok, false);
});

test("W1-T15863: sandbox preflight refuses coverage and proof options with the reason named", t => {
  const f = sandbox(t);
  assertDeclaredEmpty(f.dir);
  for (const [options, reason] of [
    [{ coverage: true }, /target declares no coverage command/],
    [{ proofs: true }, /consumer proof discrimination is unavailable/],
  ] as const) {
    const profile = resolveProjectPreflight(f.dir, options);
    assert.equal(profile.kind, "unavailable");
    assert.match(profile.kind === "unavailable" ? profile.reason : "", reason);
    const result = runProjectPreflight(profile, { spawn: passing });
    assert.equal(result.ok, false);
    assert.match(result.steps[0]!.detail, reason);
  }
});

test("W1-T15863: the declared-empty row is reviewed data and registers no suite", () => {
  const file = JSON.parse(readFileSync(join(REPO_ROOT, "contracts/target-profiles.json"), "utf8"));
  assert.deepEqual(file.declaredEmpty, [{ owner: "craigoley", repo: "remudero-sandbox" }]);
  assert.equal(targetDeclaredEmpty("craigoley", "remudero-sandbox"), true);
  assert.equal(targetDeclaredEmpty("craigoley", "remudero-console"), false);
  assert.equal(targetProfileFor("craigoley", "remudero-sandbox"), undefined);
  file.declaredEmpty.push({ owner: "craigoley", repo: "wreckterra" });
  assert.throws(() => parseTargetProfiles(JSON.stringify(file)), /duplicate target row: craigoley\/wreckterra/);
});

/** The argv that the gate, or another run, gives the product's own test script. */
function testScriptArgs(dir: string, script: string, options: Parameters<typeof resolveProjectPreflight>[1],
  rows?: Parameters<typeof resolveProjectPreflight>[2]): string[] {
  const project = resolveProjectPreflight(dir, options, rows);
  assert.equal(project.kind, "consumer", project.kind === "unavailable" ? project.reason : undefined);
  const command = project.kind === "consumer" ? project.commands.find((one) => one.name === script) : undefined;
  assert.ok(command, `${script} is among the commands`);
  return command.args;
}

/** A checkout one commit ahead of the origin/main it was cut from. */
function branched(t: TestContext, repo?: string) {
  const f = fixture(repo);
  t.after(() => f.cleanup());
  f.git("commit", "--allow-empty", "-m", "chore: the base");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  f.git("commit", "--allow-empty", "-m", "feat: the change");
  return f;
}
const WHOLE = ["run", "test:unit", "--", "--maxWorkers=1"];

/** What the command that the gate launches runs for the product's unit suite. */
async function gateRuns(t: TestContext, f: ReturnType<typeof fixture>, flags: string[]): Promise<string[][]> {
  const log = console.log;
  console.log = () => {};
  t.after(() => { console.log = log; });
  const calls: string[][] = [];
  assert.equal(await preflightCommand(flags, { projectRoot: f.dir, projectTestSlot: f.testSlot, spawn: (file, args, opts) => {
    calls.push(unwrapLowPriority(file, args).args);
    return passing(file, args, opts);
  } }), 0);
  return calls.filter((args) => args[1] === "test:unit");
}

test("W1-T20693 criterion 1: the gate asks for the tests the change reaches", async (t) => {
  const f = branched(t);
  assert.deepEqual(await gateRuns(t, f, ["--light"]), [[...WHOLE, "--changed=origin/main"]]);
  assert.deepEqual(await gateRuns(t, f, []), [WHOLE], "only the gate's own flag narrows the suite");
});

test("W1-T20693 criterion 2: without a readable base the whole suite runs", async (t) => {
  const f = branched(t);
  assert.ok((await gateRuns(t, f, ["--light"]))[0]!.includes("--changed=origin/main"), "the control reads its base");
  const tree = f.git("rev-parse", "HEAD^{tree}").trim();
  f.git("update-ref", "refs/remotes/origin/main", f.git("commit-tree", tree, "-m", "chore: an unrelated root").trim());
  assert.deepEqual(await gateRuns(t, f, ["--light"]), [WHOLE], "origin/main shares no commit");
  f.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.deepEqual(await gateRuns(t, f, ["--light"]), [WHOLE], "origin/main is absent");
});

test("W1-T20693 criterion 3: every other run keeps the whole suite", (t) => {
  const f = branched(t);
  for (const options of [{}, { ciParity: true }, { ciParity: true, light: true }]) {
    assert.deepEqual(testScriptArgs(f.dir, "test:unit", options), WHOLE, JSON.stringify(options));
  }
  const covered = branched(t, "wreckterra");
  for (const options of [{ coverage: true }, { coverage: true, light: true }]) {
    assert.deepEqual(testScriptArgs(covered.dir, "test:coverage", options), testScriptArgs(covered.dir, "test:coverage", { coverage: true }));
  }
});

test("W1-T20693 criterion 4: a product without the field is unchanged", (t) => {
  const f = branched(t, "wreckterra");
  assert.deepEqual(resolveProjectPreflight(f.dir, { light: true }), resolveProjectPreflight(f.dir));
});

const LIGHT = ["--", "--changed=origin/main"];

/** The reviewed rows, with the wreckterra row narrowing both its test and its coverage script. Memory only. */
function rowsNarrowingCoverage() {
  const file = JSON.parse(readFileSync(join(REPO_ROOT, "contracts/target-profiles.json"), "utf8"));
  const row = file.targets.find((one: { owner: string; repo: string }) => one.owner === "craigoley" && one.repo === "wreckterra");
  row.preflight.lightArgs = { test: LIGHT, "test:coverage": LIGHT };
  return parseTargetProfiles(JSON.stringify(file));
}

test("W1-T20741 criterion 1: a supplied profile row list decides the light arguments of that call", (t) => {
  const f = branched(t, "wreckterra");
  assert.deepEqual(testScriptArgs(f.dir, "test", { light: true }, rowsNarrowingCoverage()), ["run", "test", ...LIGHT]);
  assert.deepEqual(testScriptArgs(f.dir, "test", { light: true }), ["run", "test"], "the next call reads the reviewed contract");
});

test("W1-T20741 criterion 2: a coverage run under the light flag keeps the whole suite when its profile narrows the coverage script", (t) => {
  const f = branched(t, "wreckterra");
  const rows = rowsNarrowingCoverage();
  assert.deepEqual(testScriptArgs(f.dir, "test", { light: true }, rows), ["run", "test", ...LIGHT], "the control reads the supplied rows");
  for (const options of [{ coverage: true, light: true }, { ciParity: true, light: true }]) {
    assert.deepEqual(testScriptArgs(f.dir, "test:coverage", options, rows), ["run", "test:coverage"], JSON.stringify(options));
  }
});

test("W1-T20741 criterion 3: a call with no profile rows still reads the reviewed contract", (t) => {
  const f = branched(t, "wreckterra");
  assert.deepEqual(testScriptArgs(f.dir, "test", { light: true }), ["run", "test"]);
  assert.deepEqual(testScriptArgs(f.dir, "test:coverage", { coverage: true, light: true }), ["run", "test:coverage"]);
  assert.deepEqual(resolveProjectPreflight(f.dir, { light: true }), resolveProjectPreflight(f.dir, { light: true }, undefined));
});
