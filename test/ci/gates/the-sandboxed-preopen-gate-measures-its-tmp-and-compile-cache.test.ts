import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { defaultRunGate, gateProgress, preopenGateLedgerFields, readPreflightStepLog, runPreopenGate } from "#src/lib/preopen-gate.js";
import { compileCacheSize, createGateSandboxMetrics, parseGateSandboxMeasurement, privateTmpBytes, tsxCacheRoot } from "#src/lib/gate-sandbox-metrics.js";
import { preflightCommand, preflightSummaryTarget } from "#src/run-task.js";
import { repoRoot } from "#test/helpers/repo-root.js";

const cost = {
  tmp_peak_bytes: 5 * 1024 * 1024,
  tmp_peak_scope: "boundary-sampled",
  compile_cache: { files_start: 2, files_end: 8, bytes_start: 100, bytes_end: 900, start_scope: "after-module-load" },
  max_rss_kb: 1234,
  cpu_ms: 12.5,
  resource_scope: "preflight-process",
};

async function childGate(exit: number, measurement?: unknown, writeSummary = true, maintainedLauncher = false) {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w9739-child-"));
  mkdirSync(join(dir, "bin"));
  const launcher = join(dir, "bin", "rmd");
  const sandbox = join(dir, "sandbox");
  try {
    writeFileSync(launcher, `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);\n` +
      (maintainedLauncher ? `if(!args.includes('--sandbox-metrics'))process.exit(23);\n` : "") +
      (writeSummary ? `fs.writeFileSync(args[args.indexOf('--summary-file')+1],JSON.stringify({finishedAt:new Date().toISOString(),steps:[{name:'fixture-check',ok:${exit === 0}}],sandboxMetrics:${JSON.stringify(measurement)}}));\n` : "") +
      `process.exit(${exit});\n`);
    writeFileSync(sandbox, `#!${process.execPath}\nconst cp=require('node:child_process');const a=process.argv.slice(2);const at=a.indexOf('--');const r=cp.spawnSync(a[at+1],a.slice(at+2),{stdio:'inherit'});process.exit(r.status??128);\n`);
    chmodSync(launcher, 0o755);
    chmodSync(sandbox, 0o755);
    return await runPreopenGate(dir, {
      runGate: cwd => defaultRunGate(cwd, maintainedLauncher ? undefined : launcher, () => {}, {}, {
        harnessRoot: dir,
        parentEnv: { ...process.env, RMD_PREOPEN_GATE: "full" },
        contain: () => ({ mode: "sandboxed", file: sandbox, argv: ["--"] }),
      }),
      runPushGate: async () => ({ kind: "skipped", reason: "fixture has no remote" }),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T9739: a sandboxed gate row names its tmp peak, compile cache and child cost", async () => {
  const result = await childGate(0, { sandbox: cost }, true, true);
  assert.equal(result.kind, "pass");
  assert.deepEqual(preopenGateLedgerFields(result).sandbox, cost);
  assert.equal(preopenGateLedgerFields(result).sandbox_unmeasured, undefined);
  const failed = await childGate(1, { sandbox: cost });
  assert.equal(failed.kind, "fail");
  assert.deepEqual(failed.kind === "fail" && failed.failedSteps, ["fixture-check"]);
  assert.deepEqual(preopenGateLedgerFields(failed).sandbox, cost);
  const pushRefused = await runPreopenGate("/fixture", {
    runGate: async () => ({ exitCode: 0, containment: "sandboxed", sandboxMetrics: { sandbox: cost as never } }),
    runPushGate: async () => ({ kind: "refused", detail: "fixture push refusal" }),
  });
  assert.equal(pushRefused.kind, "fail");
  assert.deepEqual(preopenGateLedgerFields(pushRefused).sandbox, cost);
});

test("W1-T9739: an unmeasured sandbox is named, never zero", async () => {
  for (const [exit, measurement, summary] of [
    [0, undefined, false], [0, { sandbox_unmeasured: "cache enumeration incomplete" }, true],
    [1, undefined, true], [3, undefined, false],
    [0, { sandbox: { ...cost, tmp_peak_bytes: -1 } }, true],
  ] as const) {
    const result = await childGate(exit, measurement, summary);
    assert.equal(result.kind, exit === 0 ? "pass" : exit === 1 ? "fail" : "unmeasured");
    const fields = preopenGateLedgerFields(result);
    assert.equal(fields.sandbox, undefined);
    assert.equal(typeof fields.sandbox_unmeasured, "string");
    assert.ok(String(fields.sandbox_unmeasured).length > 0);
  }
});

test("W1-T9739: boundary sampling preserves returned values and thrown gate errors", () => {
  const samples = [10, 50, 20, 30], sizes = [{ files: 2, bytes: 100 }, { files: 8, bytes: 900 }];
  const sampler = createGateSandboxMetrics({ tmp: () => samples.shift()!, cache: () => sizes.shift()!, usage: () => ({ maxRSS: 2048, userCPUTime: 12_000, systemCPUTime: 500 }) });
  const sentinel = {};
  assert.equal(sampler.observe(() => sentinel), sentinel);
  assert.throws(() => sampler.observe(() => { throw Error("gate failed"); }), /gate failed/);
  assert.deepEqual(sampler.finish(), { sandbox: { ...cost, tmp_peak_bytes: 50, max_rss_kb: 2048 } });
});

test("W1-T9739: partial, unreadable and non-finite samplers stay explicitly unmeasured", () => {
  const good = { tmp: () => 1, cache: () => ({ files: 1, bytes: 2 }), usage: () => ({ maxRSS: 3, userCPUTime: 4, systemCPUTime: 5 }) };
  for (const source of [
    { tmp: () => { throw Error("tmp unreadable"); } }, { tmp: () => NaN },
    { cache: () => { throw Error("cache unreadable"); } }, { cache: () => ({ files: Infinity, bytes: 1 }) },
    { usage: () => { throw Error("usage unreadable"); } }, { usage: () => ({ maxRSS: -1, userCPUTime: 0, systemCPUTime: 0 }) },
  ]) {
    const result = createGateSandboxMetrics({ ...good, ...source }).finish();
    assert.ok("sandbox_unmeasured" in result, JSON.stringify(result));
    assert.ok(result.sandbox_unmeasured.length > 0);
  }
  const realUsage = createGateSandboxMetrics({ tmp: () => 0, cache: () => ({ files: 0, bytes: 0 }) }).finish();
  assert.ok("sandbox" in realUsage);
  assert.ok(realUsage.sandbox.max_rss_kb > 0);
  assert.ok(realUsage.sandbox.cpu_ms >= 0);
  const defaults = createGateSandboxMetrics().finish();
  assert.ok("sandbox" in defaults || defaults.sandbox_unmeasured.length > 0);
});

test("W1-T9739: tmp readings require the dedicated private tmpfs rather than host disk usage", () => {
  const mount = "40 20 0:44 / /tmp rw - tmpfs tmpfs rw\n";
  const stat = { type: 0x01021994n, blocks: 10n, bfree: 4n, bsize: 1024n };
  assert.equal(privateTmpBytes("/tmp", () => mount, () => stat as never), 6144);
  for (const bad of ["", mount.replace("rw -", "rw shared:9 -"), mount.replace("tmpfs tmpfs", "ext4 /dev/sda"), mount.replace(" / /tmp", " /other /tmp")]) {
    assert.throws(() => privateTmpBytes("/tmp", () => bad, () => stat as never), /private tmpfs/);
  }
  assert.throws(() => privateTmpBytes("/other"), /private sandbox/);
  assert.throws(() => privateTmpBytes("/tmp", () => "x".repeat(256 * 1024 + 1)), /budget/);
  assert.throws(() => privateTmpBytes("/tmp", () => mount, () => ({ ...stat, type: 1n }) as never), /not tmpfs/);
  for (const blocks of [-1n, 2n ** 80n]) assert.throws(() => privateTmpBytes("/tmp", () => mount, () => ({ ...stat, blocks }) as never), /invalid/);
  // Exercise the REAL statfs edge too; the host is not presumed to provide a private /tmp.
  try { assert.ok(privateTmpBytes("/tmp", () => mount) >= 0); }
  catch (error) { assert.match(String(error), /tmpfs|filesystem/); }
});

test("W1-T9739: the real cache walker is bounded and never follows a cache symlink", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w9739-cache-"));
  try {
    assert.throws(() => compileCacheSize(dir, 10_000, () => 0, "darwin"), /requires Linux/);
    if (process.platform !== "linux") {
      assert.throws(() => compileCacheSize(dir), /requires Linux/);
      return; // Named unsupported measurement, not a fabricated count; Linux CI exercises the real walker.
    }
    assert.deepEqual(compileCacheSize(join(dir, "absent")), { files: 0, bytes: 0 });
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "one"), "abc");
    writeFileSync(join(dir, "nested", "two"), "12345");
    assert.deepEqual(compileCacheSize(dir), { files: 2, bytes: 8 });
    assert.throws(() => compileCacheSize(dir, 0), /budget/);
    let clock = 0;
    assert.throws(() => compileCacheSize(dir, 100, () => clock++ * 101), /budget/);
    assert.throws(() => compileCacheSize(join(dir, "one")), /ENOTDIR/);
    symlinkSync(dir, join(dir, "link"));
    assert.throws(() => compileCacheSize(dir), /symlink/);
    assert.throws(() => compileCacheSize(join(dir, "link")), /ELOOP|ENOTDIR/);
    rmSync(join(dir, "link"));
    execFileSync("mkfifo", [join(dir, "pipe")]);
    assert.throws(() => compileCacheSize(dir), /non-file/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("W1-T17130 criterion 4: the pre-open gate measures whichever of the two tsx cache folders exists", (t) => {
  if (process.platform !== "linux") return t.skip("cache measurement is Linux-only");
  const dir = mkdtempSync(join(tmpdir(), "rmd-t17130-default-"));
  const before = process.env.TMPDIR, uid = process.geteuid!();
  try {
    process.env.TMPDIR = dir;
    // The installed tsx writes its own folder, whichever name it uses; the default root finds it.
    const entry = join(dir, "entry.ts");
    writeFileSync(entry, "export const entry: number = 1;\n");
    execFileSync(process.execPath, ["--import", import.meta.resolve("tsx"), entry],
      { env: { ...process.env, TMPDIR: dir, NODE_V8_COVERAGE: "", TSX_DISABLE_CACHE: "" } });
    assert.ok(compileCacheSize().files > 0, "the cache the installed tsx just wrote is measured");
    // Up to 4.23.15 the cache is tsx-<uid>; after it, tsx-cache-<uid>. Lay out each by hand.
    rmSync(join(dir, `tsx-cache-${uid}`), { recursive: true, force: true });
    mkdirSync(join(dir, `tsx-${uid}`), { recursive: true });
    writeFileSync(join(dir, `tsx-${uid}`, `1-${"a".repeat(40)}`), "old");
    assert.equal(tsxCacheRoot(), join(dir, `tsx-${uid}`));
    const old = compileCacheSize();
    mkdirSync(join(dir, `tsx-cache-${uid}`));
    writeFileSync(join(dir, `tsx-cache-${uid}`, `1-${"b".repeat(40)}`), "compiled");
    writeFileSync(join(dir, `tsx-cache-${uid}`, "1-expiry"), "1");
    assert.equal(tsxCacheRoot(), join(dir, `tsx-cache-${uid}`));
    assert.deepEqual(compileCacheSize(), { files: 2, bytes: 9 }, "the newer folder is the one measured");
    assert.notDeepEqual(old, { files: 2, bytes: 9 }, "control: the old folder reads differently");
    rmSync(join(dir, `tsx-cache-${uid}`), { recursive: true });
    symlinkSync(join(dir, `tsx-${uid}`), join(dir, `tsx-cache-${uid}`));
    assert.throws(() => compileCacheSize(), /ELOOP|ENOTDIR/, "a symlinked newer folder is unknown, never the older total");
  } finally {
    if (before === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = before;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T9739: cache metadata and traversal stay on the same opened directory during replacement", (t) => {
  if (process.platform !== "linux") return;
  const dir = mkdtempSync(join(tmpdir(), "rmd-w9739-replace-"));
  const originalLstat = fs.lstatSync, originalFstat = fs.fstatSync;
  try {
    const cache = join(dir, "cache"), nested = join(cache, "nested"), outside = join(dir, "outside");
    mkdirSync(nested, { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(nested, "one"), "abc");
    writeFileSync(join(outside, "other"), "x".repeat(100));
    const inode = originalLstat(nested).ino;
    let replaced = false;
    const replace = (stat: fs.Stats) => {
      if (!replaced && stat.isDirectory() && stat.ino === inode) {
        replaced = true;
        renameSync(nested, join(dir, "moved"));
        symlinkSync(outside, nested);
      }
      return stat;
    };
    t.mock.method(fs, "lstatSync", ((...args: Parameters<typeof fs.lstatSync>) => replace(originalLstat(...args) as fs.Stats)) as typeof fs.lstatSync);
    t.mock.method(fs, "fstatSync", ((...args: Parameters<typeof fs.fstatSync>) => replace(originalFstat(...args) as fs.Stats)) as typeof fs.fstatSync);
    syncBuiltinESMExports();
    assert.deepEqual(compileCacheSize(cache), { files: 1, bytes: 3 });
    assert.equal(replaced, true, "the fixture must replace the directory after its metadata is read");
    assert.equal(readFileSync(join(outside, "other"), "utf8"), "x".repeat(100));
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("W1-T9739: the transport parser refuses partial costs and copies only the measured schema", () => {
  assert.deepEqual(parseGateSandboxMeasurement({ sandbox: { ...cost, unexpected: "not transported" } }), { sandbox: cost });
  for (const data of [undefined, null, [], "", {}, { sandbox: {} }, { sandbox: { ...cost, cpu_ms: Infinity } }, { sandbox: { ...cost, resource_scope: "descendants" } }, { sandbox: cost, sandbox_unmeasured: "ambiguous" }, { sandbox_unmeasured: "" }]) {
    assert.ok("sandbox_unmeasured" in parseGateSandboxMeasurement(data));
  }
  assert.deepEqual(parseGateSandboxMeasurement({ sandbox_unmeasured: "partial" }), { sandbox_unmeasured: "partial" });
});

test("W1-T9739: the real preflight child writes its measurement without running real gates", () => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w9739-producer-"));
  try {
    const summary = join(dir, "summary.json"), root = repoRoot();
    const code = `const {preflightCommand}=await import(${JSON.stringify(join(root, "src/run-task.ts"))});process.exitCode=await preflightCommand(['--no-fast','--sandbox-metrics','--summary-file',${JSON.stringify(summary)}],{spawn:()=>({status:0,stdout:'',stderr:''})});`;
    const child = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--input-type=module", "-e", code], { encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024 });
    assert.equal(child.error, undefined);
    assert.equal(child.status, 0, child.stderr + child.stdout);
    const stored = JSON.parse(readFileSync(summary, "utf8"));
    assert.equal(stored.ok, true);
    assert.ok(Object.hasOwn(stored, "sandboxMetrics"), "the actual child must construct and finish its sampler");
    assert.deepEqual(parseGateSandboxMeasurement(stored.sandboxMetrics), stored.sandboxMetrics);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("W1-T9739: measurement does not turn an injected spawn into a default summary writer", async () => {
  const spawn = () => ({ status: 0, stdout: "", stderr: "" });
  assert.equal(preflightSummaryTarget(["--sandbox-metrics"], { spawn }, "/fixture"), undefined);
  assert.equal(preflightSummaryTarget(["--sandbox-metrics", "--summary-file", "/explicit"], { spawn }, "/fixture"), "/explicit");
  const log = console.log, lines: string[] = [];
  try {
    console.log = (...values: unknown[]) => { lines.push(values.join(" ")); };
    assert.equal(await preflightCommand(["--no-fast", "--sandbox-metrics"], { spawn }), 0);
  } finally { console.log = log; }
  assert.ok(lines.some(line => line.includes("summary NOT written: an injected spawn")));
});

test("W1-T9739: observing preflight preserves its check commands and verdict", async () => {
  const run = async (measured: boolean) => {
    const calls: unknown[] = [], log = console.log;
    try {
      console.log = () => {};
      const exit = await preflightCommand(["--no-fast", ...(measured ? ["--sandbox-metrics"] : [])], {
        spawn: (file, args, opts) => { calls.push([file, args, opts]); return { status: 0, stdout: "", stderr: "" }; },
      });
      return { exit, calls };
    } finally { console.log = log; }
  };
  const plain = await run(false), observed = await run(true);
  assert.equal(plain.exit, 0);
  assert.ok(plain.calls.length > 0);
  assert.deepEqual(observed, plain);
});

test("W1-T17901 criterion 2: rmd preflight writes each step it begins and ends to its step log, jobs of the fast tier included", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "rmd-w17901-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "steps.ndjson"), said: string[] = [];
  t.mock.method(process.stderr, "write", (chunk: unknown) => { said.push(String(chunk)); return true; });
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "error", () => {});
  await preflightCommand(["--light", "--step-log", path], { spawn: () => ({ status: 0, stdout: "", stderr: "" }), projectRoot: repoRoot() });
  const log = readPreflightStepLog(path);
  assert.ok(Array.isArray(log));
  const units = log.flatMap((line) => (typeof line.started === "string" ? [line.started] : []));
  for (const unit of ["default", "typecheck", "fast", "claims", "fast-coverage"]) assert.ok(units.includes(unit), `${unit} in ${units.join(", ")}`);
  assert.ok(!units.includes("rule-checks"), "a job the light gate skips never begins");
  assert.equal(gateProgress(log, 0)!.runningUnits, undefined, "everything that began also ended");
  assert.ok(said.some((line) => line.includes('"preflight.phase"')), "the phase lines still go to stderr");
});
