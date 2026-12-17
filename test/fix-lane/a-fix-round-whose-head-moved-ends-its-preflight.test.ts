import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { runFixRung } from "#src/cli/commands/fix.js";
import { headWriteInFlight } from "#src/cli/commands/review.js";
import type { Config } from "#src/lib/config.js";
import { realFixRoundReapplyPorts } from "#src/lib/fix-round-reapply.js";
import { acquireFixRoundClaim, fixRoundBranchClaim } from "#src/lib/sweep.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { branch, fixture, prUrl, sibling, source, taskId } from "#test/helpers/fix-preflight-round.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { fixBranchClaimKey, fixCommandHost, FixRoundPushError, pushFixRoundPrechecked } from "#test/helpers/run-task-test.js";

const second = "test/fix-lane/second.test.ts";
const mount = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
type Motion = "conflict" | "rewrite" | "clean" | "unmoved" | "unreadable" | "absent" | "own" | "probe-unreadable" | "unpublished-start";

async function round(t: TestContext, motion: Motion, outcome = "FIXED") {
  const workerOwned = motion === "unpublished-start";
  // The first suite handshakes with the host through its writable candidate checkout. The host's other writer
  // pushes before acknowledging it, so movement happens during preflight, after one suite has actually started.
  const fx = fixture(t, false, false, {
    [sibling]: `import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import { revision } from "#src/cli/commands/fix.js";
test("first selected suite", async () => {
  if (revision === 0) return;
  writeFileSync("first-suite-started", "");
  const deadline = Date.now() + 10_000;
  while (!existsSync("writer-finished") && Date.now() < deadline) await setTimeout(10);
  assert.equal(existsSync("writer-finished"), true);
});\n`,
    [second]: `import assert from "node:assert/strict";
import { test } from "node:test";
import { revision } from "#src/cli/commands/fix.js";
test("second selected suite", () => assert.ok(revision >= 0));\n`,
    "scripts/test-tier-manifest.json": JSON.stringify({ files: { [sibling]: 1, [second]: 2 } }),
  });
  const origin = fx.repo.git("remote", "get-url", "origin");
  const writer = gitRepo({ scope: t, cloneFrom: fx.repo.dir });
  writer.git("checkout", "-q", branch);
  writer.git("remote", "set-url", "origin", origin);
  if (motion === "rewrite") writer.git("checkout", "--orphan", "rewritten");
  if (motion === "conflict") writeFileSync(join(writer.dir, source), 'export const stamp: string = "operator";\nexport const revision = 2;\n');
  else writeFileSync(join(writer.dir, "operator.txt"), "another writer's work\n");
  writer.git("add", "-A");
  writer.git("commit", "-qm", "fix(ci): concurrent operator repair");
  let moved = writer.git("rev-parse", "HEAD");
  if (workerOwned) {
    // A refused earlier round can leave an unpublished commit while the PR still holds fx.start.
    fx.write(source, 'export const stamp: string = "stored";\nexport const revision = 0;\n// retained repair\n');
    fx.repo.git("add", "--", source);
    fx.repo.git("commit", "-qm", "fix(ci): retain an unpublished repair");
  }
  let remoteReads = 0;
  const rows: Array<{ step: string } & Record<string, unknown>> = [];
  const pushes: string[] = [];
  const inflightDir = join(fx.repo.dir, "state", "inflight");
  const claimKey = fixBranchClaimKey("acme", "remudero", branch);
  const takeClaim = () => acquireFixRoundClaim(inflightDir, claimKey, "moved-head-round", () => false).handle;
  const claim = fixRoundBranchClaim(takeClaim(), takeClaim);
  t.after(() => claim.release());
  const headWrite = () => headWriteInFlight({ inflightDir, owner: "acme", repo: "remudero", headRefName: branch,
    claimKey: fixBranchClaimKey });
  assert.match(headWrite()!, /moved-head-round/);
  let watched: ReturnType<typeof setInterval> | undefined;
  let writerRan = false;
  let writerError: unknown;
  const log = (step: string, fields?: Record<string, unknown>) => {
    rows.push({ step, ...fields });
    if (motion === "probe-unreadable" && step === "fix.gate_read_error" && fields?.site === "rung.preflight") {
      fx.repo.git("config", "--unset", "merge.renormalize");
    }
    if (step !== "fix.preflight_started") return;
    const candidate = fx.repo.git("worktree", "list", "--porcelain").split("\n")
      .find(line => line.startsWith("worktree ") && line.endsWith("/head"))?.slice("worktree ".length);
    assert.ok(candidate, "preflight materialized its push candidate");
    watched = setInterval(() => {
      if (!existsSync(join(candidate, "first-suite-started"))) return;
      clearInterval(watched);
      try {
        assert.match(headWrite()!, /moved-head-round/, "the round still owns its branch during preflight");
        if (motion === "conflict" || motion === "rewrite" || motion === "clean" || motion === "probe-unreadable") {
          writer.git("push", "-q", "--force", "origin", `HEAD:refs/heads/${branch}`);
          // A bad operator merge setting leaves fetch and ancestry readable, but merge-tree exits 128, not 1.
          if (motion === "probe-unreadable") fx.repo.git("config", "merge.renormalize", "invalid-boolean");
        } else if (motion === "unreadable") {
          fx.repo.git("remote", "set-url", "origin", join(fx.repo.dir, "missing-origin"));
        } else if (motion === "absent") {
          writer.git("push", "-q", "origin", "--delete", branch);
        } else if (motion === "own") {
          moved = fx.repo.git("rev-parse", "HEAD");
          fx.repo.git("push", "-q", "origin", `HEAD:refs/heads/${branch}`);
        }
        writerRan = true;
      } catch (error) { writerError = error; }
      writeFileSync(join(candidate, "writer-finished"), "");
    }, 10);
  };
  const review = { state: "failure" as const, criteria: [], testTheater: false, summary: "initial failure",
    floorDegraded: false, capped: false, keywordOnly: false, planOnly: false, headSha: fx.start, reviewerOutcome: "ci-log" };
  const host = { ...fixCommandHost(), checkFixCensusSnapshotAsync: async () => ({}) };
  try {
    const result = await runFixRung({ taskId, runId: "moved-head-round", task: { id: taskId, title: "repair the original check", files: [source] },
      prUrl, branch, worktreePath: fx.repo.dir, initialSessionId: "initial", mount, settingsFile: join(fx.repo.dir, "settings.json"),
      config: { root: fx.repo.dir, workerProviders: { harnessCommitsFix: !workerOwned } } as Config,
      budgetUsd: 10, strikeCap: 1, guardRoundHead: true, initialReview: review, fixPreflightBudgetMs: 30_000,
      partialRepairTypecheck: { typecheck: async () => ({ status: 0, output: "", timedOut: false }) },
      ciFailures: [{ name: "initial-check", logTail: "Error: earlier failure" }],
      reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: fx.repo.dir, reviewerMount: mount },
      deps: {
        branchClaim: claim,
        spawn: async () => {
          fx.writeSource("stored", 1);
          if (workerOwned) {
            fx.repo.git("add", "--", source);
            fx.repo.git("commit", "-qm", "fix(ci): finish the retained repair");
          }
          return { provider: "codex", sessionId: "fix", costUsd: 0, numTurns: 1, subtype: "success", isError: false, apiError: false,
            text: `REPORT:\nFIX_OUTCOME: ${outcome}\nCOMMIT_MESSAGE: fix(ci): repair the original check`, blocks: [], stderr: "",
            permissionDenials: [], childEnvKeys: [], model: "sonnet", effort: "medium", qualitySuspect: false,
            tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
          } satisfies WorkerResult;
        },
        readLiveState: async () => ({ ok: true, state: "OPEN" }), fetchPrBody: async () => `Remudero-Task: ${taskId}`,
        readRemoteBranchHead: async () => {
          if (workerOwned && remoteReads++ === 0) throw new Error("remote head temporarily unreadable");
          return fx.remoteHead();
        }, readHeadShaForProvenance: () => fx.remoteHead(),
        push: async (dir, ref, sha, lease) => {
          fx.repo.git("remote", "set-url", "origin", origin);
          if (motion === "absent") writer.git("push", "-q", "--force", "origin", `${fx.start}:refs/heads/${branch}`);
          return pushFixRoundPrechecked(log, dir, ref, sha, { repo: "acme/remudero" }, (_dir, ref, candidate, base) => {
            pushes.push(candidate!);
            try { fx.repo.git("push", "-q", ...(base === undefined ? [] : [`--force-with-lease=refs/heads/${ref}:${base}`]),
              "origin", `${candidate}:refs/heads/${ref}`); }
            catch (error) { throw new FixRoundPushError("run-error", undefined, String(error)); }
            return { fixRoundPushedHead: candidate! };
          }, lease, { ports: realFixRoundReapplyPorts });
        },
        waitForCiGreen: async () => "green", runReview: async () => ({ ...review, state: "success", headSha: fx.remoteHead() }),
        issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
        ledgerPath: join(fx.repo.dir, "state", "ledger.ndjson"), ledgerLines: () => rows,
        log, say: () => {}, account: worker => worker,
      },
    }, host);
    assert.ifError(writerError);
    assert.equal(writerRan, true, JSON.stringify(rows));
    assert.equal(fx.repo.git("worktree", "list", "--porcelain").match(/^worktree /gm)?.length, 1);
    const done = rows.find(row => row.step === "fix.done");
    assert.ok(done, JSON.stringify(rows));
    const preflight = done.commit_preflight as Record<string, unknown>;
    return { ...fx, result, rows, pushes, moved, done, preflight, headWrite };
  } finally { clearInterval(watched); }
}

test("W1-T16663 criterion 1: an unreapplicable move ends preflight before its next suite, without a push or strike", async t => {
  for (const motion of ["conflict", "rewrite"] as const) {
    const run = await round(t, motion);
    assert.equal(run.result.outcome, "stood_down");
    assert.equal(run.result.strikes, 0);
    assert.deepEqual(run.pushes, []);
    assert.equal(run.remoteHead(), run.moved);
    assert.deepEqual([run.preflight.outcome, run.preflight.moved_head_sha, run.preflight.suites_ran], ["head-moved", run.moved, 1]);
    assert.equal(run.done.subtype, "stood_down");
    assert.equal(run.done.fix_outcome, "NOT_LANDED");
    assert.equal(run.done.worker_fix_outcome, "FIXED");
    assert.ok(String(run.done.reason).includes(run.moved));
    assert.match(String(run.done.reason), /branch moved by a non-rung push/);
    assert.ok(String(run.done.reason).includes(`${run.start} this round started from`));
    assert.equal(run.rows.filter(row => row.step === "fix.strike_refunded").length, 1);
  }
});

test("W1-T16663 criterion 2: unmoved, already-pushed and unreadable heads finish every selected suite and push", async t => {
  for (const motion of ["unmoved", "own", "unreadable", "absent", "probe-unreadable", "unpublished-start"] as const) {
    const run = await round(t, motion);
    assert.deepEqual([run.preflight.outcome, run.preflight.suites], ["passed", 2]);
    assert.equal(run.result.outcome, "fixed");
    if (motion === "probe-unreadable") {
      assert.equal(run.pushes.length, 2);
      assert.equal(run.pushes.at(-1), run.remoteHead());
    } else assert.deepEqual(run.pushes, [run.remoteHead()]);
    const unread = run.rows.filter(row => row.step === "fix.gate_read_error" && row.site === "rung.preflight");
    assert.equal(unread.length, ["unreadable", "absent", "probe-unreadable"].includes(motion) ? 1 : 0);
    for (const row of unread) assert.match(String(row.reason), /missing-origin|no readable head|bad boolean config/);
    if (motion === "probe-unreadable") assert.match(String(unread[0].reason), /merge-tree/);
    if (motion === "unpublished-start") assert.ok(run.rows.some(row => row.step === "fix.evidence_head_unread"));
  }
});

test("W1-T16663 criterion 3: a moved-head stand-down releases the real claim so review sees no head writer", async t => {
  for (const outcome of ["FIXED", "NEEDS_DESIGN: the remaining repair needs design", "NEEDS_SCOPE: src/lib/extra.ts"]) {
    const run = await round(t, "conflict", outcome);
    assert.equal(run.result.outcome, "stood_down");
    assert.equal(run.preflight.outcome, "head-moved");
    assert.equal(run.done.branch_claim_run_id, "moved-head-round");
    assert.equal(run.headWrite(), undefined);
    assert.deepEqual(run.pushes, []);
  }
});

test("W1-T16663 criterion 4: a clean descending move finishes preflight and the existing push reapply keeps both commits", async t => {
  const run = await round(t, "clean");
  assert.deepEqual([run.preflight.outcome, run.preflight.suites, run.preflight.reapplicable_heads], ["passed", 2, [run.moved]]);
  assert.equal(run.result.outcome, "fixed");
  const reapplied = run.rows.find(row => row.step === "fix.round_reapplied");
  assert.equal(reapplied?.remote_tip, run.moved);
  assert.deepEqual(run.pushes, [reapplied?.committed_sha, reapplied?.merged_head_sha]);
  assert.equal(run.remoteHead(), reapplied?.merged_head_sha);
  assert.deepEqual(run.repo.git("show", "-s", "--format=%P", run.remoteHead()).split(" "), [reapplied?.committed_sha, run.moved]);
  assert.equal(run.repo.git("show", `${run.remoteHead()}:operator.txt`), "another writer's work");
  const kept = await import(pathToFileURL(join(run.repo.dir, source)).href);
  assert.equal(kept.revision, 1);
  assert.equal(kept.stamp, "stored");
});
