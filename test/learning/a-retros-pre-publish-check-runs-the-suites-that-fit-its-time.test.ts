import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS, endedByTotalBackstop, runRetroPrepublishCommand, runRetroPrepublishPreflight, type RetroPrepublishRunner } from "#src/lib/retro-preflight.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const MINUTE = 60_000;
const provenance = { provider: "claude" as const, model: "architect", servedModel: null, effort: "high", sessionId: "retro-17944" };
interface Batch { suites: string[]; limitMs: number }

/** 40 suites of 6 s, 20 of 30 s and 10 of 180 s: 44 minutes at their recorded prices, about the retro's real set. */
const PRICES: Record<string, number> = {};
for (let i = 0; i < 70; i++) PRICES[`test/s${String(i).padStart(2, "0")}.test.ts`] = i < 40 ? 6_000 : i < 60 ? 30_000 : 180_000;
const SUITES = Object.keys(PRICES);

/** A host whose suites take `slowdown` times their price over the granted workers, under the production planner. */
async function preflight(opts: { slowdown: (batch: number) => number; workers: number; prices?: string | null; fails?: (suites: string[], batch: number) => boolean; seenAtTimeout?: string; silent?: boolean; diffClass?: string }) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}retro-fit-`));
  const batches: Batch[] = [];
  const rows: Array<Record<string, unknown>> = [];
  let clock = 0;
  let repairs = 0;
  const run: RetroPrepublishRunner = (_command, args, options) => {
    const done = (stdout: string, status = 0) => ({ status, signal: null, stdout, stderr: "" });
    if (args.includes("--list-plan-only-suites")) return done(SUITES.join("\n"));
    if (args.includes("--list-plan-reading-suites")) return done(SUITES.join("\n"));
    if (args.includes("scripts/diff-class.mjs")) return done(`${opts.diffClass ?? "PLAN_ONLY"}\n`);
    const suites = args.filter((arg) => Object.hasOwn(PRICES, arg));
    batches.push({ suites, limitMs: options.totalBackstopMs! });
    const cost = (suites.reduce((sum, suite) => sum + PRICES[suite]!, 0) * opts.slowdown(batches.length)) / opts.workers;
    if (cost > options.totalBackstopMs!) {
      clock += options.totalBackstopMs!;
      return { ...done(opts.seenAtTimeout ?? "", 1), error: Object.assign(new Error("time ran out"),
        { code: "ETIMEDOUT", ...(opts.silent ? {} : { ranOutOfTime: true }) }) };
    }
    clock += cost;
    return opts.fails?.(suites, batches.length) ? done("not ok 1 - the draft broke a header\n# tests 1\n# pass 0\n# fail 1\n", 1) : done("# tests 1\n# pass 1\n");
  };
  try {
    if (opts.prices !== null) {
      mkdirSync(join(root, "scripts"));
      writeFileSync(join(root, "scripts", "test-tier-manifest.json"), opts.prices ?? JSON.stringify({ files: PRICES }));
    }
    const result = await runRetroPrepublishPreflight({
      worktreePath: root, provenance, remotePrExisted: false,
      repair: async () => { repairs += 1; }, regenerateHarnessArtifacts: () => {},
      log: (step, extra) => rows.push({ step, ...extra }),
      deps: { run, now: () => clock, changedFiles: async () => ({ files: ["MASTER-PLAN.md"] }), startHeartbeat: () => ({ stop: () => {} }),
        testSlot: { dir: join(root, "slots"), slots: 1, load: () => ({ cores: opts.workers + 2, load1: 0 }), memoryHeadroom: () => undefined,
          binaryExists: () => false, log: () => {} } },
    });
    return { result, batches, repairs, minutes: clock / MINUTE, outcome: rows.filter((r) => r.step === "retro.preflight_passed" || r.step === "retro.preflight_failed") };
  } finally { rmSync(root, { recursive: true, force: true }); }
}
const ranOf = (batches: Batch[]): string[] => batches.flatMap((b) => b.suites).sort();

test("W1-T17944: on a slow host the check runs the suites that fit and names the ones it left to hosted CI", async () => {
  const { result, batches, minutes, outcome } = await preflight({ slowdown: () => 3, workers: 1 });
  assert.equal(outcome[0]!.test_slot_concurrency, 1, "the slot grants one file at a time");
  assert.equal(result.ok, true);
  assert.ok(minutes < 60, `took ${minutes} minutes`);
  const ran = ranOf(batches);
  assert.equal(new Set(ran).size, ran.length, "no suite runs twice");
  assert.ok(ran.length >= 60 && ran.length < 70, `ran ${ran.length} of 70`);
  const left = SUITES.filter((suite) => !ran.includes(suite));
  assert.ok(left.every((suite) => PRICES[suite] === 180_000), "only the slowest are left");
  assert.equal(outcome[0]!.suites_run, ran.length);
  assert.equal(outcome[0]!.suites_left_to_ci, left.length);
  assert.deepEqual(outcome[0]!.suites_left_to_ci_names, left);
  assert.equal(outcome[0]!.suite_count, 70);
});

test("W1-T17944: on a host with room the check runs every suite", async () => {
  const { result, batches, outcome } = await preflight({ slowdown: () => 2.7, workers: 4 });
  assert.equal(outcome[0]!.test_slot_concurrency, 4);
  assert.equal(result.ok, true);
  assert.deepEqual(ranOf(batches), SUITES);
  assert.equal(outcome[0]!.suites_left_to_ci, 0);
  // Room is the whole hour, not two thirds of it: 44 minutes of suites run in full at every speed that ends in time.
  for (let percent = 100; percent <= 136; percent += 1) {
    const near = await preflight({ slowdown: () => percent / 100, workers: 1 });
    assert.equal(near.result.ok, true, `at ${percent}%`);
    assert.deepEqual(ranOf(near.batches), SUITES, `at ${percent}% of the recorded prices`);
  }
});

test("W1-T17944: each batch is sized by the speed the earlier batches measured", async () => {
  const cost = (batch: Batch): number => batch.suites.reduce((sum, suite) => sum + PRICES[suite]!, 0);
  const fast = await preflight({ slowdown: () => 1, workers: 1 });
  const slow = await preflight({ slowdown: () => 3, workers: 1 });
  assert.deepEqual(slow.batches[0]!.suites, fast.batches[0]!.suites, "the probe is sized before any speed is known");
  assert.ok(cost(slow.batches[0]!) <= RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS / 16);
  assert.ok(cost(slow.batches[1]!) < cost(fast.batches[1]!) / 2, "a host three times slower gets a smaller second batch");
  // The host slows down after the first real batch; the next one shrinks with it and the check still ends in time.
  const slowing = await preflight({ slowdown: (batch) => (batch <= 2 ? 1.2 : 1.7), workers: 1 });
  assert.equal(slowing.result.ok, true);
});

test("W1-T17944: a failing suite in any batch blocks publication and reaches the repair step", async () => {
  for (const failing of [1, 2]) {
    const { result, batches, repairs, outcome } = await preflight({ slowdown: () => 3, workers: 1, fails: (_suites, batch) => batch === failing });
    assert.equal(outcome[0]!.step, "retro.preflight_failed");
    assert.equal(outcome[0]!.exit_class, "tests_failed");
    assert.equal(repairs, 1);
    const failed = batches[failing - 1]!.suites;
    const again = ranOf(batches.slice(failing));
    assert.ok(failed.every((suite) => again.includes(suite)), "the repaired attempt leaves no suite of the failed batch to hosted CI");
    assert.ok(batches[failing]!.suites.some((suite) => failed.includes(suite)), "and it starts with them");
    assert.equal(result.ok, true, "the repaired attempt passed");
    const never = await preflight({ slowdown: () => 3, workers: 1, fails: (_suites, batch) => batch >= failing });
    assert.equal(never.result.ok, false);
  }
});

test("W1-T17944: the batches share one total limit", async () => {
  const { batches } = await preflight({ slowdown: () => 3, workers: 1 });
  assert.equal(batches[0]!.limitMs, RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS);
  let spent = 0;
  for (const batch of batches) {
    assert.equal(batch.limitMs, RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS - spent);
    spent += batch.suites.reduce((sum, suite) => sum + PRICES[suite]!, 0) * 3;
  }
});

test("W1-T17944: without a usable price list every suite runs in one go", async () => {
  for (const prices of [null, "{", JSON.stringify({ files: {} })]) {
    const { result, batches } = await preflight({ slowdown: () => 1, workers: 1, prices });
    assert.equal(result.ok, true);
    assert.deepEqual(batches, [{ suites: SUITES, limitMs: RETRO_PREFLIGHT_TOTAL_BACKSTOP_MS }]);
  }
});

test("W1-T17944: when no suite is cheap enough for the first batch, one suite still runs", async () => {
  const kept = { ...PRICES };
  try {
    for (const suite of SUITES) PRICES[suite] = 20 * MINUTE;
    const { result, batches } = await preflight({ slowdown: () => 1, workers: 1 });
    assert.equal(result.ok, true);
    assert.equal(batches[0]!.suites.length, 1);
  } finally { Object.assign(PRICES, kept); }
});

test("W1-T18146 criterion 1: a check that runs out of time with no failed test publishes, and names what it left to hosted CI", async () => {
  const { result, batches, repairs, outcome } = await preflight({ slowdown: (batch) => (batch === 1 ? 1 : 50), workers: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 1);
  assert.equal(repairs, 0);
  const row = outcome[0]!, finished = batches.slice(0, -1).flatMap((b) => b.suites);
  assert.equal(row.step, "retro.preflight_passed");
  assert.equal(row.timed_out, true, "the row says the time ran out, never that every suite ran");
  assert.equal(row.suites_run, finished.length, "the suites that were cut short do not count as run");
  assert.equal(row.suites_left_to_ci, 70 - finished.length);
  assert.ok(batches.at(-1)!.suites.some((suite) => (row.suites_left_to_ci_names as string[]).includes(suite)));
  assert.equal((await preflight({ slowdown: () => 1, workers: 4 })).outcome[0]!.timed_out, false);
});

test("W1-T18146 criterion 1: a later batch that goes silent is a hang, not a lack of time, and still stops the retro", async () => {
  const { result, outcome } = await preflight({ slowdown: (batch) => (batch === 1 ? 1 : 50), workers: 1, silent: true });
  assert.equal(result.ok, false);
  assert.equal(outcome[0]!.exit_class, "process_timeout");
  const bounded = (script: string, timeout: number, totalBackstopMs: number) => runRetroPrepublishCommand(process.execPath, ["-e", script],
    { cwd: tmpdir(), encoding: "utf8", maxBuffer: 1024 * 1024, timeout, totalBackstopMs, env: process.env });
  const [silent, busy] = await Promise.all([bounded("setInterval(() => {}, 1000)", 300, 60_000),
    bounded('setInterval(() => console.log("tick"), 20)', 60_000, 1_000)]);
  assert.equal(endedByTotalBackstop(silent.error), false, "the silence bound");
  assert.equal(endedByTotalBackstop(busy.error), true, "the total backstop");
  for (const { error } of [silent, busy]) assert.equal((error as NodeJS.ErrnoException).code, "ETIMEDOUT");
});

test("W1-T18146 criterion 2: a failed or cancelled test seen before the time ran out still stops the retro", async () => {
  for (const seen of ["not ok 1 - a real failure\n", "not ok 1 - a hung test\n  ---\n  failureType: 'testTimeoutFailure'\n  ...\n",
    // As node prints it while the parent runs on: the parent's own line never came.
    "# Subtest: parent\n    # Subtest: nested\n    not ok 1 - nested\n      ---\n      failureType: 'testCodeFailure'\n      ...\n"]) {
    const { result, outcome } = await preflight({ slowdown: (batch) => (batch === 1 ? 1 : 50), workers: 1, seenAtTimeout: seen });
    assert.equal(result.ok, false);
    assert.equal(outcome[0]!.step, "retro.preflight_failed");
    assert.equal(outcome[0]!.exit_class, "process_timeout");
  }
});

test("W1-T18146 criterion 3: a check whose first batch never ends has shown nothing and publishes nothing", async () => {
  const { result, batches, outcome } = await preflight({ slowdown: () => 500, workers: 1 });
  assert.equal(batches.length, 1);
  assert.equal(result.ok, false);
  assert.equal(outcome[0]!.exit_class, "process_timeout");
});

test("W1-T18146 criterion 4: a source draft that runs out of time still fails, because hosted CI may not run the suites cut short", async () => {
  const slow = { slowdown: (batch: number) => (batch === 1 ? 1 : 50), workers: 1 };
  const { result, outcome } = await preflight({ ...slow, diffClass: "SOURCE" });
  assert.equal(result.ok, false);
  assert.equal(outcome[0]!.exit_class, "process_timeout");
  assert.equal((await preflight({ ...slow, diffClass: "DOCS_ONLY" })).result.ok, true);
});
