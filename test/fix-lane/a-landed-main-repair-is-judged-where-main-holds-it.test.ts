// A red-main repair is judged only where main holds it: by a completed run of a commit that contains
// the fix, or by the red's own tests run at main's head.
//
// 2026-12-26: a fix merged above the last completed red run, and another merge had already repaired the
// same red. The lane asked whether main's head contained the fix, which it always does, so each new head
// read as "still red": two more fix runs changed nothing, and then a revert of the blamed merge opened.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { BaseProbeOutcome } from "#src/lib/base-reproduction.js";
import type { FixProgressJudge } from "#src/lib/fix-progress-judge.js";
import {
  buildMainHealthRung,
  MAIN_REPAIR_STALL_MS,
  MAIN_REPAIR_STALL_TICKS,
  type MainRepairFixRequest,
  type MainRepairRevertRequest,
} from "#src/lib/main-health-rung.js";
import type { GhApiFetcher } from "#src/lib/open-prs-rest.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const sha = (name: string): string => Buffer.from(name).toString("hex").padEnd(40, "0").slice(0, 40);
const GREEN = sha("green");
const RED = sha("red");
const FIX = sha("fix");
const LATER = sha("later");
const LATEST = sha("latest");
const FILE = "test/ledger/every-reader-declares-itself.test.ts";
const FIX_PR = "https://github.com/o/r/pull/11";
const REVERT_PR = "https://github.com/o/r/pull/12";

interface Main {
  /** Main's first-parent chain, newest first. */
  chain: string[];
  /** Commits whose own CI run completed red; every other commit above GREEN has a cancelled run. */
  redRuns: string[];
  fix: { state: "open" | "closed"; merged: boolean };
  /** False while a fix run never reports back, as when its daemon stops. */
  fixReports: boolean;
}

/** A red main whose head is judged by an older run, with GitHub routed at the fetch level and a fake local test runner. */
function rig(t: TestContext, atHead: BaseProbeOutcome, judge?: FixProgressJudge) {
  const main: Main = { chain: [RED, GREEN], redRuns: [RED], fix: { state: "open", merged: false }, fixReports: true };
  const ledger = writeLedger([], { scope: t });
  const fixes: MainRepairFixRequest[] = [];
  const reverts: MainRepairRevertRequest[] = [];
  const logged: Array<Record<string, unknown>> = [];
  let clock = Date.parse("2026-12-26T22:30:00Z");
  const runOf = (commit: string) => {
    const conclusion = commit === GREEN ? "success" : main.redRuns.includes(commit) ? "failure" : "cancelled";
    return { id: 100 + main.chain.length - main.chain.indexOf(commit), name: "CI", head_sha: commit, status: "completed", conclusion };
  };
  const fetch = ((args: string[]) => {
    const path = args.find((arg) => arg.startsWith("repos/"))!.replace(/^repos\/o\/r\/?/, "");
    if (path === "") return { default_branch: "main" };
    if (path === "commits/main") return { sha: main.chain[0] };
    if (path.endsWith("/check-runs?per_page=100")) {
      const { conclusion } = runOf(path.split("/")[1]!);
      return { check_runs: conclusion === "cancelled" ? [] : [{ name: "ci", status: "completed", conclusion }] };
    }
    if (path.endsWith("/status")) return { statuses: [] };
    if (path.startsWith("actions/runs?")) return { workflow_runs: main.chain.map(runOf) };
    const run = /^actions\/runs\/(\d+)\/jobs/.exec(path)?.[1];
    if (run) return { jobs: [{ ...main.chain.map(runOf).find(({ id }) => id === Number(run))!, id: Number(run) * 10, name: "ci" }] };
    if (path.startsWith("commits?")) {
      return main.chain.map((commit, i) => ({ sha: commit, parents: main.chain.slice(i + 1, i + 2).map((parent) => ({ sha: parent })) }));
    }
    const commit = /^commits\/([a-f0-9]{40})$/.exec(path)?.[1];
    if (commit) return { parents: main.chain.slice(main.chain.indexOf(commit) + 1).slice(0, 1).map((parent) => ({ sha: parent })), files: [] };
    if (path === "pulls/11") {
      return { ...main.fix, head: { sha: "f".repeat(40) }, ...(main.fix.merged ? { merge_commit_sha: FIX } : {}) };
    }
    if (path === "pulls/12") return { state: "open", merged: false, head: { sha: "e".repeat(40) } };
    throw new Error(`unrouted: ${path}`);
  }) as GhApiFetcher;
  const start = (runId: string) => buildMainHealthRung("o", "r", {
    fetch,
    ledgerPath: ledger.path,
    runId,
    now: () => clock,
    log: (step, fields) => void logged.push({ step, ...fields }),
    issues: { create: async () => "issue", listOpen: async () => [], comment: async () => {}, closeWithComment: async () => {} },
    ...(judge ? { judgeRepairProgress: judge } : {}),
    readRequiredChecks: () => ["ci"],
    readCiFailures: () => [{ name: "ci", conclusion: "FAILURE", logTail: `not ok 1 - a reader declares itself\n  location: '/w/r/${FILE}:9:3'` }],
    mergeReader: {
      prMerge: () => undefined,
      prsMergedBetween: () => [],
      // On a straight line of merges, the merge base of two commits is the older one.
      mergeBase: (a, b) => (main.chain.indexOf(a) > main.chain.indexOf(b) ? a : b),
    },
    reproduceAt: async (_sha, files) => files.map((file) => ({ file, outcome: atHead, cached: false, duration_ms: 1 })),
    repair: {
      openFixPr: (request) => {
        fixes.push(request);
        return main.fixReports ? Promise.resolve(FIX_PR) : new Promise<never>(() => {});
      },
      openRevertPr: async (request) => { reverts.push(request); return { prUrl: REVERT_PR }; },
    },
  });
  let rung = start("daemon-1");
  return {
    main, fixes, reverts,
    restart: () => { rung = start("daemon-2"); },
    observe: async (ms = 60_000) => {
      clock += ms;
      await rung();
      await new Promise<void>((resolve) => setImmediate(resolve));
      return logged.findLast((row) => row.step === "main.health.observed")!;
    },
    land: () => { main.fix = { state: "closed", merged: true }; main.chain.unshift(FIX); },
    logged: (step: string) => logged.filter((row) => row.step === step),
    rows: (step: string) => readLedgerLines(ledger.path).filter((row) => row.step === step), // ledger-read-intent: live
  };
}

test("a merged main repair is not called insufficient by a red run from before its merge", async (t) => {
  const h = rig(t, "passes");
  await h.observe();
  assert.equal(h.fixes.length, 1, "the red gets its fix run");
  h.land();
  for (const head of [undefined, LATER, LATEST]) {
    if (head) h.main.chain.unshift(head); // a new head asks its question again, as on 2026-12-26
    assert.equal((await h.observe()).decided_by_sha, RED, "the last completed run is still the red one, below the fix");
  }
  assert.equal(h.fixes.length, 1, "no second fix run");
  assert.equal(h.reverts.length, 0, "no revert");
  assert.equal(h.logged("main.repair.fix_merged_awaiting_run")[0]?.decided_by_sha, RED, "the lane waits for a run that contains the fix");
  assert.equal((await h.observe()).state, "undetermined", "the red's own tests pass at the head, so nothing is left to repair");
});

test("a red that another merge may have repaired costs no new attempt until its tests answer at the head", async (t) => {
  const asked: string[] = [];
  const h = rig(t, "passes", async (input) => {
    asked.push(input.headSha);
    throw new Error("the judge is not needed here");
  });
  await h.observe();
  for (let tick = 0; tick < MAIN_REPAIR_STALL_TICKS; tick++) await h.observe(); // the fix pull request stops moving
  h.main.chain.unshift(LATER);
  await h.observe(MAIN_REPAIR_STALL_MS);
  h.main.chain.unshift(LATEST);
  await h.observe(MAIN_REPAIR_STALL_MS);
  assert.equal(h.fixes.length, 1);
  assert.equal(h.reverts.length, 0, "a stalled fix is not followed by a revert while the head has not answered");
  assert.deepEqual(asked, []);
  assert.equal((await h.observe()).head_reproduction, "cleared");
});

test("a fix run lost at a restart is not repeated until the red's tests answer at the head", async (t) => {
  const h = rig(t, "fails");
  h.main.fixReports = false;
  await h.observe();
  h.restart();
  h.main.chain.unshift(LATER);
  assert.equal((await h.observe()).head_reproduction, "pending");
  assert.equal(h.fixes.length, 1, "the head has not answered yet");
  assert.equal((await h.observe()).head_reproduction, "held");
  assert.equal(h.fixes.length, 2, "the red holds at the head, so the lost run is repeated");
  assert.equal(h.rows("main.repair.fix_refused").filter((row) => row.lost === true).length, 1);
});

test("a merged main repair whose tests still fail at the head goes on to the revert", async (t) => {
  const h = rig(t, "fails");
  await h.observe();
  h.land();
  assert.equal((await h.observe()).head_reproduction, "pending");
  assert.equal(h.reverts.length, 0, "the head has not answered yet");
  assert.equal((await h.observe()).head_reproduction, "held");
  assert.equal(h.reverts.length, 1, "the head holds the fix and still fails, so no completed run is needed");
  assert.match(h.reverts[0]!.whyFixInsufficient, new RegExp(`merged as ${FIX.slice(0, 12)}, and the red's own tests, run at ${FIX.slice(0, 12)}, which contains it, still fail`));
  assert.equal(h.rows("main.repair.revert_opened").length, 1);
});

test("a red whose tests cannot run at the head waits for a completed run that contains the repair", async (t) => {
  const h = rig(t, "unrunnable");
  await h.observe();
  h.land();
  await h.observe();
  assert.equal((await h.observe()).head_reproduction, "unrunnable");
  assert.equal(h.reverts.length, 0, "the only completed red run is older than the fix");
  h.main.redRuns.push(FIX);
  h.main.chain.unshift(LATER);
  await h.observe();
  await h.observe();
  assert.equal(h.reverts.length, 1);
  assert.match(h.reverts[0]!.whyFixInsufficient, new RegExp(`main's completed run of ${FIX.slice(0, 12)}, which contains it, is still red`));
});
