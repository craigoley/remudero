import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  CENSUS_COUNTS_LOG_ENV, FAST_GATE_STEPS, createPreflightStepLog, runPreflightFast, type FastGateStep,
} from "#src/lib/ci-parity.js";
import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { defaultProbe } from "#src/lib/host-memory-ledger.js";
import { LEDGER_STEP_FACTS_ENV, ownLedgerStepFacts } from "#src/lib/ledger-step-facts.js";
import { aheadCommands, startAheadChecks } from "#src/lib/preflight-ahead.js";
import { preflightCommand } from "#test/helpers/run-task-test.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const step = (job: string, over: Partial<FastGateStep> = {}): FastGateStep =>
  ({ job, script: job, reason: "fixture", ciJob: "ci", ciCheck: job, ...over }) as FastGateStep;

/** A tree whose npm scripts are the given one-line programs, and what each run of them noted. */
function tree(t: TestContext, programs: Record<string, string>) {
  const root = ownedFixtureDir(t, "preflight-ahead").dir, noted = join(root, "noted");
  const scripts: Record<string, string> = {};
  for (const [name, program] of Object.entries(programs)) {
    writeFileSync(join(root, `${name}.cjs`), `const note = (text) => require("node:fs").appendFileSync(${JSON.stringify(noted)}, text + "\\n");\n${program}\n`);
    scripts[name] = `node ${name}.cjs`;
  }
  const packageJsonText = JSON.stringify({ name: "remudero", scripts });
  writeFileSync(join(root, "package.json"), packageJsonText);
  return { root, packageJsonText, noted: () => (existsSync(noted) ? readFileSync(noted, "utf8").split("\n").filter(Boolean) : []) };
}

const refuse: PreflightSpawn = (file, args) => assert.fail(`ran in its own place: ${file} ${args.join(" ")}`);
const until = async (what: string, holds: () => boolean) => {
  for (const end = Date.now() + 60_000; !holds() && Date.now() < end;) await new Promise((done) => setTimeout(done, 20));
  assert.ok(holds(), what);
};

test("a fast check started ahead runs once, and the gate reads its own exit and output", (t) => {
  const { root, packageJsonText, noted } = tree(t, {
    good: "note('good'); console.log('fine');",
    bad: "note('bad'); console.log('on stdout'); console.error('on stderr'); process.exitCode = 3;",
  });
  const steps = [step("good", { retainSuccessOutput: true }), step("bad")];
  const ahead = startAheadChecks(root, { steps, packageJsonText, spawn: refuse });
  const result = runPreflightFast(root, { steps, packageJsonText, spawn: ahead.spawn });
  const answered = ahead.stop();
  assert.equal(result.ok, false);
  assert.deepEqual(result.steps.map(({ name, ok }) => [name, ok]), [["good", true], ["bad", false]]);
  assert.match(result.steps[1]!.detail, /on stdout[\s\S]*on stderr/);
  assert.deepEqual(noted().sort(), ["bad", "good"], "each ran once");
  assert.deepEqual(answered.map(({ command }) => command), ["npm run --silent good", "npm run --silent bad"]);
  assert.ok(answered.every(({ ms }) => ms > 0));
});

test("the checks started ahead are the gate's own, except those whose cost it compares", (t) => {
  const log = createPreflightStepLog(join(ownedFixtureDir(t, "preflight-ahead").dir, "steps.ndjson"));
  const said = t.mock.method(console, "log", () => {});
  const line = (file: string, args: readonly string[]) => [file, ...args].join(" ");
  const compared = FAST_GATE_STEPS.filter(({ boundMs }) => boundMs !== undefined).map(({ script }) => line("npm", ["run", "--silent", script]));
  for (const light of [true, false]) {
    const before = said.mock.callCount(), ahead = aheadCommands(REPO_ROOT, { light, stepLog: log });
    assert.equal(said.mock.callCount(), before, "asking which commands there are prints nothing");
    const asked: string[] = [];
    runPreflightFast(REPO_ROOT, { light, spawn: (file, args) => { asked.push(line(file, args)); return { status: 0, stdout: "", stderr: "" }; } });
    assert.ok(compared.length > 0 && ahead.length > 5, "both kinds are there");
    assert.deepEqual(ahead.map(({ file, args }) => line(file, args)), asked.filter((command) => !compared.includes(command)), light ? "the light gate" : "the full gate");
    assert.equal(ahead.some(({ args }) => args.includes("scripts/list-rule-suites.mjs")), !light, "the full gate's rule suites too");
    if (light) assert.deepEqual(ahead[0]!.set, { [CENSUS_COUNTS_LOG_ENV]: log.path, [LEDGER_STEP_FACTS_ENV]: ownLedgerStepFacts() ?? "" },
      "the census counts go to the gate's step log, and its step count gets the harness's own file");
  }
  assert.equal(existsSync(log.path), false, "asking records none of them as run");
});

test("a check whose ahead result is missing or unreadable runs in its own place", (t) => {
  const { root, packageJsonText } = tree(t, { one: "" });
  const steps = [step("one")], said: string[] = [];
  t.mock.method(console, "error", (text: unknown) => { said.push(String(text)); });
  const run = (program: string) => {
    const runner = join(root, "runner.mjs"), inPlace: string[] = [];
    writeFileSync(runner, program);
    const ahead = startAheadChecks(root, { steps, packageJsonText, runner, spawn: (_file, args) => {
      inPlace.push(args.at(-1)!);
      return { status: 0, stdout: "", stderr: "" };
    } });
    const result = runPreflightFast(root, { steps, packageJsonText, spawn: ahead.spawn });
    assert.deepEqual(ahead.stop(), [], "nothing was answered ahead");
    assert.equal(result.ok, true);
    return inPlace;
  };
  assert.deepEqual(run("process.exit(1);"), ["one"], "a runner that ended");
  assert.deepEqual(run(`import { writeFileSync } from "node:fs"; writeFileSync(process.argv[2] + "/0.json", "{");`), ["one"], "a torn result");
  assert.match(said.join("\n"), /could not be read/);
});

test("ending the gate ends the checks still running, and leaves nothing behind", async (t) => {
  const { root, packageJsonText, noted } = tree(t, { long: "note(process.pid); setInterval(() => {}, 1000);" });
  const steps = [step("long")], before = process.env.TMPDIR, own = ownedFixtureDir(t, "preflight-ahead").dir;
  process.env.TMPDIR = own;
  t.after(() => { if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before; });
  const ahead = startAheadChecks(root, { steps, packageJsonText, spawn: refuse });
  await until("it started", () => noted().length > 0);
  const pid = Number(noted()[0]);
  assert.deepEqual(ahead.stop(), []);
  await until("it ended", () => defaultProbe(pid).state === "gone");
  assert.deepEqual(readdirSync(own).filter((name) => name.includes("preflight-ahead")), []);
});

test("rmd preflight --ahead starts the fast checks before the type check and hands them to the fast tier", async (t) => {
  t.mock.method(console, "log", () => {});
  const said: string[] = [], order: string[] = [];
  t.mock.method(console, "error", (text: unknown) => { said.push(String(text)); });
  t.mock.method(process.stderr, "write", () => true);
  const answer = { status: 0, stdout: "", stderr: "" };
  const spawn: PreflightSpawn = (file, args) => { order.push(file.endsWith("tsc") ? "type check" : `in place: ${args.at(-1)}`); return answer; };
  const run = async (flags: string[]) => {
    order.length = 0;
    await preflightCommand(flags, { spawn, projectRoot: REPO_ROOT, startAhead: (_root, opts) => {
      order.push(`start, light: ${opts?.light}`);
      return {
        spawn: (_file, args) => { order.push(`ahead: ${args.at(-1)}`); return answer; },
        stop: () => { order.push("stop"); return [{ command: "npm run --silent claims", ms: 21_600 }]; },
      };
    } });
    return [...order];
  };
  const ran = await run(["--light", "--ahead"]);
  assert.equal(ran[0], "start, light: true");
  assert.ok(ran.indexOf("type check") > 0 && ran.indexOf("type check") < ran.indexOf("ahead: claims"), ran.join(", "));
  assert.ok(ran.indexOf("stop") > ran.indexOf("ahead: claims"));
  assert.ok(said.some((line) => line.includes("npm run --silent claims (21600 ms)")), "and says what ran beside it");
  for (const flags of [["--light"], ["--ahead", "--no-fast"]]) {
    assert.ok(!(await run(flags)).some((entry) => entry.startsWith("start") || entry.startsWith("ahead")), flags.join(" "));
  }
});

test("the hosted pre-open gate asks for its fast checks beside the type check", () => {
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/preopen-gate.yml"), "utf8");
  const asked = workflow.split("\n").filter((line) => line.includes("bin/rmd preflight"));
  assert.equal(asked.length, 1);
  assert.match(asked[0]!, / --light --ahead /);
});
