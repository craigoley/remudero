// A known answer is found by task: a head that passed review and was armed takes the outcome of its task's merge. When two pull
// requests carried one task, the head of the one that was closed takes it too, and the review command declines a closed pull
// request that did not merge at the head it is asked for. On 2026-12-30 and 12-31 at least six of twelve cases were that one head.
// The review child here is a real process started by the production spawn; for the closed pull request it runs the real review command.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { spawnRmdReviewForFreshTree } from "#test/helpers/run-task-test.js";

const SONNET: cal.CalibrationModel = { provider: "claude", model: "claude-sonnet-5-5" };
const SOL: cal.CalibrationModel = { provider: "codex", model: "gpt-6.2-sol" };
const LUNA: cal.CalibrationModel = { provider: "cash", model: "gpt-6-luna" };
const NOW = Date.parse("2026-12-31T00:00:00Z");
const headOf = (pr: number): string => pr.toString(16).padStart(40, "0");

/** The real review command, with GitHub answering that the pull request is closed and was not merged. */
const CLOSED_CHILD = `
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const [root, , pr, ...rest] = process.argv.slice(2);
const { reviewCommand } = await import(pathToFileURL(join(${JSON.stringify(REPO_ROOT)}, "src/cli/commands/review.ts")).href);
process.exitCode = await reviewCommand({ JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start", acceptedReviewAttemptId: (id) => id,
  realDeps: () => ({ reviewWorktree: { fetch: () => { throw new Error("no fetch is due"); } } }) }, pr, rest, {
  resolveOwnerRepo: () => ({ owner: "acme", repo: "remudero" }), loadConfig: () => ({ root }), comparisonRestart: new AbortController().signal,
  reviewStartFreshness: { status: "current" },
  fetchView: () => ({ number: Number(pr), state: "closed", merged_at: null, html_url: "https://github.com/acme/remudero/pull/" + pr, body: "",
    head: { sha: Number(pr).toString(16).padStart(40, "0"), ref: "run-x" } }),
});
`;

/** What the review child does for the first case it is given; every later case gets a FAIL from the pinned model. */
type First = "closed" | "restart" | "failed";

/** An epoch of twenty escaped defects over the production ports, whose cases are reviewed by a real child process. */
async function epochWhoseFirstCase(t: TestContext, first: First, models: cal.CalibrationModel[]) {
  const root = ownedFixtureDir(t, "calibration-never-merged").dir;
  const checkout = join(root, "checkout");
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(checkout, "bin"), { recursive: true });
  const ledger = join(root, "state", "ledger.ndjson");
  const mode = join(root, "mode"), firstPr = join(root, "first-pr"), child = join(root, "closed-child.mjs");
  writeFileSync(mode, first);
  writeFileSync(child, CLOSED_CHILD);
  const row = (fields: string): string => `printf '{"ts":"2026-12-31T00:00:01.000Z","review_attempt_id":"%s",${fields}}\\n' "$attempt"`;
  writeFileSync(join(checkout, "bin", "rmd"), `#!/usr/bin/env bash
set -eu
pr="$2"; attempt=""; pin=""; head=""; prev=""
for a in "$@"; do case "$prev" in --review-attempt-id) attempt="$a";; --reviewer-model) pin="$a";; --calibration-head) head="$a";; esac; prev="$a"; done
[ -e "${firstPr}" ] || printf '%s' "$pr" > "${firstPr}"
if [ "$(cat "${firstPr}")" = "$pr" ]; then
  case "$(cat "${mode}")" in
    closed) cd "${REPO_ROOT}"; exec "${process.execPath}" --import tsx "${child}" "${root}" "$@";;
    restart) ${row('"step":"shadow.review.lane_aborted"')} >> "${ledger}"; exit 2;;
    failed) echo "no reviewer started" >&2; exit 2;;
  esac
fi
{ ${row('"step":"shadow.review.reviewer","provider":"%s","model":"%s","total_cost_usd":0.1')} "\${pin%%:*}" "\${pin#*:}"
  ${row('"step":"shadow.review.shadow_verdict","state":"failure","reviewer_outcome":"success","head_sha":"%s"')} "$head"; } >> "${ledger}"
`);
  chmodSync(join(checkout, "bin", "rmd"), 0o755);

  const outcomes: cal.CalibrationOutcomeInput[] = [];
  const reviewed = new Map<string, cal.CalibrationReviewedHead>();
  for (let pr = 1; pr <= 20; pr++) {
    outcomes.push({ task_id: `W1-T${9000 + pr}`, head_sha: headOf(pr), merge_sha: headOf(pr + 1000), outcome: "reverted" });
    reviewed.set(headOf(pr), { prUrl: `https://github.com/acme/remudero/pull/${pr}`, risk: "high" });
  }
  const rows: Array<Record<string, unknown>> = [];
  const of = (step: string) => rows.filter((r) => r.step === step);
  const config = { root, dailyCapUsd: 10, workerProviders: { enabled: ["claude", "codex", "cash"] } } as Config;
  const production = cal.calibrationPorts({ stateDir: join(root, "state"), clock: fixedClock(NOW), config, checkoutDir: checkout,
    spawnReview: spawnRmdReviewForFreshTree, ownStartFlag: "--judge-at-own-start",
    optionFlags: ({ reviewAttemptId }) => ["--review-attempt-id", reviewAttemptId], readUsage: async () => undefined,
    splitPriorRows: () => ({ cases: [], results: [] }), log: (r) => void rows.push(r), cashCaseReserveUsd: 1, casesPerPass: 1 });
  const ports: cal.ReviewerCalibrationPorts = { ...production,
    readOutcomes: async () => outcomes, readReviewedHeads: async () => reviewed, models: async () => models,
    // Rows go through JSON, as a pass reads them back from the ledger.
    readPriorRows: async () => JSON.parse(JSON.stringify({ cases: of(cal.REVIEW_CALIBRATION_CASE_STEP), results: of(cal.REVIEW_CALIBRATION_RESULT_STEP) })),
    idleSignal: async () => ({ liveness: { state: "up", quiet: true },
      headroom: { billingMode: "subscription", session: { percentUsed: 12 }, weekly: [{ label: "all models", percentUsed: 30 }] } }) };
  const pass = () => cal.scoreReviewersAgainstKnownAnswers(ports);
  assert.equal((await pass()).ran, 0, "the pass that freezes the epoch runs nothing");
  return { pass, ports, ledger, cases: () => of(cal.REVIEW_CALIBRATION_CASE_STEP), firstHead: () => headOf(Number(readFileSync(firstPr, "utf8"))),
    setMode: (next: First | "verdict") => writeFileSync(mode, next) };
}

test("a known-answer case whose pull request was closed without a merge is tried once, by one model, and the next case takes its place", async (t) => {
  const f = await epochWhoseFirstCase(t, "closed", [LUNA, SOL]);
  const { ran, scores } = await f.pass();
  assert.equal(ran, 1, "the case that has no answer takes no slot of the pass");
  assert.match(readFileSync(f.ledger, "utf8"), /"step":"review.skipped_closed_before_review"/, "the real review command declined it");
  const [dead, next] = f.cases();
  assert.deepEqual([dead?.case_id, dead?.verdict, dead?.exit_cause, dead?.cost_usd], [f.firstHead(), null, "closed-before-review", 0]);
  assert.equal(dead?.reason, "the case's pull request was not merged at the case's head");
  assert.notEqual(next?.case_id, f.firstHead());
  assert.equal(next?.verdict, "FAIL");
  assert.deepEqual(scores.map((s) => s.unmeasured), [0, 0], "it counts for no model");

  for (let i = 0; i < 3; i++) assert.equal((await f.pass()).ran, 1);
  assert.equal(f.cases().filter((r) => r.case_id === f.firstHead()).length, 1, "no later pass and no other model tries it again");
});

test("a known-answer case that was never merged does not hold a divergence incident's epoch", async (t) => {
  const f = await epochWhoseFirstCase(t, "closed", [SONNET, SOL]);
  f.ports.casesPerPass = 100;
  f.ports.divergenceIncidents = async () => [{ id: "model-divergence", provider: SONNET.provider, model: SONNET.model, baselineModels: [SOL.model] }];
  f.ports.capacity = async (provider) => ({ provider, readable: true, windows: [{ name: "weekly", usedPercent: 10 }] });
  assert.equal((await f.pass()).ran, 38, "nineteen cases by two models");
  const outcomes = await f.ports.readOutcomes();
  const reviewed = await f.ports.readReviewedHeads();
  for (let pr = 21; pr <= 40; pr++) {
    outcomes.push({ task_id: `W1-T${9000 + pr}`, head_sha: headOf(pr), merge_sha: headOf(pr + 1000), outcome: "reverted" });
    reviewed.set(headOf(pr), { prUrl: `https://github.com/acme/remudero/pull/${pr}`, risk: "high" });
  }
  assert.equal((await f.pass()).epoch, 2);
});

test("a known-answer review stopped for a restart uses none of the case's three attempts", async (t) => {
  const f = await epochWhoseFirstCase(t, "restart", [SOL]);
  for (let i = 0; i < 4; i++) assert.equal((await f.pass()).ran, 1);
  assert.deepEqual(f.cases().map((r) => [r.case_id, r.verdict, r.interrupted]), Array(4).fill([f.firstHead(), null, true]));
  f.setMode("verdict");
  await f.pass();
  assert.deepEqual([f.cases().at(-1)?.case_id, f.cases().at(-1)?.verdict], [f.firstHead(), "FAIL"]);
});

test("a known-answer review that ends without a verdict records its child's exit cause and uses an attempt", async (t) => {
  const f = await epochWhoseFirstCase(t, "failed", [SOL]);
  for (let i = 0; i < 4; i++) await f.pass();
  assert.deepEqual(f.cases().map((r) => r.exit_cause), ["not-reported", "not-reported", "not-reported", undefined]);
  assert.equal(f.cases()[0]?.reason, "the review exited 2 (not-reported) with no shadow verdict: no reviewer started");
  assert.equal(f.cases()[3]?.verdict, "FAIL", "after three attempts the next case runs");
});
