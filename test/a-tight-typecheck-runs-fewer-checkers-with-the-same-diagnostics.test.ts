// test/a-tight-typecheck-runs-fewer-checkers-with-the-same-diagnostics.test.ts — a cold native tsc (TypeScript 7) on
// this repo peaks at 2.2–2.95 GB in the core daemon container. MEASURED 2026-10-10 on this repo, cold, 5 runs each:
// `--checkers 2` peaked 7–10% below the default's Go heap; `GOGC=50`, one checker and `--singleThreaded` did not lower
// it. So a fleet tsc entrypoint whose memory headroom cannot hold the expected peak runs fewer checkers — and the
// diagnostics and exit code are tsc's own either way.
// FIXTURES ONLY: every project and buildinfo lives under this test's tmp dirs; the headroom is always injected.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { requiresLinux } from "#test/helpers/host-requirement.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { typecheckStep, type PreflightSpawn } from "#src/lib/commit-message.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import {
  lowMemoryTypecheckArgs, TSC_DEFAULT_CHECKERS, TSC_LOW_MEMORY_MIN_CHECKERS, TYPECHECK_COLD_PEAK_BYTES, TYPECHECK_WARM_PEAK_BYTES,
  TYPECHECK_WARM_PEAK_MIN_ROWS,
} from "#src/lib/typecheck-buildinfo.js";
import { runTypecheck } from "#src/lib/typecheck-run.js";
import { compilerBudget, compilerEnvironment } from "#src/lib/compiler-budget.js";

const TSC = join(REPO_ROOT, "node_modules", ".bin", "tsc");
const GiB = 1024 ** 3;

test("W1-T10950: native parent and checker child fit the recorded joint memory reservation without increased fanout", { skip: requiresLinux("samples the compiler process tree through /proc") }, async (t) => {
  const dir = project(t);
  const slots = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}compiler-budget-slots-`));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, RMD_TEST_SLOT_DIR: slots, RMD_TEST_SLOTS: "1" };
  delete env.GOMEMLIMIT;
  delete env.RMD_TEST_SLOT_PARENT;
  const script = join(REPO_ROOT, "scripts", "typecheck.mjs");
  let jointPeak = 0;
  const compile = () => new Promise<{ status: number | null; stdout: string; stderr: string; reservations: number[] }>((resolve, reject) => {
    const child = spawn(process.execPath, [script, "--pretty", "false"], { cwd: dir, env });
    const reservations = new Set<number>();
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const sample = () => {
      for (const name of readdirSync(slots).filter(name => /^(slot|static)-.*\.json$/.test(name))) {
        try {
          const record = JSON.parse(readFileSync(join(slots, name), "utf8"));
          if (record.label === "typecheck:npm") reservations.add(record.memoryBytes);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") reject(error);
        }
      }
      const pending = [child.pid!];
      let rss = 0;
      while (pending.length) {
        const pid = pending.pop()!;
        try {
          const status = readFileSync(`/proc/${pid}/status`, "utf8");
          rss += Number(/^VmRSS:[ \t]+(\d+)/m.exec(status)?.[1] ?? 0) * 1024;
          pending.push(...(readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").match(/\d+/g) ?? []).map(Number));
        } catch (error) {
          if (!["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) reject(error);
        }
      }
      jointPeak = Math.max(jointPeak, rss);
    };
    const timer = setInterval(sample, 5);
    const bound = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.on("error", reject);
    child.on("close", status => { clearInterval(timer); clearTimeout(bound); resolve({ status, stdout, stderr, reservations: [...reservations] }); });
  });
  const run = await compile();
  assert.equal(run.status, 2, run.stderr);
  const admitted = run.stderr.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))
    .find(row => row.step === "typecheck.cold");
  assert.ok(admitted?.budget, run.stderr);
  const budget = admitted.budget;
  assert.equal(budget.reservationBytes, TYPECHECK_COLD_PEAK_BYTES);
  assert.deepEqual(run.reservations, [budget.reservationBytes]);
  assert.ok(budget.parentBytes >= 256 * 1024 ** 2);
  assert.ok(budget.nativeBytes > 0 && budget.scratchBytes === 1024 ** 2, "streaming diagnostics keep a bounded tail, not a part's full output");
  assert.ok(budget.parentBytes + budget.nativeBytes + budget.scratchBytes + budget.heapBytes <= budget.reservationBytes);
  assert.ok(budget.heapBytes < 3 * GiB);
  const peak = readFileSync(join(dir, "state", "ledger.ndjson"), "utf8").trim().split("\n").map(line => JSON.parse(line))
    .find(row => row.step === "typecheck.peak");
  assert.equal(peak.compiler_memory_limit, `${budget.heapBytes}B`, "the real observer inherits the compiler environment");
  assert.ok(jointPeak > 0 && jointPeak < budget.reservationBytes, `observed joint RSS ${jointPeak}`);
  const plain = spawnSync(TSC, ["-p", "tsconfig.json", "--noEmit", "--pretty", "false"], { cwd: dir, env: { ...env, RMD_TSC_ENTRY: "1" }, encoding: "utf8" });
  assert.equal(run.stdout, plain.stdout);
  assert.equal(run.status, plain.status);
  assert.deepEqual(lowMemoryTypecheckArgs(budget.reservationBytes, budget.reservationBytes), []);
  assert.ok(Number(lowMemoryTypecheckArgs(0, budget.reservationBytes)[1]) <= TSC_DEFAULT_CHECKERS);
  assert.equal(compilerEnvironment({}, budget).GOMEMLIMIT, `${budget.heapBytes}B`);
  assert.equal(compilerEnvironment({ GOMEMLIMIT: "1GiB" }, budget).GOMEMLIMIT, "1GiB");
  assert.equal(compilerBudget(256 * 1024 ** 2), undefined);
  assert.equal(compilerBudget(NaN), undefined);
  assert.ok(compilerBudget(GiB, 320 * 1024 ** 2, 1024 ** 2), "a 1 GiB streaming reservation fits even with a 320 MiB launcher");

  const warm = await compile();
  assert.equal(warm.status, run.status, warm.stderr);
  assert.equal(warm.stdout, run.stdout);
  const ledger = join(dir, "state", "ledger.ndjson");
  const warmPeak = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line))
    .find(row => row.step === "typecheck.peak" && row.warm === true);
  assert.ok(warmPeak?.peak_rss_bytes > 0 && warmPeak.peak_rss_bytes < GiB, "the kernel observed a small warm compiler");
  writeLedger(Array.from({ length: TYPECHECK_WARM_PEAK_MIN_ROWS }, () => warmPeak), { dir: join(dir, "state"), scope: t });
  const learned = await compile();
  assert.equal(learned.status, run.status, learned.stderr);
  assert.equal(learned.stdout, run.stdout);
  const learnedBudget = learned.stderr.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line))
    .find(row => row.step === "typecheck.warm")?.budget;
  assert.ok(learnedBudget, learned.stderr);
  assert.deepEqual(learned.reservations, [learnedBudget.reservationBytes], "the real admission records the joint budget before starting tsc");
  assert.ok(learnedBudget.reservationBytes > warmPeak.peak_rss_bytes, "a child-only learned peak needs parent headroom");
  assert.equal(learnedBudget.parentBytes + learnedBudget.nativeBytes + learnedBudget.scratchBytes + learnedBudget.heapBytes,
    learnedBudget.reservationBytes, "the minimum admission prices the complete joint budget");
  assert.equal(learnedBudget.heapBytes, 64 * 1024 ** 2);
  assert.ok(jointPeak > 0 && jointPeak < learnedBudget.reservationBytes, `observed joint RSS ${jointPeak}`);
  const learnedPeak = readFileSync(ledger, "utf8").trim().split("\n").map(line => JSON.parse(line)).at(-1);
  assert.equal(learnedPeak.compiler_memory_limit, `${learnedBudget.heapBytes}B`);
  assert.doesNotMatch(learned.stderr, /"typecheck.low_memory"/, "parent headroom does not increase checker fanout");
  const lines: string[] = [];
  assert.equal(runTypecheck(dir, [], { testSlot: { dir: slots, slots: 1, memoryBytes: 1, memoryHeadroom: () => undefined }, log: line => lines.push(line) }), 75);
  assert.match(lines.join("\n"), /reservation cannot hold/);
});

/** A small project with type errors spread over several files, so more than one checker has diagnostics to report. */
function project(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}tight-typecheck-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { types: [], noEmit: true, strict: true }, include: ["*.ts"] }));
  for (let i = 0; i < 8; i += 1) {
    writeFileSync(join(dir, `m${i}.ts`), [
      `import { base } from "./base";`,
      `export const n${i}: number = "${i}";`,
      `export function f${i}(x: string): number { return x; }`,
      `export const b${i}: string = base(${i});`,
      "",
    ].join("\n"));
  }
  writeFileSync(join(dir, "base.ts"), "export function base(n: number): number { return n; }\n");
  return dir;
}

test("tsc gets fewer checkers under low injected headroom, scaled to the shortfall, and nothing extra with room", () => {
  assert.equal(TSC_DEFAULT_CHECKERS, 4);
  assert.equal(TSC_LOW_MEMORY_MIN_CHECKERS, 2);
  assert.equal(TYPECHECK_WARM_PEAK_BYTES, TYPECHECK_COLD_PEAK_BYTES, "W1-T14153: a warm check peaks as high as a cold one");
  assert.deepEqual(lowMemoryTypecheckArgs(undefined, TYPECHECK_COLD_PEAK_BYTES), [], "no reading (macOS) changes nothing");
  assert.deepEqual(lowMemoryTypecheckArgs(8 * GiB, TYPECHECK_COLD_PEAK_BYTES), [], "a roomy host (CI) changes nothing");
  assert.deepEqual(lowMemoryTypecheckArgs(TYPECHECK_COLD_PEAK_BYTES, TYPECHECK_COLD_PEAK_BYTES), []);
  assert.deepEqual(lowMemoryTypecheckArgs(0.8 * TYPECHECK_COLD_PEAK_BYTES, TYPECHECK_COLD_PEAK_BYTES), ["--checkers", "3"]);
  assert.deepEqual(lowMemoryTypecheckArgs(0.5 * TYPECHECK_COLD_PEAK_BYTES, TYPECHECK_COLD_PEAK_BYTES), ["--checkers", "2"]);
  assert.deepEqual(lowMemoryTypecheckArgs(-1 * GiB, TYPECHECK_COLD_PEAK_BYTES), ["--checkers", "2"], "never below the measured floor");
  assert.deepEqual(lowMemoryTypecheckArgs(0.8 * TYPECHECK_WARM_PEAK_BYTES, TYPECHECK_WARM_PEAK_BYTES), ["--checkers", "3"], "a warm check is judged by its own peak");
});

test("npm run typecheck and rmd preflight's typecheck pass the low-memory flags only when the injected headroom is tight", (t) => {
  const dir = project(t);
  const seen: string[][] = [];
  const spawn = (_file: string, args: readonly string[]) => { seen.push([...args]); return { status: 0 }; };
  const acquireSlot = () => ({ outcome: "acquired" as const, concurrency: 1, waitedMs: 0, note: "fixture", refresh: () => {}, release: () => {} });
  const tight = { memoryHeadroom: () => 1 * GiB };
  assert.equal(runTypecheck(dir, ["--pretty", "false"], { spawn, acquireSlot, testSlot: tight, canWrite: () => false, log: () => {} }), 0);
  assert.equal(runTypecheck(dir, [], { spawn, acquireSlot, testSlot: { memoryHeadroom: () => 16 * GiB }, canWrite: () => false, log: () => {} }), 0);
  assert.deepEqual(seen, [
    ["-p", "tsconfig.json", "--noEmit", "--checkers", "2", "--pretty", "false"],
    ["-p", "tsconfig.json", "--noEmit"],
  ]);

  const preflightArgs: string[][] = [];
  const preflightSpawn: PreflightSpawn = (_file, args) => { preflightArgs.push([...args]); return { status: 0, stdout: "", stderr: "" }; };
  const slots = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}tight-typecheck-slots-`));
  t.after(() => rmSync(slots, { recursive: true, force: true }));
  assert.equal(typecheckStep(dir, preflightSpawn, { dir: slots, slots: 1, memoryHeadroom: () => 1 * GiB, log: () => {} }, () => false).ok, true);
  assert.deepEqual(preflightArgs, [["-p", "tsconfig.json", "--noEmit", "--checkers", "2"]]);
});

test("the low-memory tsc reports identical diagnostics and exit code, and a warm buildinfo stays warm across it", (t) => {
  const dir = project(t);
  const run = (extra: readonly string[]) => spawnSync(TSC, ["-p", "tsconfig.json", "--noEmit", "--pretty", "false", ...extra], { cwd: dir, encoding: "utf8" });
  const plain = run([]);
  const errors = plain.stdout.split("\n").filter((line) => line.includes("error TS"));
  assert.notEqual(plain.status, 0, plain.stderr);
  assert.equal(errors.length, 24, "three errors in each of eight files: the comparison compares something");
  for (const headroom of [0.8, 0.5, 0.1].map((share) => share * TYPECHECK_COLD_PEAK_BYTES)) {
    const extra = lowMemoryTypecheckArgs(headroom, TYPECHECK_COLD_PEAK_BYTES);
    assert.notDeepEqual(extra, [], "the flags under test are really passed");
    const tight = run(extra);
    assert.equal(tight.status, plain.status);
    assert.equal(tight.stdout, plain.stdout, `${extra.join(" ")} reports the same diagnostics, in the same order`);
  }

  const buildInfo = join(dir, "probe.tsbuildinfo");
  run(["--incremental", "--tsBuildInfoFile", buildInfo]);
  const before = readFileSync(buildInfo, "utf8");
  const warm = run(["--incremental", "--tsBuildInfoFile", buildInfo, ...lowMemoryTypecheckArgs(0.5 * TYPECHECK_COLD_PEAK_BYTES, TYPECHECK_COLD_PEAK_BYTES)]);
  assert.equal(warm.stdout, plain.stdout);
  assert.equal(readFileSync(buildInfo, "utf8"), before, "--checkers is not a compiler option tsc keys the buildinfo by");
});
