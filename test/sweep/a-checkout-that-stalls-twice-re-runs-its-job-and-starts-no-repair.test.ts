// ci.yml bounds a shard's checkout at 3 minutes and retries it once for 5. A job whose fetch stalled both times ran no code, but it
// reads as an ordinary failure: on 2026-12-26 #24189, #24198 and #24261 each got a fix round for one. LOG is the failing part
// of CI job 160606255237 (ci-shard 7/8 of #24333), with the step names that ci.yml's own guards hold.
import assert from "node:assert/strict";
import { test } from "node:test";

import { fetchCiFailuresAsync } from "#src/lib/tick-read-worker.js";
import * as sweep from "#src/lib/sweep.js";
import type { CiFailure, OpenPrView, SweepDeps } from "#src/lib/sweep.js";
import { CHECKOUT_ACTION, CHECKOUT_RETRY_NAME } from "#test/helpers/checkout-retry-pair.js";

const SHARD = "ci-shard (7/8)";
const JOB = "160606255237";
const FETCH = "[command]/usr/bin/git -c protocol.version=2 fetch --no-tags --prune --no-recurse-submodules origin " +
  "+refs/heads/*:refs/remotes/origin/* +refs/tags/*:refs/tags/* +35247518c8e116d5df0dffe142cf6dff6f8df289:refs/remotes/pull/24333/merge";
const FIRST = `The action 'Run ${CHECKOUT_ACTION}' has timed out after 3 minutes.`;
const RETRY = `The action '${CHECKOUT_RETRY_NAME}' has timed out after 5 minutes.`;
const NO_HEAD = "ambiguous argument 'HEAD': unknown revision or path not in the working tree.";
const LOG = [
  "##[group]Fetching the repository", FETCH, `##[error]${FIRST}`, `##[group]Run ${CHECKOUT_ACTION}`, "with:", "  fetch-depth: 0", "##[endgroup]",
  "[command]/usr/bin/git clean -ffdx", "[command]/usr/bin/git reset --hard HEAD", `##[error]fatal: ${NO_HEAD}`,
  "Use '--' to separate paths from revisions, like this:", "'git <command> [<revision>...] -- [<file>...]'",
  "##[warning]Unable to clean or reset the repository. The repository will be recreated instead.", "Initialized empty Git repository in /home/runner/work/r/.git/",
  "##[group]Fetching the repository", FETCH, `##[error]${RETRY}`, "##[group]Run actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9", "with:",
  "  name: flake-retry-shard-7", "##[endgroup]", "No files were found with the provided path: /home/runner/work/_temp/flake-retry. No artifacts will be uploaded.",
];
/** GitHub's own annotations for that job, in its order. */
const ANNOTATIONS = [RETRY, NO_HEAD, FIRST];

/** The failures the production reader makes of a red shard and its aggregators. */
async function read(log: readonly string[] | Error, annotations: string[] = ANNOTATIONS): Promise<CiFailure[]> {
  const red = [{ name: SHARD, conclusion: "FAILURE", detailsUrl: `https://github.com/o/r/actions/runs/1/job/${JOB}` },
    { name: "ci", conclusion: "FAILURE" }, { name: "ci-gate", conclusion: "FAILURE" }];
  return await fetchCiFailuresAsync("o", "r", red, 60, { fetchAnnotations: () => annotations,
    fetchJobLog: () => { if (log instanceof Error) throw log; return log.map((line) => `2026-12-26T12:18:51.7104719Z ${line}`).join("\n"); } });
}
const signatureOf = (failure: CiFailure | undefined) => sweep.classifyCiInfrastructureFailure({ conclusion: failure?.conclusion, logTail: failure?.logTail ?? "" });

test("a job whose checkout stalled twice is read as infrastructure, from its log or from its annotations", async () => {
  for (const failures of [await read(LOG), await read(LOG, []), await read(new Error("log gone"))]) {
    assert.deepEqual(failures.map((failure) => failure.name), [SHARD]);
    assert.equal(signatureOf(failures[0]), sweep.CHECKOUT_STALLED_TWICE, failures[0]?.logTail);
    assert.match(sweep.ciInfrastructureMatchedError(failures[0]!.logTail) ?? "", /Retry the checkout once .* timed out after 5 minutes\.$/);
  }
});

test("a stalled checkout beside any other failure keeps its fix round", async () => {
  const recovered = LOG.filter((line) => line !== `##[error]${RETRY}`);
  const shapes: Record<string, readonly string[]> = {
    "the retry worked and a test failed": [...recovered, "TAP version 13", "not ok 1 - a test", "# fail 1", "##[error]Process completed with exit code 1."],
    "the retry worked and a later step failed": [...recovered, "tsc: found nothing to check", "##[error]Process completed with exit code 2."],
    "the retry was refused": [...recovered, "##[error]fatal: could not read Username for 'https://github.com': terminal prompts disabled"],
    "another step failed as well": [...LOG, "##[error]Process completed with exit code 1."],
  };
  for (const [shape, log] of Object.entries(shapes)) assert.equal(signatureOf((await read(log, []))[0]), undefined, shape);
  assert.equal(sweep.classifyCiInfrastructureFailure({ conclusion: "CANCELLED", logTail: `##[error]${RETRY}` }), undefined);
  assert.equal(sweep.classifyCiInfrastructureFailure({ conclusion: "FAILURE", logTail: `##[error]${FIRST}` }), undefined, "one stall is what the retry is for");
});

test("a pull request red only on a twice-stalled checkout has that job re-run, and no repair starts", async () => {
  const ledger: Record<string, unknown>[] = [];
  const requeued: unknown[] = [];
  const fixes: unknown[] = [];
  const now = Date.parse("2026-12-26T12:19:00Z");
  const pr: OpenPrView = { prNumber: 24333, prUrl: "https://github.com/craigoley/remudero/pull/24333", taskId: "W1-T1", reviewState: "none", checksState: "red",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date(now - 60_000).toISOString(), headSha: "9".repeat(40), headRefName: "run-W1-T1-1",
    autoMergeArmed: false, ciFailures: await read(LOG) };
  const deps = { arm: () => {}, close: () => {}, escalate: () => {}, postReview: async () => {}, dispatchFix: (_pr: OpenPrView, evidence: unknown) => { fixes.push(evidence); },
    requeueCheck: (_pr: OpenPrView, check: { name: string; jobId?: string }) => { requeued.push([check.name, check.jobId]); return true; },
    ledgerPath: "/dev/null/ledger.ndjson", runId: "sweep-test", readLedger: () => ledger,
    appendLine: (_path: string, line: Record<string, unknown>) => { ledger.push(line); }, now: () => now } as unknown as SweepDeps;
  await sweep.runSweep([pr], deps, sweep.DEFAULT_SWEEP_POLICY);
  assert.deepEqual(requeued, [[SHARD, JOB]]);
  assert.deepEqual(fixes, [], "no worker is started for a job that ran no code");
  const row = ledger.find((line) => line.step === "sweep.ci_infrastructure_requeue");
  assert.deepEqual([row?.signature, row?.outcome], [sweep.CHECKOUT_STALLED_TWICE, "dispatched"]);
});
