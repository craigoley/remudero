/**
 * W1-T14234: a fix round reads its pull request's state as the last step before `git push`.
 *
 * OBSERVED on #19651: the round read the state, spent minutes in its prechecks, and pushed 38 minutes after the PR
 * had closed. Each test here drives the real runFixRung and the real prechecked push against a bare remote, through a
 * `push` of the same four-argument shape the run loop wires.
 */
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { fixRoundTally } from "#src/lib/sweep.js";
import { priorStrikesFor } from "#src/lib/tick-read-worker.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { pushFixRound, pushFixRoundPrechecked, runFixRung } from "#test/helpers/run-task-test.js";

const taskId = "W1-T14234X";
const branch = `run-${taskId}-1795300421069`;
const prUrl = "https://github.com/acme/remudero/pull/7";
const declared = "src/declared.ts";
const workflow = ".github/workflows/ci.yml";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Terminal = "CLOSED" | "MERGED";
type Row = { step: string } & Record<string, unknown>;

interface Round {
  /** Where in the push the PR turns terminal; omitted, it stays open. */
  closeAt?: "coverage" | "merged-typecheck" | "push-gate" | "reapply" | "injected-exec";
  to?: Terminal;
  /** What the state reader answers once the prechecks have begun; the reads before them always answer OPEN. */
  atPush?: "throws" | "not-ok";
  /** Another writer moves the remote branch while the first precheck runs. */
  moved?: boolean;
  report?: string;
  edits?: string[];
  generator?: boolean;
}

async function round(t: TestContext, o: Round = {}) {
  const repo = gitRepo({ scope: t, kind: "w1-t14234-round" });
  const remote = gitRepo({ bare: true, scope: t, kind: "w1-t14234-remote" });
  repo.git("config", "user.name", "Fixture");
  repo.git("config", "user.email", "fixture@example.invalid");
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(repo.dir, path)), { recursive: true });
    writeFileSync(join(repo.dir, path), text);
  };
  for (const path of [declared, workflow]) write(path, "original\n");
  write(".gitignore", "state/\n");
  repo.git("add", "-A");
  repo.git("commit", "-qm", "main");
  repo.addRemote("origin", remote.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", branch);
  write(declared, "initial PR change\n");
  repo.git("commit", "-qam", "build");
  repo.git("push", "-q", "origin", branch);
  const start = repo.git("rev-parse", "HEAD");
  const remoteHead = () => remote.git("rev-parse", `refs/heads/${branch}`);

  const terminal: Terminal = o.to ?? "CLOSED";
  const gateRan = join(repo.dir, "state", "gate-ran");
  const rows: Row[] = [];
  const issues: string[] = [];
  let state: "OPEN" | Terminal = "OPEN";
  let prechecks = 0;
  let readsAfterPrechecks = 0;
  let execs = 0;
  let movedTo: string | undefined;
  const log = (step: string, fields?: Record<string, unknown>) => { rows.push({ task_id: taskId, pr_number: 7, ...fields, step }); };

  if (o.closeAt === "push-gate") {
    const hooks = join(repo.dir, "state", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\ncat >/dev/null\n: > '${gateRan}'\n`);
    chmodSync(join(hooks, "pre-push"), 0o755);
    repo.git("config", "core.hooksPath", "hooks");
    const saved = process.env.RMD_HARNESS_HOOKS_DIR;
    process.env.RMD_HARNESS_HOOKS_DIR = hooks;
    t.after(() => { if (saved === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = saved; });
  }
  const moveRemote = () => {
    const other = gitRepo({ cloneFrom: remote.dir, scope: t, kind: "w1-t14234-other" });
    other.git("checkout", "-q", branch);
    writeFileSync(join(other.dir, "other.txt"), "another writer\n");
    other.git("add", "other.txt");
    other.git("commit", "-qm", "another writer");
    other.git("push", "-q", "origin", branch);
    movedTo = other.git("rev-parse", "HEAD");
  };
  const ports = {
    conflictMarkers: () => [],
    changedFiles: async () => {
      prechecks++;
      if (o.closeAt === "coverage" || (o.closeAt === "reapply" && prechecks === 2)) state = terminal;
      if (o.moved && prechecks === 1) moveRemote();
      return [];
    },
  };
  const push: typeof pushFixRound = (wt, ref, head, lease) => pushFixRound(wt, ref, head, lease, {
    ...(o.closeAt === "merged-typecheck" ? { mergedTypecheck: { git: async () => {
      state = terminal;
      return { status: 1, stdout: "", stderr: "" };
    } } } : {}),
    ...(o.closeAt === "injected-exec" ? { exec: async () => { execs++; } } : {}),
  });
  if (o.closeAt === "injected-exec") ports.conflictMarkers = () => { state = terminal; return []; };

  const review = {
    state: "failure" as const, summary: "red", headSha: start, reviewerOutcome: "failure" as const, capped: false,
    floorDegraded: false, keywordOnly: false, planOnly: false, testTheater: false,
    criteria: o.generator ? [] : [{ claim: "declared repair", proof: "unit test: declared repair", met: false,
      reason: "red", proof_exec: "not_executable" as const }],
  };
  const outcome = await runFixRung({
    taskId, runId: "closed-pr-fixture", task: { id: taskId, title: "repair declared surface", files: [declared] },
    prUrl, branch, worktreePath: repo.dir, initialSessionId: "initial", mount,
    settingsFile: join(repo.dir, "settings.json"),
    config: { root: join(repo.dir, "state"), workerProviders: { harnessCommitsFix: true } } as Config,
    budgetUsd: 10, strikeCap: 2, guardRoundHead: true, handOffCiWait: true, initialReview: review,
    ...(o.generator ? { ciFailures: [{ name: "docs-index-check",
      logTail: "docs/INDEX.md is STALE\nRun 'npm run docs-index' and commit the result." }] } : {}),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: mount },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture delivers" }),
    deps: {
      spawn: async () => {
        for (const path of o.edits ?? [declared]) write(path, "repaired\n");
        return {
          provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1,
          text: `REPORT\nFIX_OUTCOME: ${o.report ?? "FIXED"}\nCOMMIT_MESSAGE: fix: repair the declared surface`,
          blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      packageScripts: { "docs-index": "node docs.mjs", "docs-index:check": "node docs.mjs --check" },
      runGeneratorScript: async () => { write("docs/INDEX.md", "regenerated\n"); return { status: 0, stdout: "", stderr: "" }; },
      commitGeneratorOutput: ({ message }) => {
        repo.git("add", "-A");
        repo.git("commit", "-qm", message);
        return { sha: repo.git("rev-parse", "HEAD"), changed: true };
      },
      fetchPrBody: async () => `Remudero-Task: ${taskId}`,
      readLiveState: async () => {
        if (prechecks > 0) {
          readsAfterPrechecks++;
          if (o.atPush === "throws") throw new Error("fixture: GitHub is unreachable");
          if (o.atPush === "not-ok") return { ok: false };
        }
        return { ok: true, state: existsSync(gateRan) ? terminal : state };
      },
      push: (wt, ref, head, lease) => withLiveWritesAllowed(() =>
        pushFixRoundPrechecked(log, wt, ref, head, ports, push, lease) as Promise<unknown>),
      readRemoteBranchHead: async () => remoteHead(),
      waitForCiGreen: async () => assert.fail("a handed-off round never waits on CI"),
      runReview: async () => assert.fail("no review follows a push in this fixture"),
      issues: { create: (_title, body) => { issues.push(body); return "https://github.com/acme/remudero/issues/1"; },
        listOpen: () => [], comment: () => {} },
      ledgerPath: join(repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
      log, say: () => {}, account: (worker) => worker,
    },
  });
  return { outcome, rows, issues, start, repo, terminal, prechecks, readsAfterPrechecks, execs, movedTo,
    head: repo.git("rev-parse", "HEAD"), remoteHead: remoteHead(), steps: (step: string) => rows.filter((row) => row.step === step) };
}

/** What every closed-PR round must leave: an unmoved remote, one named stand-down, no strike and no escalation. */
function assertStoodDown(run: Awaited<ReturnType<typeof round>>, site: string, why: string): void {
  const trail = `${why}: ${JSON.stringify(run.rows.map((row) => [row.step, row.site, row.reason]))}`;
  assert.equal(run.remoteHead, run.movedTo ?? run.start, `the remote branch received no push — ${trail}`);
  assert.ok(run.prechecks > 0, `the prechecks ran — ${trail}`);
  assert.notEqual(run.head, run.start, `the round held a commit it could have pushed — ${trail}`);
  const stood = run.steps("fix.stood_down");
  assert.equal(stood.length, 1, trail);
  assert.equal(stood[0]!.site, site, trail);
  assert.equal(stood[0]!.head_sha, run.head, `the row names the unpushed commit — ${trail}`);
  assert.equal(stood[0]!.reason, `state is ${run.terminal} (only an OPEN PR carries a live block)`);
  assert.equal(run.outcome.outcome, "stood_down", trail);
  assert.equal(run.outcome.standDownReason, stood[0]!.reason);
  assert.equal(run.outcome.strikes, 0, trail);
  assert.equal(fixRoundTally(run.rows, taskId, run.start).strikes, 0, `the strike counter reads none spent — ${trail}`);
  assert.equal(priorStrikesFor(run.rows, taskId, "keyword_only", run.start), 0, trail);
  assert.deepEqual(run.issues, [], trail);
  for (const step of ["fix.push_failed", "fix.push_refused", "fix.exhausted", "fix.needs_design"]) {
    assert.equal(run.steps(step).length, 0, `${step} — ${trail}`);
  }
}

test("W1-T14234 criterion 1: a PR that closes or merges during the prechecks receives no push", async (t) => {
  for (const to of ["CLOSED", "MERGED"] as const) {
    const run = await round(t, { closeAt: "coverage", to });
    assertStoodDown(run, "rung.strike.at_push", to);
    assert.equal(run.readsAfterPrechecks, 1, "one read serves the push");
    assert.equal(run.steps("fix.done")[0]?.push_outcome, "refused");
    assert.equal(run.steps("fix.strike_refunded").length, 1);
  }
});

test("W1-T14234 criterion 1: the read follows the merged-tree typecheck and the pre-push gate", async (t) => {
  for (const closeAt of ["merged-typecheck", "push-gate"] as const) {
    assertStoodDown(await round(t, { closeAt }), "rung.strike.at_push", closeAt);
  }
  const injected = await round(t, { closeAt: "injected-exec" });
  assertStoodDown(injected, "rung.strike.at_push", "injected-exec");
  assert.equal(injected.execs, 0, "an injected push is held by the same read");
});

test("W1-T14234 criterion 1: a PR that closes before a re-applied push receives no push", async (t) => {
  const run = await round(t, { closeAt: "reapply", moved: true });
  assert.equal(run.steps("fix.round_reapplied").length, 1);
  assert.equal(run.prechecks, 2);
  assert.equal(run.steps("fix.stood_down")[0]?.head_sha, run.steps("fix.round_reapplied")[0]!.merged_head_sha,
    "the row names the re-applied merge, the commit that was about to be pushed");
  assert.equal(run.readsAfterPrechecks, 2, "one read for each of the two pushes");
  assertStoodDown(run, "rung.strike.at_push", "reapply");
});

test("W1-T14234 criterion 1: a stand-down is not a lost lease, so a closed PR's round is never re-applied", async (t) => {
  const run = await round(t, { closeAt: "coverage", moved: true });
  assert.equal(run.steps("fix.round_reapplied").length, 0);
  assertStoodDown(run, "rung.strike.at_push", "moved and closed");
});

test("W1-T14234 criterion 1: a PR that closes before a generator-fix push receives no push", async (t) => {
  const run = await round(t, { closeAt: "coverage", generator: true });
  assertStoodDown(run, "rung.generator_fix.at_push", "generator");
  assert.equal(run.steps("fix.dispatch").length, 0, "the generator fix spawned no worker");
});

test("W1-T14234 criterion 1: a needs-design round whose PR closes ends stood down and hands nothing over", async (t) => {
  assertStoodDown(await round(t, { closeAt: "coverage", report: "NEEDS_DESIGN the PR body needs an edit that requires GitHub access" }),
    "rung.needs_design.at_push", "needs design");
});

test("W1-T14234 criterion 1: a needs-scope round whose PR closes ends stood down and opens no scope question", async (t) => {
  assertStoodDown(await round(t, { closeAt: "coverage", report: `NEEDS_SCOPE ${workflow}`, edits: [declared, workflow] }),
    "rung.strike.at_push", "needs scope");
});

test("W1-T14234 criterion 2: an open PR is pushed as today on every path", async (t) => {
  for (const o of [{}, { generator: true }, { moved: true }] satisfies Round[]) {
    const run = await round(t, o);
    const why = JSON.stringify([o, run.rows.map((row) => [row.step, row.site, row.reason])]);
    assert.notEqual(run.head, run.start, why);
    assert.equal(run.remoteHead, run.head, why);
    assert.equal(run.outcome.outcome, "handed_off", why);
    assert.equal(run.steps("fix.stood_down").filter((row) => String(row.site).endsWith(".at_push")).length, 0, why);
    assert.equal(run.steps("fix.live_state_indeterminate").length, 0, why);
    assert.equal(run.readsAfterPrechecks, o.moved ? 2 : 1, "one read for each push");
    if (!o.generator) assert.equal(fixRoundTally(run.rows, taskId, run.start).strikes, 1, "the same counter sees a landed round's strike");
  }
});

test("W1-T14234 criterion 2: an unreadable state writes fix.live_state_indeterminate and pushes as today", async (t) => {
  for (const atPush of ["not-ok", "throws"] as const) {
    const run = await round(t, { atPush });
    assert.equal(run.remoteHead, run.head, atPush);
    assert.notEqual(run.head, run.start, atPush);
    assert.deepEqual(run.steps("fix.live_state_indeterminate").map((row) => row.site), ["rung.strike.at_push"], atPush);
    assert.equal(run.steps("fix.done")[0]?.push_outcome, "landed", atPush);
  }
});
