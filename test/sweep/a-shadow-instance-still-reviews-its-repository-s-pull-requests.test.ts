// W1-T13733 — a shadow instance's sweep reviews its repository's open pull requests and posts remudero-review
// exactly as a live instance does; only arming and merging stay refused. The private catalog's review gate depends
// on it: a shadow instance must post the verdict that gate reads.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildSweepEffects, runSweep, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { Config } from "#src/lib/config.js";

const HEAD = "1373313733137331373313733137331373313733";
const PR = 13733;
const TASK = "W1-T13733";
const PR_URL = `https://github.com/craigoley/remudero-ops/pull/${PR}`;
const REPOSITORY = "repos/craigoley/remudero-ops";
const BODY = `Remudero-Task: ${TASK}`;

function view(overrides: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: PR, prUrl: PR_URL, taskId: TASK, headSha: HEAD,
    headRefName: `run-${TASK}-1795038804000`,
    autoMergeArmed: false, reviewState: "none", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: new Date().toISOString(),
    ...overrides,
  };
}

async function pass(repoMode: "shadow" | "live", pr: OpenPrView) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t13733-${repoMode}-`));
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const config = { root, claudeBin: "/bin/true" } as Config;
  const runId = `t13733-${repoMode}`;
  const pull = {
    number: PR, state: "open", html_url: PR_URL, body: BODY, updated_at: pr.lastActivityAt,
    head: { ref: pr.headRefName, sha: HEAD }, base: { ref: "main" },
  };
  try {
    return await withGhShim([
      { when: `${REPOSITORY}/pulls/${PR}`, stdout: JSON.stringify(pull) },
      { when: `/commits/${HEAD}/statuses?`, stdout: "[]" },
      { when: `/commits/${HEAD}/status`, stdout: '{"statuses":[]}' },
      { when: "pr diff", stdout: "" },
      { when: "", stdout: "{}" },
    ], async (shim) => {
      const reviewed: string[] = [];
      const logs: Array<{ step: string; fields: Record<string, unknown> }> = [];
      const log = (step: string, fields: Record<string, unknown> = {}) => { logs.push({ step, fields }); };
      const effects = buildSweepEffects({
        owner: "craigoley", repo: "remudero-ops", repoMode, config,
        ledgerPath, runId, plan: { tasks: [], byId: new Map() }, log,
        reviewCommandImpl: async (prNumber, args, options) => {
          reviewed.push(prNumber);
          assert.deepEqual(args, ["--repo", "remudero-ops"]);
          assert.equal(options.executionMode, "semantic");
          if (options.onPhase) options.onPhase("reviewing");
          const { reviewCommand } = await import("#src/cli/commands/review.js");
          return reviewCommand({
            GIT_UNTRACKED_FILES_ALL: "all", JUDGE_AT_OWN_START_FLAG: "--judge-at-own-start",
            acceptedReviewAttemptId: () => undefined, attributeWorkerStreamEvent: (event) => event,
            ledgeredNonDispatchSpawn: (_lane, raw) => raw ?? (() => { throw new Error("unexpected spawn"); }) as never,
            lintPlanForReview: async () => ({ ok: true, errors: [] } as never), liveWorkerRunIds: new Set(),
            materializeReviewWorktree: async () => { throw new Error("unexpected materialization"); },
            readHeadShaRest: () => HEAD, readMainPlanTreeSha: () => "", realDeps: () => ({ reviewWorktree: { fetch: () => {} } }) as never,
            reviewPostedDescription: () => "fixture", reviewWorkerLockId: (id) => id, reviewerClockBoundMs: () => 0,
            reviewSubjectGit: () => "", reviewWorktreeAsync: { fetch: () => {} },
          } as never, String(PR), ["--repo", "remudero-ops"], {
            fetchView: () => ({ number: PR, state: "open", html_url: PR_URL, body: BODY,
              head: { sha: HEAD, ref: `run-${TASK}-1795038804000` }, base: { ref: "main" } }),
            loadConfig: () => config,
            fetchHead: () => {},
            reviewerCodeFreshness: () => ({ fresh: true } as never),
            postStatus: async (input: { post: (...args: unknown[]) => unknown; state: string }) => {
              execFileSync("gh", ["api", "-X", "POST", `${REPOSITORY}/statuses/${HEAD}`,
                "-f", "context=remudero-review", "-f", `state=${input.state}`], { encoding: "utf8" });
              return { posted: true } as never;
            },
            runReview: async () => ({ state: "failure", summary: "fixture failure", criteria: [] } as never),
            executionMode: "semantic", readReviewStatusHistory: () => ({ statuses: [] } as never),
          });
        },
      });
      const deps: SweepDeps = {
        arm: effects.arm, postReview: effects.postReview, close: () => {}, dispatchFix: () => {}, escalate: () => {},
        ledgerPath, runId, readLedgerUnion: () => ({ complete: false, lines: [] }),
      };
      const arm = await withLiveWritesAllowed(async () => {
        await runSweep([pr], deps);
        if (pr.reviewState === "success") return effects.arm(pr);
      });
      return { reviewed, logs, arm, calls: shim.calls() };
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function reviewStatusWrites(calls: string[]): string[] {
  return calls.filter((call) => call.startsWith("api -X POST ") && call.includes(" -f context=remudero-review "))
    .map((call) => call.split(" -f description=")[0]!);
}

test("W1-T13598 criterion 1: shadow and live sweeps publish the same review statuses on the exact head (W1-T13733 criterion 1)", async () => {
  const pr = view();
  const live = await pass("live", pr);
  assert.deepEqual(live.reviewed, [String(PR)]);
  const expected = ["pending", "failure"].map((state) =>
    `api -X POST ${REPOSITORY}/statuses/${HEAD} -f context=remudero-review -f state=${state}`);
  assert.deepEqual(reviewStatusWrites(live.calls), expected,
    JSON.stringify(live.logs.filter(({ step }) => /failed|refused|stood_down/.test(step))));
  const shadow = await pass("shadow", pr);
  assert.deepEqual(shadow.reviewed, live.reviewed, "the shadow instance runs the same review");
  assert.deepEqual(reviewStatusWrites(shadow.calls), expected,
    JSON.stringify(shadow.logs.filter(({ step }) => /failed|refused|stood_down/.test(step))));
});

test("W1-T13598 criterion 2: shadow arm returns shadow-refused without a merge attempt (W1-T13733 criterion 2)", async () => {
  const shadow = await pass("shadow", view({ reviewState: "success" }));
  assert.equal(shadow.arm, "shadow-refused");
  assert.ok(shadow.logs.some((row) => row.step === "automerge.shadow_refused" && row.fields.pr_url === PR_URL));
  assert.deepEqual(shadow.calls.filter((call) => /\/merge\b|pr merge/.test(call)), []);
  assert.deepEqual(shadow.reviewed, [], "an already-reviewed head is not reviewed again");
});
