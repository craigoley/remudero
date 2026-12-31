import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { buildMainHealthRung, type MainRepairFixRequest } from "#src/lib/main-health-rung.js";
import { readLedgerLines } from "#src/lib/status.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const RED = "a".repeat(40);
const GREEN = "b".repeat(40);
const SHARD = "ci-shard (1/8)";
const FILE = "test/ledger/archive-reader.test.ts";
const TITLE = "the archive reader declares the step it reads";
const SHARD_LOG = `not ok 1 - ${TITLE}\nnot ok 1 - ${FILE}`;
const FIX_PR = "https://github.com/o/r/pull/12";
const REFUSED = "main.repair.fix_refused";
const completed = (id: number, name: string, conclusion: string) => ({ id, name, status: "completed", conclusion });

function repair(t: TestContext, openFixPr: (request: MainRepairFixRequest) => string | undefined, shardReadable = true) {
  const ledger = writeLedger([], { scope: t });
  const requests: MainRepairFixRequest[] = [];
  let clock = Date.now();
  const redJobs = [completed(20, "ci", "failure"), completed(21, SHARD, "failure")];
  const rung = buildMainHealthRung("o", "r", {
    fetch: async (args) => {
      const path = args[1]?.replace("repos/o/r", "");
      if (path === "") return { default_branch: "main" };
      if (path === "/commits/main") return { sha: RED };
      if (path === `/commits/${RED}`) return { parents: [{ sha: GREEN }], files: [] };
      if (path?.endsWith("/check-runs?per_page=100")) return { check_runs: redJobs };
      if (path?.endsWith("/status")) return { statuses: [] };
      if (path?.startsWith("/actions/runs?")) return { workflow_runs: [
        { ...completed(2, "CI", "failure"), head_sha: RED },
        { ...completed(1, "CI", "success"), head_sha: GREEN },
      ] };
      if (path?.includes("/runs/2/jobs?")) return { jobs: redJobs };
      if (path?.includes("/runs/1/jobs?")) return { jobs: [completed(10, "ci", "success")] };
      throw new Error(`unexpected GitHub request: ${args.join(" ")}`);
    },
    ledgerPath: ledger.path,
    runId: "DAEMON",
    now: () => clock,
    readRequiredChecks: () => ["ci"],
    mergeReader: { prMerge: () => undefined, mergeBase: () => GREEN, prsMergedBetween: () => [] },
    readCiFailures: (checks) => {
      if (!shardReadable && checks?.some((check) => check.name === SHARD)) throw new Error("HTTP 502 reading the shard log");
      return (checks ?? []).map((check) => ({
        name: check.name!,
        conclusion: "FAILURE",
        logTail: check.name === SHARD ? SHARD_LOG : "A CI shard failed. See the shard log.",
      }));
    },
    log: (step, fields) => {
      if (step === "main.health.error") assert.fail(JSON.stringify(fields));
    },
    issues: { create: () => assert.fail("repair still owns this red"), listOpen: () => [] },
    judgeRepairProgress: async () => ({ verdict: "continue", reason: "another attempt is warranted" }),
    repair: {
      openFixPr: (request) => {
        requests.push(request);
        return openFixPr(request);
      },
      openRevertPr: () => assert.fail("the judge approved another fix"),
    },
  });
  return {
    requests,
    restoreShardLog: () => { shardReadable = true; },
    observe: async () => {
      clock += 6 * 60_000;
      await rung();
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
    rows: () => readLedgerLines(ledger.path), // ledger-read-intent: live
  };
}

test("W1-T20272: main.repair.fix_refused no longer recurs", async (t) => {
  const main = repair(t, (request) =>
    request.testFiles.includes(FILE) && request.failingTestTitles.includes(TITLE) ? FIX_PR : undefined, false);
  await main.observe();
  assert.deepEqual(main.requests[0]?.testFiles, []);
  main.restoreShardLog();
  await main.observe();

  assert.equal(main.requests.length, 2);
  assert.deepEqual(main.requests[1]?.testFiles, [FILE]);
  assert.match(main.requests[1]!.logExcerpt, new RegExp(TITLE));
  assert.equal(main.rows().filter((row) => row.step === REFUSED).length, 1);
  assert.deepEqual(main.rows().filter((row) => row.step === "main.repair.fix_opened").map((row) => row.pr_url), [FIX_PR]);
});

test("W1-T20272: the symptom is still recorded when its failure occurs", async (t) => {
  const main = repair(t, () => undefined);
  await main.observe();

  assert.equal(main.requests.length, 1);
  assert.deepEqual(main.requests[0]?.testFiles, [FILE]);
  assert.ok(main.requests[0]?.failingTestTitles.includes(TITLE), "the dispatcher has a shard test witness");
  assert.deepEqual(main.rows().filter((row) => row.step === REFUSED).map(({ offending_sha, reason, withheld, lost }) => ({
    offending_sha, reason, withheld, lost,
  })), [{ offending_sha: RED, reason: "the fix run opened no pull request", withheld: undefined, lost: undefined }]);
});
