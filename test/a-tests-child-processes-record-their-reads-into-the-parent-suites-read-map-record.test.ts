/**
 * W1-T12536 — a suite's node children record what they read, and the suite's own record holds it.
 *
 * Criteria 1 and 2 run a real suite process under the real preload, so the wiring from tmp-hygiene.ts to the merged
 * record is under test. The launches that must stay UNKNOWN run against a hook installed in this process.
 */
import assert from "node:assert/strict";
import child from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { hookableNodeOptions, installReadMap, recordFileName, type ReadMapHandle, type ReadRecord } from "#test/setup/read-map.js";

const TSX = import.meta.resolve("tsx");
const PRELOAD = join(REPO_ROOT, "test", "setup", "tmp-hygiene.ts");
/** The JSON module the fixture's scripts import, in a constant: this file's own text carries no relative specifier. */
const MODULE = "../deploy/module.json";
const SUITE = "test/parent.test.ts";
const READ = 'require("node:fs").readFileSync("deploy/child.json");';

interface Fixture {
  root: string;
  records: string;
  put(path: string, text: string): void;
  /** Runs `body` as the fixture's suite, in a process of its own under the suite preload. */
  suite(body: string): ReadRecord;
}

async function withFixture(run: (fx: Fixture) => void | Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}read-map-child-`));
  const records = join(root, "records");
  const put = (path: string, text: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  put("package.json", '{"type":"module"}\n');
  put("deploy/child.json", "{}\n");
  put("deploy/module.json", '{"x":1}\n');
  put("plan/tasks.d/a.yaml", "a: 1\n");
  try {
    await run({
      root, records, put,
      suite(body) {
        put(SUITE, body);
        const env: NodeJS.ProcessEnv = { ...process.env, RMD_READ_MAP_DIR: records, RMD_READ_MAP_ROOT: root };
        delete env.NODE_TEST_CONTEXT;
        env.NODE_V8_COVERAGE = undefined;
        const ran = child.spawnSync(process.execPath, ["--import", TSX, "--import", PRELOAD, SUITE], { cwd: root, encoding: "utf8", env });
        assert.equal(ran.status, 0, ran.stderr);
        assert.deepEqual(readdirSync(records), [recordFileName(SUITE)], "a child's record never joins the suites' records");
        return JSON.parse(readFileSync(join(records, recordFileName(SUITE)), "utf8")) as ReadRecord;
      },
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The record left by launches made while this process holds the hook for `fx`'s suite. */
async function launching(fx: Fixture, launch: (env: NodeJS.ProcessEnv, map: ReadMapHandle) => unknown): Promise<ReadRecord> {
  const map = await installReadMap({ dir: fx.records, root: fx.root, suite: SUITE });
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_READ_MAP_DIR: fx.records, RMD_READ_MAP_ROOT: fx.root };
  delete env.NODE_OPTIONS;
  try {
    await launch(env, map);
  } finally {
    map.restore();
    map.flush();
  }
  const record = JSON.parse(readFileSync(join(fx.records, recordFileName(SUITE)), "utf8")) as ReadRecord;
  rmSync(fx.records, { recursive: true });
  return record;
}

test("W1-T12536 criterion 1: a node child's reads and listings, and its own node child's, are in the parent suite's record", async () => {
  await withFixture((fx) => {
    fx.put("scripts/grandchild.cjs", 'process.on("exit", () => require("node:fs").readFileSync("deploy/grandchild.json"));');
    fx.put("deploy/grandchild.json", "{}\n");
    fx.put("scripts/child.mjs", [
      'import { readFileSync, readdirSync } from "node:fs";',
      'import { execFileSync } from "node:child_process";',
      `import module from ${JSON.stringify(MODULE)} with { type: "json" };`,
      'readFileSync("deploy/child.json");',
      'readdirSync("plan/tasks.d");',
      'execFileSync(process.execPath, ["scripts/grandchild.cjs"]);',
      'console.log(module.x, Object.keys(process.env).filter((key) => /^NODE_OPTIONS$|^RMD_READ_MAP_(?:PARENT|CHILD)/.test(key)).length);',
    ].join("\n"));
    const record = fx.suite([
      'import assert from "node:assert/strict";',
      'import { execFileSync } from "node:child_process";',
      "delete process.env.NODE_OPTIONS;",
      '// The child sees none of the variables the hook added.',
      'assert.equal(execFileSync(process.execPath, ["scripts/child.mjs"], { encoding: "utf8" }), "1 0\\n");',
    ].join("\n"));
    assert.equal(record.suite, SUITE);
    for (const path of ["deploy/child.json", "deploy/module.json", "deploy/grandchild.json", "package.json"]) {
      assert.ok(record.reads.includes(path), `${path} is missing from ${record.reads.join(", ")}`);
    }
    assert.ok(record.listed.includes("plan/tasks.d"));
  });
});

test("W1-T12536 criterion 1: every launch API that can start node hands its child's reads to the suite", async () => {
  await withFixture(async (fx) => {
    const args = ["-e", READ];
    const closed = (started: child.ChildProcess) => new Promise((done) => started.once("close", done));
    fx.put("scripts/forked.cjs", READ);
    const launches: Record<string, (env: NodeJS.ProcessEnv) => unknown> = {
      spawnSync: (env) => child.spawnSync(process.execPath, args, { cwd: fx.root, env }),
      execFileSync: (env) => child.execFileSync(process.execPath, args, { cwd: fx.root, env }),
      spawn: (env) => closed(child.spawn(process.execPath, args, { cwd: fx.root, env })),
      "execFile with a callback": (env) => new Promise((done) => child.execFile(process.execPath, args, { cwd: fx.root, env }, done)),
      "execFile promisified": (env) => promisify(child.execFile)(process.execPath, args, { cwd: fx.root, env }),
      fork: (env) => closed(child.fork(join(fx.root, "scripts/forked.cjs"), { cwd: fx.root, env, execArgv: [] })),
      "a bare node on PATH": (env) => child.execFileSync("node", args, { cwd: fx.root, env: { ...env, PATH: ["/nowhere", dirname(process.execPath)].join(delimiter) } }),
      "a caller's own NODE_OPTIONS": (env) => assert.equal(
        child.execFileSync(process.execPath, ["-e", `${READ} process.stdout.write(process.env.NODE_OPTIONS)`], { cwd: fx.root, encoding: "utf8", env: { ...env, NODE_OPTIONS: "--no-warnings" } }), "--no-warnings"),
      "a tsx child": (env) => child.execFileSync(process.execPath, ["--import", TSX, "-e", READ], { cwd: fx.root, env }),
    };
    for (const [name, launch] of Object.entries(launches)) {
      const record = await launching(fx, launch);
      assert.ok(record.reads.includes("deploy/child.json"), `${name}: ${record.reads.join(", ")}`);
      assert.equal(record.unknownDescriptors, false, name);
    }
  });
});

test("W1-T12536 criterion 1: the JSON modules and package scopes a tsx child loads off the main thread are credited too", async () => {
  await withFixture(async (fx) => {
    fx.put("scripts/package.json", '{"type":"module"}\n');
    fx.put("scripts/typed.ts", `import value from ${JSON.stringify(MODULE)} with { type: "json" };\nconst x: number = value.x;\nvoid x;\n`);
    mkdirSync(join(fx.root, "cache"));
    const record = await launching(fx, (env) => child.execFileSync(process.execPath, ["--import", TSX, "scripts/typed.ts"], {
      // An empty cache makes tsx compile the file, in esbuild's worker thread.
      cwd: fx.root, env: { ...env, TMPDIR: join(fx.root, "cache") },
    }));
    for (const path of ["deploy/module.json", "scripts/package.json"]) assert.ok(record.reads.includes(path), path);
    assert.equal(record.unknownDescriptors, false);
  });
});

test("W1-T12536 criterion 2: a suite whose children all recorded stays known, and one unobserved child makes it unknown", async () => {
  await withFixture((fx) => {
    const node = `execFileSync(process.execPath, ["-e", ${JSON.stringify(READ)}]);`;
    const head = 'import { execFileSync } from "node:child_process";\ndelete process.env.NODE_OPTIONS;\n';
    const known = fx.suite(`${head}${node}\n${node}`);
    assert.ok(known.reads.includes("deploy/child.json"));
    assert.equal(known.unknownDescriptors, false);
    rmSync(fx.records, { recursive: true });
    assert.equal(fx.suite(`${head}${node}\nexecFileSync("true");`).unknownDescriptors, true);
    // node:test bound spawn before the hook was installed, so its runner's child reaches no patched entry point.
    fx.put("empty.test.cjs", "");
    rmSync(fx.records, { recursive: true });
    const runner = 'import { run } from "node:test";\ndelete process.env.NODE_TEST_CONTEXT;\nfor await (const event of run({ files: ["empty.test.cjs"] })) void event;';
    assert.equal(fx.suite(runner).unknownDescriptors, true);
  });
});

test("W1-T12536 criterion 2: a child that is not node, skips the hook, drops the environment or leaves no record is unknown", async () => {
  await withFixture(async (fx) => {
    const recorded = (env: NodeJS.ProcessEnv) => child.execFileSync(process.execPath, ["-e", READ], { cwd: fx.root, env });
    assert.equal((await launching(fx, recorded)).unknownDescriptors, false, "control: this child alone is known");
    const shims = join(fx.root, "shims");
    fx.put("shims/node", `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} "$@"\n`);
    chmodSync(join(shims, "node"), 0o755);
    fx.put("empty.cjs", "");
    const run = (args: string[], options: child.SpawnSyncOptions, file = process.execPath) => child.spawnSync(file, args, { cwd: fx.root, ...options });
    const launches: Record<string, (env: NodeJS.ProcessEnv) => unknown> = {
      "another program": (env) => run([], { env }, "true"),
      "a shell": (env) => child.execSync("true", { env }),
      "node through a shell": (env) => run(["-e", "0"], { env, shell: true }),
      "a node shim on PATH": (env) => run(["-e", "0"], { env: { ...env, PATH: `${shims}${delimiter}${env.PATH}` } }, "node"),
      "no node on PATH": (env) => run(["-e", "0"], { env: { ...env, PATH: "/nowhere" } }, "node"),
      "a missing program": (env) => run([], { env }, join(fx.root, "absent")),
      "a dropped environment": () => run(["-e", READ], { env: { PATH: process.env.PATH } }),
      "another records directory": (env) => run(["-e", READ], { env: { ...env, RMD_READ_MAP_DIR: join(fx.root, "elsewhere") } }),
      "a preload that runs before the hook": (env) => run(["--require", "./empty.cjs", "-e", "0"], { env }),
      "that preload in NODE_OPTIONS": (env) => run(["-e", "0"], { env: { ...env, NODE_OPTIONS: "--require ./empty.cjs" } }),
      "node's own test runner": (env) => run(["--test", "empty.cjs"], { env: { ...env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined } }),
      "a killed child": (env) => assert.equal(run(["-e", 'process.kill(process.pid, "SIGKILL")'], { env }).signal, "SIGKILL"),
      "a child that never ran": (env) => assert.equal(run(["-e", "0"], { env, cwd: join(fx.root, "absent") }).status, null),
    };
    for (const [name, launch] of Object.entries(launches)) {
      assert.equal((await launching(fx, (env) => { recorded(env); launch(env); })).unknownDescriptors, true, name);
    }
    const running = await launching(fx, async (env, map) => {
      const started = child.spawn(process.execPath, ["-e", 'process.stdin.resume(); process.stdout.write("up")'], { cwd: fx.root, env, stdio: ["pipe", "pipe", "inherit"] });
      const exited = new Promise((done) => started.once("exit", done));
      await new Promise((up) => started.stdout.once("data", up));
      map.flush();
      started.stdin.end();
      assert.equal(await exited, 0, "a child that outlives the flush still exits as it would have");
    });
    assert.equal(running.unknownDescriptors, true, "a child still running at the flush");
  });
});

test("W1-T12536 criterion 3: invariant:unknown-stays-unknown — a child read the hook cannot credit leaves the suite unknown", async () => {
  await withFixture(async (fx) => {
    const eval_ = (code: string) => (env: NodeJS.ProcessEnv) =>
      child.execFileSync(process.execPath, ["-e", code], { cwd: fx.root, env: { ...env, NODE_TEST_CONTEXT: undefined, NODE_V8_COVERAGE: undefined }, stdio: ["ignore", "ignore", "inherit"] });
    fx.put("empty.test.cjs", "");
    const launches: Record<string, (env: NodeJS.ProcessEnv) => unknown> = {
      "a worker thread's read": eval_(`new (require("node:worker_threads").Worker)(${JSON.stringify(READ)}, { eval: true });`),
      "an esbuild build": eval_(`const { buildSync } = require(${JSON.stringify(join(REPO_ROOT, "node_modules/esbuild"))}); buildSync({ entryPoints: ["empty.test.cjs"], write: false });`),
      "a grandchild that is not node": eval_('require("node:child_process").execFileSync("true");'),
      "a grandchild that left no record": eval_('require("node:child_process").spawnSync(process.execPath, ["-e", "process.abort()"]);'),
      "a glob": eval_('require("node:fs").globSync("deploy/*");'),
      "a descriptor opened by its parent": (env) => child.execFileSync(process.execPath, ["-e", "require('node:fs').readFileSync(0)"], { cwd: fx.root, env, input: "x" }),
      "the test runner's own child": eval_('require("node:test").run({ files: ["empty.test.cjs"] }).resume();'),
    };
    for (const [name, launch] of Object.entries(launches)) {
      assert.equal((await launching(fx, launch)).unknownDescriptors, true, name);
    }

    // A record that another process wrote, or that is not whole, credits nothing.
    const forge = (change: (record: Record<string, unknown>) => string) => (env: NodeJS.ProcessEnv) => {
      child.execFileSync(process.execPath, ["-e", READ], { cwd: fx.root, env });
      const dir = readdirSync(tmpdir()).find((name) => name.startsWith(`rmd-test-read-map-children-${process.pid}-`));
      assert.ok(dir, "the child record directory exists until the suite flushes");
      const path = join(tmpdir(), dir, readdirSync(join(tmpdir(), dir))[0]!);
      writeFileSync(path, change(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>));
    };
    assert.equal((await launching(fx, forge((r) => JSON.stringify(r)))).unknownDescriptors, false, "control: the record as written");
    assert.equal((await launching(fx, forge((r) => JSON.stringify({ ...r, ppid: 1 })))).unknownDescriptors, true);
    assert.equal((await launching(fx, forge((r) => JSON.stringify({ ...r, suite: "test/other.test.ts" })))).unknownDescriptors, true);
    assert.equal((await launching(fx, forge((r) => JSON.stringify(r).slice(0, 20)))).unknownDescriptors, true);
  });
});

test("W1-T12536 criterion 3: what a child reads through a link or a copy is credited, not lost", async () => {
  await withFixture(async (fx) => {
    const outside = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}read-map-link-`));
    try {
      symlinkSync(fx.root, join(outside, "repo"));
      const linked = await launching(fx, (env) => child.execFileSync(process.execPath, ["-e", [
        'const fs = require("node:fs");',
        'fs.existsSync("repo/deploy/child.json"); fs.existsSync("repo/deploy/absent.json");',
        'fs.copyFileSync("repo/deploy/module.json", "copy.json"); fs.cpSync("repo/plan", "plan", { recursive: true });',
      ].join("\n")], { cwd: outside, env }));
      for (const path of ["deploy/child.json", "deploy/absent.json", "deploy/module.json"]) assert.ok(linked.reads.includes(path), path);
      assert.ok(linked.listed.includes("plan/**"));
      assert.equal(linked.unknownDescriptors, false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });
});

test("only node options the hook can observe under are followed", () => {
  for (const argv of [[], ["x.mjs", "--require"], ["--import", "tsx", "x.ts"], ["--input-type=module", "-e", "--test"], ["--max-old-space-size=64", "x.mjs"], ["--", "--test"], ["-"]]) {
    assert.equal(hookableNodeOptions(argv), true, argv.join(" "));
  }
  for (const argv of [["-r", "x"], ["--test"], ["--import", "tsx", "--env-file=.env", "x"], ["--permission", "x"], ["--watch", "x"], ["--unheard-of", "x"]]) {
    assert.equal(hookableNodeOptions(argv), false, argv.join(" "));
  }
});
