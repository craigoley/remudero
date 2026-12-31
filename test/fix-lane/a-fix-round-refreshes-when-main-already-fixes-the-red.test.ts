import assert from "node:assert/strict";
import test from "node:test";

import type { BaseProbeFile } from "#src/lib/base-reproduction.js";
import type { Config } from "#src/lib/config.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import type { Mount } from "#src/lib/mounts.js";
import type { ReviewVerdict } from "#src/lib/review.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

// W1-T14595: main's fix can sit in a file the CI log never names, so the exact-path refresh misses it and a fix
// round patches a red main already fixes. These rungs run the failing suites on a trial merge first.

const MAIN = "3".repeat(40);
const HEAD = "4".repeat(40);
const PR = 14595;
const CHECK = "coverage-shard (4/8)";
const FILE = "test/a-failing-suite.test.ts";
const NEXT_FILE = "test/a-second-suite.test.ts";
const tap = (file: string) => `not ok 3 - checkpoint\n    at file:///workspace/remudero/${file}:88:3`;
type Row = Record<string, unknown>;
type Outcome = BaseProbeFile["outcome"];

const MOUNT: Mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 };

function review(state: "success" | "failure", headSha = HEAD): ReviewVerdict & { headSha: string; reviewerOutcome: string } {
  return {
    state, criteria: [{ claim: "the repair works", proof: "unit test", met: state === "success", reason: "", proof_exec: "not_executable" }],
    testTheater: false, summary: state, floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha, reviewerOutcome: state,
  };
}

function worker(): WorkerResult {
  return {
    sessionId: "fix-session", costUsd: 0, numTurns: 1, text: "fixed", blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
}

interface RungOpts {
  /** One entry per trial merge, the last repeating: every failing file's outcome, or a throw. */
  merged: Array<Outcome | "throws" | "stops at the first failure">;
  failures?: Array<{ name: string; logTail: string }>;
  baseChanged?: string[];
  behindBy?: number;
  ledger?: Row[];
  updateOk?: boolean;
  /** CI after each push; green once exhausted. A red round then reads {@link NEXT_FILE}. */
  ci?: Array<"red" | "green">;
  /** The compare read throws from this call on. */
  factsThrowFrom?: number;
  /** A ledger on disk, read by the rung's own readers in place of {@link ledger}. */
  ledgerPath?: string;
}

async function rung(opts: RungOpts) {
  const events: string[] = [];
  const logged: Array<{ step: string; extra?: Row }> = [];
  const probes: Array<{ headSha: string; files: readonly string[]; mainSha: string }> = [];
  const waits = [...(opts.ci ?? [])];
  let factReads = 0;
  // A small fixture checkout: the rung's pre-push preflight reads it, never this repository.
  const checkout = gitRepo().dir;
  const outcome = await runFixRung({
    taskId: "W1-T14595", runId: "W1-T14595-1796711681572", task: { id: "W1-T14595", title: "refresh when main fixes the red" },
    prUrl: `https://github.com/acme/remudero/pull/${PR}`, branch: "run-W1-T14595-1796711681572", worktreePath: checkout,
    initialSessionId: "implement-session", mount: MOUNT, settingsFile: "/tmp/w1-t14595-settings.json", config: {} as Config,
    budgetUsd: 5, strikeCap: opts.ci ? 2 : 1, initialReview: review("failure"),
    ciFailures: opts.failures ?? [{ name: CHECK, logTail: tap(FILE) }],
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: checkout, reviewerMount: MOUNT },
    deps: {
      spawn: async () => { events.push("spawn"); return worker(); },
      waitForCiGreen: async () => waits.shift() ?? ("green" as const),
      fetchCiFailures: async () => [{ name: CHECK, logTail: tap(NEXT_FILE) }],
      fetchPrBody: async () => "PR body",
      runReview: async () => review("success", "fixed-head"),
      push: () => events.push("push"),
      issues: {} as IssueGateway,
      ledgerPath: opts.ledgerPath ?? "/tmp/w1-t14595-ledger.ndjson",
      ledgerLines: opts.ledgerPath === undefined ? () => opts.ledger ?? [] : undefined,
      log: (step: string, extra?: Row) => { events.push(step); logged.push({ step, extra }); },
      say: () => {},
      account: (result: WorkerResult) => result,
      // Main changed a module the CI log never names, so the exact-path decision declines.
      readRedBaseRefreshFacts: async () => {
        factReads++;
        if (opts.factsThrowFrom !== undefined && factReads >= opts.factsThrowFrom) throw new Error("compare 502");
        return { behindBy: opts.behindBy ?? 5, baseChangedFiles: opts.baseChanged ?? ["src/lib/some-module.ts"] };
      },
      updateBranch: async () => {
        events.push("update-branch");
        return opts.updateOk === false ? { ok: false, error: "422 head moved" } : { ok: true };
      },
      readMainTip: async () => MAIN,
      reproduceFailingTestsOnMerge: async (pr, files, mainSha) => {
        const result = opts.merged[probes.length] ?? opts.merged.at(-1)!;
        probes.push({ headSha: pr.headSha!, files, mainSha });
        if (result === "throws") throw new Error("probe worktree unavailable");
        return files.map((file, index) => ({ file, duration_ms: 3, cached: false,
          outcome: result !== "stops at the first failure" ? result : index === 0 ? "fails" : "unrunnable" }));
      },
    },
  });
  const row = (step: string) => logged.find((entry) => entry.step === step)?.extra;
  return { outcome, events, probes, row };
}

test("W1-T14595: a red main already fixes is refreshed, not edited", async () => {
  const fixed = await rung({ merged: ["passes"] });
  assert.equal(fixed.outcome.outcome, "base_refreshed");
  assert.equal(fixed.outcome.strikes, 0);
  assert.deepEqual(fixed.probes, [{ headSha: HEAD, files: [FILE], mainSha: MAIN }]);
  assert.ok(fixed.events.includes("update-branch"));
  assert.equal(fixed.events.includes("spawn"), false, "no worker, so no file is edited");
  assert.equal(fixed.events.includes("push"), false);
  assert.deepEqual(fixed.row("fix.main_already_fixed"),
    { pr_number: PR, head_sha: HEAD, main_sha: MAIN, checks: [CHECK], test_files: [FILE] });
  assert.deepEqual(fixed.row("fix.base_refreshed")?.red_checks, [CHECK], "a later pass can tell this red was refreshed");
  assert.equal(fixed.row("refresh.clearance")?.merged_verdict, "clear");

  // Main also changed the failing test itself: the path-match refresh names main's fix too.
  const matched = await rung({ merged: ["passes"], baseChanged: [FILE] });
  assert.equal(matched.outcome.outcome, "base_refreshed");
  assert.equal(matched.events.includes("spawn"), false);
  assert.equal(matched.row("fix.main_already_fixed")?.main_sha, MAIN);

  // A red that appears after this rung's own push is checked against main before the next round.
  const later = await rung({ merged: ["fails", "passes"], ci: ["red"] });
  assert.equal(later.outcome.outcome, "base_refreshed");
  assert.equal(later.events.filter((event) => event === "spawn").length, 1, "the second round never starts");
  assert.deepEqual(later.probes.map((probe) => probe.files), [[FILE], [NEXT_FILE]]);
  assert.deepEqual(later.row("fix.main_already_fixed")?.test_files, [NEXT_FILE]);
});

test("W1-T14595: a red that reproduces with main merged still gets a fix round", async () => {
  const real = await rung({ merged: ["fails"] });
  assert.equal(real.outcome.outcome, "fixed");
  assert.equal(real.outcome.strikes, 1);
  assert.ok(real.events.includes("spawn"));
  assert.equal(real.events.includes("update-branch"), false);
  assert.equal(real.row("fix.main_already_fixed"), undefined);
  assert.equal(real.row("refresh.clearance")?.merged_verdict, "reproduced");
  assert.equal(real.row("refresh.clearance")?.main_sha, MAIN);

  // A suite that did not run and pass proves nothing: the round proceeds and the row says why.
  for (const merged of ["absent", "unrunnable"] as const) {
    const unproven = await rung({ merged: [merged] });
    assert.equal(unproven.outcome.outcome, "fixed", merged);
    assert.equal(unproven.events.includes("update-branch"), false, merged);
    assert.ok(unproven.row("fix.main_fix_unproven"), merged);
  }
  const thrown = await rung({ merged: ["throws"] });
  assert.equal(thrown.outcome.outcome, "fixed");
  assert.match(String(thrown.row("fix.base_refresh_read_error")?.error), /probe worktree unavailable/);

  const laterUnread = await rung({ merged: ["fails"], ci: ["red"], factsThrowFrom: 2 });
  assert.equal(laterUnread.events.filter((event) => event === "spawn").length, 2);
  assert.match(String(laterUnread.row("fix.base_refresh_read_error")?.error), /compare 502/);

  const refused = await rung({ merged: ["passes"], updateOk: false });
  assert.equal(refused.outcome.outcome, "fixed");
  assert.equal(refused.row("fix.base_refresh_failed")?.error, "422 head moved");
  assert.equal(refused.row("fix.main_already_fixed"), undefined);
});

test("a trial merge that stopped at its first failing file is recorded as a refusal, and the red gets its fix round", async () => {
  const stopped = await rung({ merged: ["stops at the first failure"], failures: [{ name: CHECK, logTail: `${tap(FILE)}\n${tap(NEXT_FILE)}` }] });
  assert.deepEqual(stopped.probes[0]?.files, [FILE, NEXT_FILE]);
  assert.equal(stopped.outcome.outcome, "fixed");
  assert.equal(stopped.events.includes("update-branch"), false);
  assert.equal(stopped.row("fix.main_fix_unproven"), undefined, "a file that failed is an answer, not a missing one");
  const refusal = stopped.row("refresh.clearance");
  assert.deepEqual([refusal?.refresh, refusal?.evidence, refusal?.merged_verdict], [false, "partial", "partial"]);
  assert.equal(refusal?.reason, `${FILE} still fails on a trial merge with main`);
});

const refreshedBefore: Row = { step: "fix.base_refreshed", pr_number: PR, red_checks: [CHECK], test_files: [FILE] };

test("W1-T14595: an earlier refresh is read from the ledger on disk, rotations included", async () => {
  const empty = writeLedger();
  const first = await rung({ merged: ["passes"], ledgerPath: empty.path });
  assert.equal(first.outcome.outcome, "base_refreshed");

  const rotated = writeLedger([], { rotations: [{ at: "2026-12-01T00:00:00.000Z", rows: [refreshedBefore] }] });
  const repeat = await rung({ merged: ["passes"], ledgerPath: rotated.path });
  assert.deepEqual(repeat.probes, []);
  assert.equal(repeat.events.includes("update-branch"), false);
  assert.ok(repeat.events.includes("spawn"));

  // A history that cannot be read does not show this red is unrefreshed: the round proceeds.
  const unread = await rung({ merged: ["passes"], ledgerPath: `${empty.dir}/missing/ledger.ndjson` });
  assert.equal(unread.events.includes("update-branch"), false);
  assert.ok(unread.events.includes("spawn"));
  assert.match(String(unread.row("fix.base_refresh_read_error")?.error), /refresh history is incomplete/);
});

test("W1-T14595: no trial merge answers for a red it cannot prove main fixes", async () => {
  const cases: Array<[string, Partial<RungOpts>]> = [
    ["a refresh already left this red", { ledger: [refreshedBefore] }],
    ["the branch is not behind main", { behindBy: 0 }],
    ["a second red check names no failing test", { failures: [{ name: CHECK, logTail: tap(FILE) }, { name: "lint", logTail: `error in ${FILE}` }] }],
    ["one failure names no suite", { failures: [{ name: CHECK, logTail: `${tap(FILE)}\nnot ok 4 - elsewhere\n    at file:///w/src/x.ts:1:1` }] }],
  ];
  for (const [why, over] of cases) {
    const h = await rung({ merged: ["passes"], ...over });
    assert.deepEqual(h.probes, [], why);
    assert.equal(h.events.includes("update-branch"), false, why);
    assert.ok(h.events.includes("spawn"), why);
  }

  // The `ci` aggregate restates its shards, and a rule-checks red names its suites on its closing line.
  const aggregated = await rung({ merged: ["passes"], failures: [
    { name: "ci", logTail: "a required job failed" },
    { name: "rule-checks", logTail: `rule-checks: failed suites: ${FILE}` },
  ] });
  assert.equal(aggregated.outcome.outcome, "base_refreshed");
  assert.deepEqual(aggregated.probes.map((probe) => probe.files), [[FILE]]);
});
