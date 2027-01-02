import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { readsMergeBase, resolveProjectPreflight, runProjectPreflight } from "#src/lib/ci-project-preflight.js";
import type { PreflightSpawn } from "#src/lib/commit-message.js";
import { unwrapLowPriority, type TestSlotOptions } from "#src/lib/test-slot.js";
import { makeTempDir } from "#src/lib/tmp.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const CHANGED = "tests/unit/changed.test.ts";
const UNCHANGED = "tests/unit/unchanged.test.ts";
const WHOLE = ["run", "test:unit", "--", "--maxWorkers=1"];
const consoleScripts = {
  typecheck: "tsc --noEmit", "test:unit": "vitest run tests/unit",
  build: "next build", "test:e2e": "playwright test",
};
const consoleChecks = ["check-plan-dependencies", "check-core-contract-compatibility", "check-core-write-parity", "check-core-read-contract"];

/** The environment preopen-gate.yml gives the gate: env -i HOME LANG PATH, with safe.directory '*'. */
function scrubbedEnv(t: TestContext): NodeJS.ProcessEnv {
  const home = makeTempDir("gate-home");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, ".gitconfig"), "[safe]\n\tdirectory = *\n");
  return { PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`, LANG: "C.UTF-8", HOME: home };
}

function scrubbedGit(dir: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return spawnSync("git", args, { cwd: dir, env, encoding: "utf8" });
}

/** A console checkout whose branch adds one test file after origin/main. The vitest here is a STUB, not the package. */
function fixture(t: TestContext) {
  const f = gitRepo({ kind: "gate-scrubbed-env" });
  t.after(() => f.cleanup());
  f.addRemote("origin", "https://github.com/craigoley/remudero-console.git");
  const put = (path: string, text: string) => {
    mkdirSync(join(f.dir, path, ".."), { recursive: true });
    writeFileSync(join(f.dir, path), text);
  };
  put("package.json", JSON.stringify({ type: "module", scripts: consoleScripts }));
  put("tsconfig.json", "{}");
  const commands = Object.keys(consoleScripts).map(name => `npm run ${name}`);
  commands.push(...consoleChecks.map(name => `node scripts/${name}.mjs`), "npm audit --audit-level=high");
  put(".github/workflows/ci.yml", `jobs:\n  quality:\n    steps:\n${commands.map(run => `      - run: ${run}`).join("\n")}\n`);
  for (const name of consoleChecks) put(`scripts/${name}.mjs`, "");
  for (const name of ["tsc", "vitest", "vite", "next", "playwright"]) {
    // The vitest stub asks git for the changed files as vitest --changed does, and prints them.
    const body = name === "vitest"
      ? `import {spawnSync} from 'node:child_process';
const r = spawnSync('git', ['-C', process.cwd(), 'diff', '--name-only', 'origin/main...HEAD'], {encoding: 'utf8'});
if (r.status !== 0) { process.stderr.write(r.stderr); process.exit(r.status ?? 1); }
process.stdout.write(r.stdout);`
      : "";
    put(`node_modules/.bin/${name}`, `#!${process.execPath}\n${body}`);
    chmodSync(join(f.dir, "node_modules/.bin", name), 0o755);
  }
  put(UNCHANGED, "// unchanged\n");
  f.git("add", "-A");
  f.git("commit", "-m", "chore: the base");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  put(CHANGED, "// changed\n");
  f.git("add", "-A");
  f.git("commit", "-m", "test: the change");
  const testSlot: TestSlotOptions = {
    dir: join(f.dir, "slots"), slots: 1, memoryBytes: 512 * 1024 ** 2,
    memoryHeadroom: () => 4 * 1024 ** 3, load: () => ({ cores: 1, load1: 0 }), waitBoundMs: 0,
  };
  return { ...f, testSlot };
}

async function testArgv(f: ReturnType<typeof fixture>, light: boolean): Promise<string[]> {
  const calls: string[][] = [];
  const spawn: PreflightSpawn = (file, args) => {
    calls.push(unwrapLowPriority(file, args).args);
    return { status: 0, stdout: "", stderr: "" };
  };
  const profile = resolveProjectPreflight(f.dir, { light: light && await readsMergeBase(f.dir) });
  assert.equal(profile.kind, "consumer");
  assert.equal(runProjectPreflight(profile, { testSlot: f.testSlot, spawn }).ok, true);
  return calls.find(args => args[1] === "test:unit")!;
}

test("W1-T20754 criterion 1: the merge base and the changed-file list are read under the gate's scrubbed environment", (t) => {
  const f = fixture(t);
  const env = scrubbedEnv(t);
  const base = scrubbedGit(f.dir, env, "merge-base", "origin/main", "HEAD");
  assert.equal(base.status, 0, base.stderr);
  assert.equal(base.stdout.trim(), f.git("rev-parse", "origin/main"));
  const diff = scrubbedGit(f.dir, env, "diff", "--name-only", "origin/main...HEAD");
  assert.equal(diff.status, 0, diff.stderr);
  assert.deepEqual(diff.stdout.trim().split("\n"), [CHANGED]);
});

test("W1-T20754 criterion 2: a changed-file run under the scrubbed environment names only the changed test", (t) => {
  const f = fixture(t);
  // node_modules/.bin/vitest is a fixture stub; real Vitest needs a consumer checkout that installs it.
  const run = spawnSync(join(f.dir, "node_modules/.bin/vitest"), ["run", "--changed=origin/main"],
    { cwd: f.dir, env: scrubbedEnv(t), encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /tests\/unit\/changed\.test\.ts/);
  assert.doesNotMatch(run.stdout, /unchanged\.test\.ts/);
});

test("W1-T20754 criterion 3: the light gate's test argv narrows only when the base is shared", async (t) => {
  const f = fixture(t);
  assert.equal(await readsMergeBase(f.dir), true);
  assert.deepEqual(await testArgv(f, true), [...WHOLE, "--changed=origin/main"]);
});

test("W1-T20754 criterion 4: a run without a readable base or without the light flag keeps the whole suite", async (t) => {
  const f = fixture(t);
  assert.deepEqual(await testArgv(f, false), WHOLE, "no light flag");
  f.git("update-ref", "-d", "refs/remotes/origin/main");
  assert.equal(await readsMergeBase(f.dir), false);
  assert.deepEqual(await testArgv(f, true), WHOLE, "no readable base");
});
