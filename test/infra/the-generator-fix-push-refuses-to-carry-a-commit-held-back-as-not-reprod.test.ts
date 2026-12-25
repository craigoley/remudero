/**
 * W1-T15822 — the generator-fix commit goes on top of the worktree HEAD, so its push carried whatever unpushed commit
 * was already there. The site now stands down on a commit held back as not reproduced, or a HEAD off the PR head.
 */
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import type { ProofAmendmentWritePorts } from "#src/lib/proof-amendment.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { hostWorktreeGitAsync } from "#src/lib/worktree-git.js";
import { commitGeneratorOutputViaGit, FixRoundPushError } from "#src/run-task.js";
import { GIT_REPO_FIXTURE_IDENTITY, gitRepo } from "#test/helpers/git-repo.js";
import { runFixRung } from "#test/helpers/run-task-test.js";

type Run = Parameters<typeof runFixRung>[0];
type Row = Record<string, unknown>;

const TASK = "W1-T15822";
const PR = "https://github.com/acme/remudero/pull/15822";
const BRANCH = `run-${TASK}-1`;
const SOURCE = "src/source.ts";
const ADMITTED = "src/admitted.ts";
const PROOF_FILE = "test/reproduction.test.ts";
const SHARD = `plan/tasks.d/${TASK}-fixture.yaml`;
const MOUNT = { model: "sonnet", effort: "medium", maxTurns: 20, contextBudget: 120000 } as const;
const RED = { name: "docs-index-check", logTail: "docs index is STALE\nRun 'npm run docs-index' and commit the result." };
const SHARD_TEXT = `- id: ${TASK}\n  title: repair\n  repo: remudero\n  type: implement\n  verify: auto\n` +
  `  files: [${SOURCE}]\n  acceptance:\n    - claim: repaired\n      proof: 'unit test: ${PROOF_FILE}'\n`;

interface Options {
  /** A commit already in the worktree that the PR head does not hold. */
  unpushed?: boolean;
  /** Start in review mode and let the first push be refused by the census, naming the generator remedy. */
  censusRefusal?: boolean;
  /** A merged scope amendment, so a CI round also carries a review finding to reproduce, and it does not reproduce. */
  held?: boolean;
  /** CI after the first pushed commit: still red on the generator's remedy. */
  redOnce?: boolean;
}

function fixture(t: TestContext, options: Options = {}) {
  const origin = gitRepo({ scope: t, bare: true });
  const repo = gitRepo({ scope: t });
  repo.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  repo.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);
  const put = (file: string, content: string) => {
    mkdirSync(dirname(join(repo.dir, file)), { recursive: true });
    writeFileSync(join(repo.dir, file), content);
  };
  const commit = (subject: string) => {
    repo.git("add", "-A");
    repo.git("commit", "-qm", subject);
    return repo.git("rev-parse", "HEAD");
  };
  put("plan/tasks.yaml", "[]\n");
  put(SHARD, SHARD_TEXT);
  put(SOURCE, "export const source = 1;\n");
  put(PROOF_FILE, "import { test } from 'node:test'; test('repaired', () => {});\n");
  commit("seed");
  repo.addRemote("origin", origin.dir);
  repo.git("push", "-q", "origin", "main");
  repo.git("checkout", "-qb", BRANCH);
  put(SOURCE, "export const source = 2;\n");
  const prHead = commit("implementation");
  repo.git("push", "-q", "origin", BRANCH);
  if (options.held) {
    repo.git("checkout", "-q", "main");
    put(SHARD, SHARD_TEXT.replace(`[${SOURCE}]`, `[${SOURCE}, ${ADMITTED}]`));
    commit("scope amendment");
    repo.git("push", "-q", "origin", "main");
    repo.git("checkout", "-q", BRANCH);
  }
  let unpushed: string | undefined;
  if (options.unpushed) {
    put("src/left-behind.ts", "export const leftBehind = 1;\n");
    unpushed = commit("a commit that was never pushed");
  }

  const rows: Row[] = options.held ? [{ step: "fix.scope_amendment", task_id: TASK, pr_number: 15822, head_sha: prHead,
    outcome: "created", paths: [ADMITTED] }] : [];
  const scripts: string[] = [];
  const generated: string[] = [];
  const pushes: string[] = [];
  let checks = 0;
  let spawns = 0;
  let waits = 0;
  let consults = 0;
  const review: Run["initialReview"] = {
    state: "failure", summary: "red", headSha: prHead, reviewerOutcome: "failure", testTheater: false, floorDegraded: false,
    capped: false, keywordOnly: false, planOnly: false,
    criteria: options.held ? [{ claim: "repaired", proof: `unit test: ${PROOF_FILE}`, met: false, proof_exec: "executed_pass",
      reason: "proof executed and passed; reviewer judged it non-responsive (semantic downgrade)" }] : [],
  };
  const ports: ProofAmendmentWritePorts = {
    repoDir: repo.dir, findShard: () => ({ path: SHARD, text: SHARD_TEXT }),
    worktreeAdd: () => {}, worktreeRemove: () => {}, writeFile: () => {}, gitAdd: () => {},
    gitCommit: () => "amendment", gitPush: () => {}, probeExisting: () => undefined,
    createPr: () => ({ prUrl: "https://github.com/acme/remudero/pull/99", prNumber: 99 }),
    worktreePathFor: () => "/amendment",
    lookupIdentity: () => ({ amendmentUrl: "https://github.com/acme/remudero/pull/99", amendmentNumber: 99, merged: true }),
    recordIdentity: () => {}, updateBranch: () => ({ ok: true }),
  };
  const run: Run = {
    guardRoundHead: true, taskId: TASK, runId: "held-fixture", task: { id: TASK, title: "repair", files: [SOURCE] },
    prUrl: PR, branch: BRANCH, worktreePath: repo.dir, initialSessionId: "initial", mount: MOUNT,
    settingsFile: join(origin.dir, "settings.json"),
    config: { root: join(origin.dir, "state-root"), workerProviders: { harnessCommitsFix: options.held === true } } as Config,
    budgetUsd: 10, strikeCap: 2, initialReview: review,
    ...(options.censusRefusal ? {} : { ciFailures: [RED] }),
    reviewBase: { owner: "acme", repo: "remudero", headCheckoutDir: repo.dir, reviewerMount: MOUNT },
    escalationJudge: async () => ({ decision: "deliver", reason: "fixture" }),
    workerProofIo: {
      readTree: async () => ({ head: repo.git("rev-parse", "HEAD"), dirty: !!repo.git("status", "--porcelain") }),
      spawn: async () => "proof passed on the reviewed version",
    },
    deps: {
      spawn: async () => {
        spawns++;
        put(options.held ? ADMITTED : SOURCE, `export const worker = ${spawns};\n`);
        if (!options.held) commit(`fix: worker turn ${spawns}`);
        return {
          sessionId: "fix", provider: "claude", costUsd: 0, numTurns: 1,
          text: "REPORT\nFIX_OUTCOME: FIXED\nCOMMIT_MESSAGE: fix(scope): repair", blocks: [], stderr: "",
          subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [],
          model: "sonnet", effort: "medium", tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
          modelUsage: {}, compactionEvents: [], qualitySuspect: false,
        } satisfies WorkerResult;
      },
      packageScripts: { "docs-index": "node docs.mjs", "docs-index:check": "node docs.mjs --check" },
      runGeneratorScript: async (script) => {
        scripts.push(script);
        // The held round needs a first generator attempt that cannot fix its own check, so a worker takes the round.
        if (script.endsWith(":check")) return { status: ++checks === 1 && options.held ? 1 : 0, stdout: "", stderr: "" };
        // The failing attempt writes nothing: the scope merge later in its round needs a clean worktree.
        if (!options.held || checks > 0) put("docs/index.json", `{"run":${scripts.length}}\n`);
        return { status: 0, stdout: "", stderr: "" };
      },
      commitGeneratorOutput: (o) => {
        const result = commitGeneratorOutputViaGit(o);
        generated.push(result.sha);
        return result;
      },
      push: (_cwd, _branch, sha) => {
        if (options.censusRefusal && spawns === 1 && !pushes.length) {
          pushes.push("refused");
          throw new FixRoundPushError("census-refused-push", { text: RED.logTail, censuses: ["docs"], offeredBaselines: [] },
            "census refused");
        }
        pushes.push(String(sha));
      },
      scopeAmendmentWritePorts: ports,
      waitForCiGreen: async () => (options.redOnce && ++waits === 1 ? "red" : "green"),
      fetchCiFailures: async () => (options.redOnce && waits === 1 ? [RED] : []),
      // The judge replaces the strike cap, so it ends the rung once the round after the hold has run.
      fixProgressJudge: async () => (++consults <= 2 ? { verdict: "continue", reason: "fixture" }
        : { verdict: "escalate", loop: "no reproduction", reason: "fixture" }),
      runReview: async () => ({ ...review, state: "success", criteria: [], headSha: repo.git("rev-parse", "HEAD") }),
      readRemoteBranchHead: async () => pushes.findLast((sha) => sha !== "refused") ?? prHead,
      readHeadShaForProvenance: () => pushes.at(-1) ?? prHead,
      fetchPrBody: async () => `Remudero-Task: ${TASK}`,
      readLiveState: async () => ({ ok: true, state: "OPEN" }),
      upsertFixRoundComment: async () => ({ action: "created", commentId: 1 }),
      issues: { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], comment: () => {} },
      ledgerPath: join(origin.dir, "ledger.ndjson"), ledgerLines: () => rows,
      log: (step, extra) => { rows.push({ step, task_id: TASK, pr_number: 15822, ...extra }); },
      say: () => {}, account: (result) => result,
    },
  };
  const steps = (step: string) => rows.filter((row) => row.step === step);
  return { run, repo, rows, steps, scripts, generated, pushes, prHead, unpushed, spawns: () => spawns };
}

test("a generator-fix round refuses to push a commit held back as not reproduced", async (t) => {
  const f = fixture(t, { held: true });

  await runFixRung(f.run);

  const trail = JSON.stringify(f.rows.map((row) => [row.step, row.reason]));
  assert.equal(f.steps("fix.reproduction_check")[0]?.state, "not-reproduced", trail);
  assert.deepEqual(f.scripts, ["docs-index", "docs-index:check"], `only the round before the hold ran the generator: ${trail}`);
  assert.deepEqual(f.generated, [], trail);
  assert.deepEqual(f.pushes, [], `the held commit never reached the remote: ${trail}`);
  assert.equal(f.steps("fix.generator_fix_refused")[0]?.reason, "a commit is held back as not reproduced", trail);
  assert.equal(f.spawns() >= 2, true, "the refused round fell through to the ordinary rung");
});

test("a generator-fix round refuses when the worktree carries an unpushed commit past the PR head", async (t) => {
  await t.test("a reused worktree", async (t) => {
    const f = fixture(t, { unpushed: true });

    await runFixRung(f.run);

    assert.deepEqual(f.scripts, []);
    assert.deepEqual(f.generated, []);
    assert.equal(f.steps("fix.generator_fix").length, 0);
    assert.equal(f.spawns(), 1, "the ordinary rung takes the round");
  });

  await t.test("a census-refused push", async (t) => {
    const f = fixture(t, { censusRefusal: true });

    await runFixRung(f.run);

    assert.equal(f.steps("fix.push_refused").length, 1);
    assert.deepEqual(f.scripts, [], "the refusal names a generator remedy, and no generator runs over the refused commit");
    assert.deepEqual(f.generated, []);
    assert.equal(f.steps("fix.generator_fix_refused")[0]?.reason, "the worktree HEAD is not the PR head");
    assert.equal(f.spawns(), 2);
  });

  await t.test("an unreadable HEAD in a real checkout", async (t) => {
    const f = fixture(t);
    let reads = 0;
    f.run.deps.gateGit = async (cwd, args, gitOptions) => {
      if (args[0] === "rev-parse" && ++reads === 1) throw new Error("index.lock held");
      return hostWorktreeGitAsync(cwd, args, gitOptions);
    };

    await runFixRung(f.run);

    assert.deepEqual(f.scripts, []);
    assert.match(String(f.steps("fix.generator_fix_refused")[0]?.reason), /unreadable: Error: index\.lock held/);
  });
});

test("a refused generator-fix round ledgers fix.generator_fix_refused and spends no strike", async (t) => {
  const f = fixture(t, { unpushed: true, redOnce: true });

  const outcome = await runFixRung(f.run);

  const [refused, ...more] = f.steps("fix.generator_fix_refused");
  assert.equal(more.length, 0);
  assert.deepEqual({ site: refused?.site, strike: refused?.strike, head: refused?.head_sha, pr: refused?.pr_head_sha,
    reason: refused?.reason },
  { site: "rung.generator_fix", strike: 0, head: f.unpushed, pr: f.prHead, reason: "the worktree HEAD is not the PR head" });
  assert.equal(outcome.strikes, 1, "only the ordinary worker round spent a strike");
  // Once that round published the head, the generator runs again, and its first attempt is still unspent.
  assert.deepEqual(f.steps("fix.generator_fix").map((row) => row.attempt), [1]);
});

test("a ci-log round whose worktree is at the PR head still runs its declared generator", async (t) => {
  const f = fixture(t);

  const outcome = await runFixRung(f.run);

  assert.deepEqual(f.scripts, ["docs-index", "docs-index:check"]);
  assert.equal(f.generated.length, 1);
  assert.equal(f.repo.git("rev-parse", `${f.generated[0]}^`), f.prHead, "the generator commit sits on the PR head");
  assert.deepEqual(f.pushes, f.generated);
  assert.equal(f.spawns(), 0);
  assert.equal(outcome.strikes, 0);
  assert.equal(f.steps("fix.generator_fix_refused").length, 0);

  // The control: the same round with one commit past the PR head runs no generator.
  const ahead = fixture(t, { unpushed: true });
  await runFixRung(ahead.run);
  assert.deepEqual(ahead.scripts, []);
});
