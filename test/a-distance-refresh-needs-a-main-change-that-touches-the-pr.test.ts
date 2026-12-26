import assert from "node:assert/strict";
import { test } from "node:test";

import { readPassBehindMain } from "#src/cli/commands/sweep.js";
import { buildBehindMainByPr } from "#src/run-task.js";
import { buildBehindMainByPrAsync } from "#src/lib/tick-read-worker.js";
import {
  DEFAULT_SWEEP_POLICY,
  openPrsBehindMain,
  REFRESH_RELEVANT_BASE_PATHS,
  runSweep,
  type BaseChangedFiles,
  type OpenPrView,
  type SweepDeps,
  type SweepPolicy,
} from "#test/helpers/sweep-test.js";

const NOW = 1_800_000_000_000;
const POLICY: SweepPolicy = {
  ...DEFAULT_SWEEP_POLICY,
  reviewWaitingBranchRefreshEnabled: true,
  reviewWaitingBranchRefreshThreshold: 10,
};

function pr(prNumber: number, over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber,
    prUrl: `https://github.com/craigoley/remudero/pull/${prNumber}`,
    taskId: `W1-T${prNumber}`,
    reviewState: "success",
    checksState: "green",
    unmetCriteria: [],
    priorStrikes: 0,
    lastActivityAt: new Date(NOW - 3_600_000).toISOString(),
    headSha: `head${prNumber}`,
    autoMergeArmed: false,
    mergeState: "behind",
    changedFiles: ["src/mine.ts", "test/mine.test.ts"],
    ...over,
  };
}

const base = (files: string[], truncated = false): BaseChangedFiles => ({ files, truncated });

function deps(over: Partial<SweepDeps> = {}): SweepDeps {
  return {
    arm: () => {},
    close: () => {},
    dispatchFix: () => {},
    escalate: () => {},
    ledgerPath: "/tmp/rmd-w1-t5696-ledger.ndjson",
    runId: "SWEEP-W1-T5696",
    now: () => NOW,
    readLedger: () => [],
    appendLine: () => {},
    ...over,
  };
}

test("unit test: a reviewed PR 17 behind whose main-side changes touch none of its files is not refreshed", () => {
  const target = pr(5001);
  const behind = new Map([[5001, 17]]);
  const unrelated = new Map([[5001, base(["src/other.ts", "docs/readme.md", "scripts/some-tool.mjs"])]]);
  assert.deepEqual(openPrsBehindMain([target], behind, POLICY, new Set(), unrelated), []);
  // and the same PR WITHOUT the base-file fact keeps today's refresh
  assert.equal(openPrsBehindMain([target], behind, POLICY)[0]?.updateReason, "distance");
});

test("unit test: one whose own file changed on main is refreshed as distance-overlap", () => {
  const target = pr(5002);
  const picked = openPrsBehindMain(
    [target],
    new Map([[5002, 17]]),
    POLICY,
    new Set(),
    new Map([[5002, base(["src/other.ts", "src/mine.ts"])]]),
  );
  assert.equal(picked[0]?.updateReason, "distance-overlap");
  assert.deepEqual(picked[0]?.matchingBaseFiles, ["src/mine.ts"]);
});

test("unit test: a recorded baseline change refreshes as distance-baseline", () => {
  const behind = new Map([[5003, 17]]);
  for (const path of ["scripts/comment-load-baseline.json", ".github/workflows/ci.yml", "package-lock.json", "tsconfig.build.json"]) {
    const picked = openPrsBehindMain([pr(5003)], behind, POLICY, new Set(), new Map([[5003, base(["src/other.ts", path])]]));
    assert.equal(picked[0]?.updateReason, "distance-baseline", path);
    assert.deepEqual(picked[0]?.matchingBaseFiles, [path]);
  }
  // a path outside the list, even one that looks close, is not refresh-relevant
  const near = openPrsBehindMain([pr(5003)], behind, POLICY, new Set(), new Map([[5003, base(["scripts/baseline-monotonic-check.mjs", "docs/package.json.md"])]]));
  assert.deepEqual(near, []);
  assert.ok(REFRESH_RELEVANT_BASE_PATHS.includes("scripts/*-baseline.json"));
});

test("unit test: an unknown base-file list keeps the refresh", () => {
  const behind = new Map([[5004, 17]]);
  const empty = new Map<number, BaseChangedFiles>();
  assert.equal(openPrsBehindMain([pr(5004)], behind, POLICY, new Set(), empty)[0]?.updateReason, "distance-unknown");
  const truncated = new Map([[5004, base(["src/other.ts"], true)]]);
  assert.equal(openPrsBehindMain([pr(5004)], behind, POLICY, new Set(), truncated)[0]?.updateReason, "distance-unknown");
  const noPrFiles = pr(5004, { changedFiles: undefined });
  const known = new Map([[5004, base(["src/other.ts"])]]);
  assert.equal(openPrsBehindMain([noPrFiles], behind, POLICY, new Set(), known)[0]?.updateReason, "distance-unknown");
});

test("unit test: a distance past the ceiling refreshes with no overlap", () => {
  const unrelated = new Map([[5005, base(["src/other.ts"])]]);
  assert.deepEqual(openPrsBehindMain([pr(5005)], new Map([[5005, 60]]), POLICY, new Set(), unrelated), []);
  const picked = openPrsBehindMain([pr(5005)], new Map([[5005, 61]]), POLICY, new Set(), unrelated);
  assert.equal(picked[0]?.updateReason, "distance-ceiling");
});

test("unit test: an armed stale-blocked PR is refreshed with no overlap", () => {
  const target = pr(5006, {
    autoMergeArmed: true,
    mergeState: "clean",
    mergeable: true,
    mergeableState: "blocked",
  });
  const unrelated = new Map([[5006, base(["src/other.ts"])]]);
  const picked = openPrsBehindMain([target], new Map([[5006, 2]]), POLICY, new Set(), unrelated);
  assert.equal(picked[0]?.updateReason, "stale-blocked");
});

test("unit test: the update-branch ledger row names the cause and the matching base files", async () => {
  const rows: Array<Record<string, unknown>> = [];
  await runSweep(
    [pr(5007)],
    deps({
      behindMainByPr: new Map([[5007, 17]]),
      baseChangedFilesByPr: new Map([[5007, base(["src/mine.ts"])]]),
      appendLine: (_path, row) => rows.push(row),
      updateBranch: () => "updated",
    }),
    POLICY,
  );
  const updated = rows.find((row) => row.step === "sweep.update_branch.updated");
  assert.equal(updated?.update_reason, "distance-overlap");
  assert.deepEqual(updated?.matching_base_files, ["src/mine.ts"]);

  const quiet: Array<Record<string, unknown>> = [];
  await runSweep(
    [pr(5008)],
    deps({
      behindMainByPr: new Map([[5008, 17]]),
      baseChangedFilesByPr: new Map([[5008, base(["src/other.ts"])]]),
      appendLine: (_path, row) => quiet.push(row),
      updateBranch: () => "updated",
    }),
    POLICY,
  );
  assert.equal(quiet.some((row) => String(row.step).startsWith("sweep.update_branch.")), false);
});

test("unit test: buildBehindMainByPr fills the base-file map from the same compare call", () => {
  const calls: string[][] = [];
  const full = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` }));
  const fetch = (argv: string[]): unknown => {
    calls.push(argv);
    if (argv[1]?.includes("head5009")) return { ahead_by: 17, files: [{ filename: "src/a.ts" }, { status: "x" }] };
    if (argv[1]?.includes("head5010")) return { ahead_by: 20, files: full };
    return { ahead_by: 3 };
  };
  const files = new Map<number, BaseChangedFiles>();
  const behind = buildBehindMainByPr("o", "r", [pr(5009), pr(5010), pr(5011)], fetch, NOW, files);
  assert.equal(calls.length, 3, "one compare per PR, no second call for the files");
  assert.deepEqual([...behind], [[5009, 17], [5010, 20], [5011, 3]]);
  assert.deepEqual(files.get(5009), { files: ["src/a.ts"], truncated: false });
  assert.equal(files.get(5010)?.truncated, true);
  assert.equal(files.has(5011), false, "a compare without files[] records no base-file fact");
});

const TIP = "0123456789abcdef0123456789abcdef01234567";

test("unit test: the behind-main compare is taken against the main-tip sha the sweep pass read", async () => {
  const calls: string[] = [];
  const fetch = (argv: string[]): unknown => { calls.push(argv[1]!); return { ahead_by: 4 }; };
  const behind = await buildBehindMainByPrAsync("o", "r", [pr(5020)], fetch, NOW, undefined, TIP);
  assert.deepEqual(calls, [`repos/o/r/compare/head5020...${TIP}`]);
  assert.deepEqual([...behind], [[5020, 4]]);
  const syncCalls: string[] = [];
  buildBehindMainByPr("o", "r", [pr(5020)], (argv: string[]) => { syncCalls.push(argv[1]!); return { ahead_by: 1 }; }, NOW, undefined, TIP);
  assert.deepEqual(syncCalls, [`repos/o/r/compare/head5020...${TIP}`]);
});

test("unit test: the sweep pass hands its own main-tip sha to the behind-main read", async () => {
  const calls: string[] = [];
  let tipReads = 0;
  const fetch = (argv: string[]): unknown => { calls.push(argv[1]!); return { ahead_by: 2 }; };
  const files = new Map<number, BaseChangedFiles>();
  const behind = await readPassBehindMain("o", "r", [pr(5021)], { readMainTip: async () => { tipReads += 1; return TIP; } }, NOW, files, () => {}, fetch);
  assert.equal(tipReads, 1, "the pass's own tip read is the only one");
  assert.deepEqual(calls, [`repos/o/r/compare/head5021...${TIP}`]);
  assert.equal(behind.get(5021), 2);
  // an unreadable tip keeps the main ref rather than failing the read
  const fallback: string[] = [];
  const logged: Array<[string, Record<string, unknown> | undefined]> = [];
  await readPassBehindMain("o", "r", [pr(5022)], { readMainTip: async () => { throw new Error("boom"); } }, NOW, files,
    (step, extra) => logged.push([step, extra]),
    (argv: string[]) => { fallback.push(argv[1]!); return { ahead_by: 0 }; });
  assert.deepEqual(fallback, ["repos/o/r/compare/head5022...main"]);
  assert.equal(logged[0]?.[0], "sweep_light.main_tip_unreadable");
  assert.equal(logged[0]?.[1]?.read, "behind_main");
  assert.match(String(logged[0]?.[1]?.error), /boom/);
});

test("unit test: a behind-main read given no main-tip sha still compares against main", async () => {
  const calls: string[] = [];
  const fetch = (argv: string[]): unknown => { calls.push(argv[1]!); return { ahead_by: 3 }; };
  await buildBehindMainByPrAsync("o", "r", [pr(5023)], fetch, NOW);
  buildBehindMainByPr("o", "r", [pr(5023)], fetch, NOW);
  assert.deepEqual(calls, ["repos/o/r/compare/head5023...main", "repos/o/r/compare/head5023...main"]);
});

test("unit test: the main-tip compare still records the base-side file list per answering PR", async () => {
  const full = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}.ts` }));
  const fetch = (argv: string[]): unknown => {
    assert.ok(argv[1]?.endsWith(`...${TIP}`), argv[1]);
    if (argv[1]?.includes("head5024")) return { ahead_by: 17, files: [{ filename: "src/a.ts" }, { status: "x" }] };
    if (argv[1]?.includes("head5025")) return { ahead_by: 20, files: full };
    return { ahead_by: 3 };
  };
  const files = new Map<number, BaseChangedFiles>();
  await buildBehindMainByPrAsync("o", "r", [pr(5024), pr(5025), pr(5026)], fetch, NOW, files, TIP);
  assert.deepEqual(files.get(5024), { files: ["src/a.ts"], truncated: false });
  assert.deepEqual(files.get(5025)?.truncated, true);
  assert.equal(files.has(5026), false);
});
