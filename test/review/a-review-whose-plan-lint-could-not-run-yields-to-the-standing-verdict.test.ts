// W1-T16992 — a review whose own plan lint could not run never replaces another run's terminal verdict on the same
// head and input digest. OBSERVED 2026-12-13/15 on remudero-site: a plan run reviewing its own PR could not start its
// lint child and posted "lint-plan could not run" over the sweep's verdict on the same head and input: 56 s after a
// PASS on #350, and 51 s after a real lint FAIL on #377, whose reason it hid. A lint that could not run judged nothing.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Config } from "#src/lib/config.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
// Namespace imports, so this file loads at the merge base and its tests fail there as tests.
import * as reviewCommand from "#src/cli/commands/review.js";
import { reviewInputDigest, type PlanLintOutcome } from "#src/lib/review.js";
import { readLedgerLines } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { runReview } from "#test/helpers/run-task-test.js";
import { ghShim, type GhShim } from "#test/helpers/gh-shim.js";

const TASK_ID = "PORTAL-T94";
const PR_NUMBER = 377;
const PR_URL = `https://github.com/acme/site/pull/${PR_NUMBER}`;
const HEAD_SHA = "bc8296ab48cbfefba8d216f5f77e6e125857dbdd";
const SHARD = `plan/tasks.d/${TASK_ID}.yaml`;
// A plan-only diff: the review rests its PASS on its own lint-plan run.
const DIFF = [`diff --git a/${SHARD} b/${SHARD}`, `--- a/${SHARD}`, `+++ b/${SHARD}`, "@@ -1 +1 @@", "-status: queued", "+status: queued # noted"].join("\n");
const CRITERION = { claim: "the shard carries its note", proof: `grep: noted ${SHARD}` };
const BODY = `Remudero-Task: ${TASK_ID} Acceptance: ${CRITERION.claim} — ${CRITERION.proof} matched`;
const DIGEST = reviewInputDigest(HEAD_SHA, BODY);
const UNRUN: PlanLintOutcome = { ran: false, reason: "lint-plan exited 1 with no summary" };
const PLANNER_RUN = "review-PR377-1797357322345";
const SWEEP_RUN = "review-PR377-1797357263959";

interface Harness { root: string; ledgerPath: string; shim: GhShim; statusPosts: () => string[]; rows: () => Array<Record<string, unknown>>; cleanup: () => void }

function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t16992-`));
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(join(root, "head", "plan", "tasks.d"), { recursive: true });
  writeFileSync(join(root, "head", "plan", "tasks.yaml"), "[]\n");
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const shim = ghShim([
    { when: "/statuses?", stdout: "[[]]" },
    { when: "headRefOid", stdout: JSON.stringify({ headRefOid: HEAD_SHA }) },
    { when: "pr diff", stdout: DIFF },
    { when: "pulls/", stdout: JSON.stringify({ number: PR_NUMBER, html_url: PR_URL, updated_at: "t", body: BODY, state: "open",
      head: { ref: "run-PLAN-expand-1", sha: HEAD_SHA } }) },
    { when: "/status", stdout: JSON.stringify({ state: "pending", statuses: [] }) },
  ], { kind: "t16992" });
  const posts = () => shim.calls().filter((call) => call.includes(`statuses/${HEAD_SHA}`) && call.includes("context=remudero-review"));
  return {
    root, ledgerPath, shim, rows: () => readLedgerLines(ledgerPath),
    statusPosts: () => posts().map((call) => /state=(\w+)/.exec(call)?.[1] ?? "unknown").filter((state) => state !== "pending"),
    cleanup: () => { rmSync(root, { recursive: true, force: true }); rmSync(shim.dir, { recursive: true, force: true }); },
  };
}

/** The REAL review on a plan-only PR, with the plan lint and the standing-verdict read injected. */
async function review(h: Harness, opts: { lint: PlanLintOutcome; standing: () => Promise<reviewCommand.StandingReviewTerminal | undefined> }) {
  const priorPath = process.env.PATH;
  process.env.PATH = `${h.shim.dir}:${priorPath ?? ""}`;
  const disarms: string[] = [];
  try {
    const result = await withLiveWritesAllowed(() => runReview({
      owner: "acme", repo: "site", prUrl: PR_URL, task: { id: TASK_ID, acceptance: [CRITERION] },
      report: BODY, settingsFile: join(h.root, "settings.json"), config: { claudeBin: "/bin/true", root: h.root } as Config,
      log: (step: string, extra: Record<string, unknown> = {}) => appendLedger(h.ledgerPath, { run_id: PLANNER_RUN, task_id: TASK_ID, step, lane: "review", ...extra }),
      say: () => {}, account: (r: WorkerResult) => r, spawnReviewer: false, readReviewReuseFacts: () => undefined,
      lintPlanForReviewFn: () => Promise.resolve(opts.lint),
      readStandingReviewTerminal: opts.standing,
      disarm: (url: string) => { disarms.push(url); return "not-armed" as const; },
      arm: async () => "armed" as const,
      ledgerPath: h.ledgerPath, runId: PLANNER_RUN,
    } as never));
    return { result, disarms };
  } finally {
    process.env.PATH = priorPath;
  }
}

test("W1-T16992 criterion 1: a plan-only FAIL whose lint could not run yields to another run's terminal verdict on the same head and input", async (t) => {
  for (const state of ["success", "failure"] as const) {
    await t.test(`the standing verdict is a ${state}`, async () => {
      const h = harness();
      try {
        const { result, disarms } = await review(h, { lint: UNRUN, standing: async () => ({ state, runId: SWEEP_RUN, inputDigest: DIGEST }) });
        assert.equal(result.state, "failure", "the computed verdict is the lint-unrun FAIL");
        assert.deepEqual(h.statusPosts(), [], `no remudero-review verdict is posted; posts: ${h.statusPosts().join(",")}`);
        assert.deepEqual(disarms, [], "the auto-merge arm is left as it stands");
        assert.match(result.verdictWithheld ?? "", new RegExp(`plan lint could not run .*run ${SWEEP_RUN}'s ${state} on the same head and input stands`));
        const refused = h.rows().find((row) => row.step === "review.post_refused");
        assert.ok(refused, "the withheld verdict is a refused post, which settles this run's claim");
        assert.equal(refused.reason, result.verdictWithheld);
        assert.equal(refused.review_input_digest, DIGEST);
        assert.equal(h.rows().some((row) => row.step === "review.posted"), false, "no posted verdict is recorded");
      } finally { h.cleanup(); }
    });
  }
});

test("W1-T16992 criterion 2: with no standing verdict from another run on this head and input, the lint-unrun FAIL posts as before", async (t) => {
  const cases: Array<[string, () => Promise<reviewCommand.StandingReviewTerminal | undefined>]> = [
    ["no terminal verdict, or one this run cannot read", async () => undefined],
    ["the terminal verdict is this run's own", async () => ({ state: "success", runId: PLANNER_RUN, inputDigest: DIGEST })],
    ["the terminal verdict judged another input", async () => ({ state: "success", runId: SWEEP_RUN, inputDigest: "v2:other" })],
    ["the terminal verdict names no writer", async () => ({ state: "success" })],
  ];
  for (const [name, standing] of cases) {
    await t.test(name, async () => {
      const h = harness();
      try {
        const { result } = await review(h, { lint: UNRUN, standing });
        assert.equal(result.verdictWithheld, undefined);
        assert.deepEqual(h.statusPosts(), ["failure"], "the plan-only PASS stays withheld: the FAIL is posted");
      } finally { h.cleanup(); }
    });
  }
  await t.test("a lint that ran and failed never reads a standing verdict", async () => {
    const h = harness();
    try {
      const { result } = await review(h, { lint: { ran: true, label: "fixture", checked: 1, violations: [`${TASK_ID} [grep-proof-bare-identifier] c1`] },
        standing: async () => assert.fail("only a lint that could not run yields") });
      assert.equal(result.verdictWithheld, undefined);
      assert.deepEqual(h.statusPosts(), ["failure"]);
    } finally { h.cleanup(); }
  });
});

test("W1-T16992: the standing verdict is the newest terminal status with the newest writer marker at the head", async () => {
  const marker = (run: string, input: string) => `rubric\n<!-- remudero-review writer run=${run} input=${input} code=${"c".repeat(40)} -->`;
  const pages: Record<string, unknown[]> = {
    [`repos/acme/site/commits/${HEAD_SHA}/statuses?per_page=100&page=1`]: [
      { context: "remudero-review", state: "failure", description: "FAIL" },
      { context: "remudero-review", state: "pending", description: "pending" },
      { context: "Vercel", state: "success" }],
    [`repos/acme/site/pulls/${PR_NUMBER}/reviews?per_page=100&page=1`]: [
      { commit_id: HEAD_SHA, submitted_at: "2026-12-15T17:55:00Z", body: marker(SWEEP_RUN, DIGEST) },
      { commit_id: "0".repeat(40), submitted_at: "2026-12-15T18:00:00Z", body: marker("review-PR377-old", "v2:old") },
      { commit_id: HEAD_SHA, submitted_at: "2026-12-15T17:54:00Z", body: "no marker" }],
  };
  const read = (args: string[]) => pages[args[1]!] ?? assert.fail(`unexpected read ${args.join(" ")}`);
  assert.deepEqual(await reviewCommand.readStandingReviewTerminal("acme", "site", PR_URL, HEAD_SHA, read),
    { state: "failure", runId: SWEEP_RUN, inputDigest: DIGEST });
  assert.equal(await reviewCommand.readStandingReviewTerminal("acme", "site", PR_URL, HEAD_SHA, () => { throw new Error("rate limited"); }),
    undefined, "an unreadable history yields to nothing");
});
