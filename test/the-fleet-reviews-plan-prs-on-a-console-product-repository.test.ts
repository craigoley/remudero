import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Config } from "#src/lib/config.js";
import { systemClock } from "#src/lib/clock.js";
import { appendLedger, rotateLedger } from "#src/lib/ledger.js";
import { appendPanelLedger } from "#src/lib/panel-actions.js";
import type { Plan } from "#src/lib/plan.js";
import { ProductIntentStore, productStatePaths } from "#src/lib/product-intent-store.js";
import { productPlanLedgerTaskId, productPlanOrigin } from "#src/lib/product-plan-operation.js";
import { CALIBRATION_HEAD_FLAG } from "#src/lib/reviewer-calibration.js";
import { readReviewDecisionRecord, reviewDecisionRecord, REVIEW_POST_RECORD_FLAG, REVIEW_RECORD_ONLY_FLAG, writeReviewDecisionRecord } from "#src/lib/review-record.js";
import { reviewInputDigest } from "#src/lib/review.js";
import { buildSweepEffects, runSweep, withFullSweepRepairAdmission, type BuildSweepEffectsDeps } from "#src/lib/sweep.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const repository = { provider: "github", owner: "fixture", name: "console-product", defaultBranch: "main", id: 17, visibility: "private" } as const;
const main = "a".repeat(40);
const head = (number: number) => number.toString(16).padStart(40, "0");
const pullUrl = (number: number) => `https://github.com/${repository.owner}/${repository.name}/pull/${number}`;
const changed = (path: string) => `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`;

function fixture(t: TestContext, ports: Partial<BuildSweepEffectsDeps> = {}) {
  const root = ownedFixtureDir(t, "product-plan-sweep").dir;
  const config = { root, claudeBin: "/bin/true" } as Config;
  const ledgerPath = join(root, "state", "ledger.ndjson");
  const store = new ProductIntentStore({ root });
  const actor = "operator:console-user";
  const saved = store.write(actor, { version: "product-intent-v1", requestId: "save-product-brief", expectedRevision: 0,
    brief: { idea: "A console product" } });
  assert.ok(saved.ok, JSON.stringify(saved));
  const productId = saved.value.receipt.productId;
  const adopted = store.transition(actor, { version: "product-intent-v1", requestId: "adopt-console-repo", id: productId,
    expectedRevision: 1, expectedObjectiveRevision: 1, repository: { ...repository, verifiedAt: systemClock.iso() } });
  assert.ok(adopted.ok, JSON.stringify(adopted));

  const pulls = new Map<number, { number: number; html_url: string; state: string; draft: boolean;
    base: { sha: string; ref: string; repo: { id: number } }; head: { sha: string; ref: string; repo: { id: number } } }>();
  const diffs = new Map<number, string>();
  const lookedUp: string[] = [];
  const posted: Array<{ repository: string; head: string; context: string; state: string }> = [];
  const errors: unknown[] = [];

  function openPull(number: number, options: { lane?: boolean; path?: string; unbound?: boolean; copyStamp?: boolean;
    baseSha?: string; headSha?: string } = {}) {
    const operation = number.toString(16).repeat(64).slice(0, 64);
    const runId = `PLAN-create-${number}`;
    const target = options.unbound ? { ...repository, name: "unadopted", id: 18 } : repository;
    const slug = `${target.owner}/${target.name}`;
    const url = `https://github.com/${slug}/pull/${number}`;
    pulls.set(number, { number, html_url: url, state: "open", draft: false,
      base: { sha: options.baseSha ?? main, ref: "main", repo: { id: target.id } },
      head: { sha: options.headSha ?? head(number), ref: `run-${runId}`, repo: { id: target.id } } });
    diffs.set(number, changed(options.path ?? `plan/tasks.d/W1-T${number}.yaml`));
    const brief = `A plan\n\nTask origin: ${productPlanOrigin(productId, `pplan-${operation.slice(0, 24)}`)}\n\nOperation: ${operation}`;
    if (options.lane) {
      const product = store.read(actor, productId);
      assert.ok(product.ok);
      const queued = store.transition(actor, { version: "product-intent-v1", requestId: `product-plan-queued-${number}`, id: productId,
        expectedRevision: product.value.revision, expectedObjectiveRevision: product.value.objectiveRevision,
        stageEvidence: [{ id: `pplan-op:${operation.slice(0, 32)}`, stage: "plan", outcome: "queued", objectiveRevision: 1,
          observedAt: systemClock.iso(), references: [{ label: "Target repository", url: `https://github.com/${slug}` }] }] });
      assert.ok(queued.ok, JSON.stringify(queued));
      appendPanelLedger(ledgerPath, "ratify.cli_started", productPlanLedgerTaskId(operation), "ratify-gateway", { verb: "plan", pid: 42 });
    }
    if (options.lane || options.copyStamp) {
      appendLedger(ledgerPath, { run_id: runId, task_id: "PLAN-create", lane: "plan", step: "plan.start", mode: "create", brief });
      appendLedger(ledgerPath, { run_id: runId, task_id: "PLAN-create", lane: "plan", step: "pr.opened", plan_only: true, pr_url: url });
    }
  }

  const effects = buildSweepEffects({
    owner: "craigoley", repo: "remudero", productionProgressJudge: true, config, ledgerPath, runId: "SWEEP-product-plan",
    plan: { tasks: [], byId: new Map() } as unknown as Plan,
    log: (step, row) => { if (step === "sweep.post_review.failed") errors.push(row); },
    readJsonImpl: async ([, path]) => {
      lookedUp.push(path);
      if (path === `repos/${repository.owner}/${repository.name}/pulls?state=open&per_page=100`)
        return [[...pulls.values()].filter(pull => pull.base.repo.id === repository.id)];
      const pull = /\/pulls\/(\d+)$/.exec(path);
      if (pull) return pulls.get(Number(pull[1]));
      if (path.includes("/check-runs?")) return { check_runs: [{ name: "ci-gate", status: "completed", conclusion: "success" }] };
      if (path.endsWith("/status")) return { statuses: posted.filter(status => path.includes(status.head)) };
      throw new Error(`unexpected REST read ${path}`);
    },
    prepareProductPlanReviewImpl: async (rootDir, target, base, number, sha) => {
      assert.equal(rootDir, root);
      assert.equal(target.id, repository.id);
      assert.equal(base, main);
      assert.equal(sha, head(number));
      return diffs.get(number)!;
    },
    reviewCommandImpl: async (pr, args, opts) => {
      assert.deepEqual(args.slice(0, 2), ["--repo", "fixture/console-product"]);
      assert.deepEqual(opts, { planOnlyFiling: true, executionMode: "semantic" });
      const prNumber = Number(pr);
      const headSha = pulls.get(prNumber)!.head.sha;
      const request = { owner: repository.owner, repo: repository.name, prNumber, headSha, inputDigest: reviewInputDigest(headSha, "") };
      const [, , mode, path] = args;
      if (mode === REVIEW_RECORD_ONLY_FLAG) {
        assert.deepEqual(args.slice(4), [CALIBRATION_HEAD_FLAG, headSha]);
        writeReviewDecisionRecord(path, reviewDecisionRecord({ request, prUrl: pullUrl(prNumber), taskId: `PR-${prNumber}`,
          reviewerCode: { status: "fresh", codeSha: main }, now: systemClock.date(), result: { headSha, reviewerOutcome: "reviewed",
            state: "success", criteria: [], testTheater: false, summary: "plan reviewed", floorDegraded: false,
            capped: false, keywordOnly: false, planOnly: true } }));
      } else {
        assert.equal(mode, REVIEW_POST_RECORD_FLAG);
        const result = readReviewDecisionRecord(path, request);
        assert.ok(result.ok);
        posted.push({ repository: args[1], head: result.record.head_sha, context: "remudero-review", state: result.record.verdict.state });
      }
      return 0;
    },
    ...ports,
  });
  const sweep = () => runSweep([], withFullSweepRepairAdmission({
    reviewProductPlanPulls: effects.reviewProductPlanPulls,
    ledgerPath, runId: "SWEEP-product-plan", arm: () => "armed", close: () => {}, dispatchFix: () => {},
    escalate: () => {}, depReview: () => {}, postReview: () => {},
  }));
  return { root, ledgerPath, productState: productStatePaths(root, actor).state, openPull, sweep, posted, lookedUp, errors };
}

test("W1-T14484 criterion 1: the full sweep sends an adopted product lane plan through review once", async t => {
  const { ledgerPath, openPull, sweep, posted, errors } = fixture(t);
  openPull(1, { lane: true });
  assert.equal(rotateLedger(ledgerPath, { ceilingBytes: 1 }).rotated, true);
  assert.doesNotMatch(readFileSync(ledgerPath, "utf8"), /"step":"plan.start"/);
  await sweep();
  await sweep();
  assert.deepEqual(errors, []);
  assert.deepEqual(posted, [{ repository: "fixture/console-product", head: head(1), context: "remudero-review", state: "success" }]);
});

test("W1-T14484 criterion 2: the sweep leaves code, hand-opened plans and unadopted repositories alone", async t => {
  const { openPull, sweep, posted, lookedUp, errors } = fixture(t);
  openPull(1, { lane: true, path: "src/code.ts" });
  openPull(2);
  openPull(3, { lane: true, unbound: true });
  openPull(4, { copyStamp: true });
  openPull(5, { lane: true });
  await sweep();
  assert.deepEqual(errors, []);
  assert.deepEqual(posted.map(post => post.head), [head(5)]);
  assert.ok(lookedUp.every(path => !path.includes("unadopted") && !/\/pulls\/(?:2|4)$/.test(path)));
});

test("the sweep defers product review when the managed checkout points to another origin", async t => {
  const { root, openPull, sweep, posted, errors } = fixture(t, { prepareProductPlanReviewImpl: undefined });
  const git = gitRepo({ scope: t });
  git.addRemote("origin", "https://github.com/fixture/another-product.git");
  mkdirSync(join(root, "repos"));
  git.addWorktree(join(root, "repos", repository.name), "fixture-checkout");
  openPull(1, { lane: true });
  await sweep();
  assert.deepEqual(posted, []);
  assert.match(JSON.stringify(errors), /product review checkout has a different origin/);
});

test("the sweep prepares the managed checkout and judges the plan diff from its real Git objects", async t => {
  const { root, openPull, sweep, posted, errors } = fixture(t, { prepareProductPlanReviewImpl: undefined });
  const remote = gitRepo({ bare: true, scope: t });
  const seed = gitRepo({ scope: t });
  seed.addRemote("origin", remote.dir);
  seed.git("push", "--quiet", "origin", "main");
  const baseSha = seed.git("rev-parse", "HEAD");
  mkdirSync(join(seed.dir, "plan"));
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), "[]\n");
  seed.git("add", "plan/tasks.yaml");
  seed.git("commit", "--quiet", "-m", "chore(plan): propose a plan");
  seed.git("push", "--quiet", "origin", "HEAD:refs/pull/1/head");
  const headSha = seed.git("rev-parse", "HEAD");
  const globalConfig = join(root, "fixture.gitconfig");
  writeFileSync(globalConfig, `[url "${remote.dir}"]\n\tinsteadOf = https://github.com/${repository.owner}/${repository.name}.git\n`);
  const previous = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfig;
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = previous;
  });
  openPull(1, { lane: true, baseSha, headSha });
  await sweep();
  assert.deepEqual(errors, []);
  assert.deepEqual(posted.map(post => post.head), [headSha]);
});

test("the sweep records product discovery failures before dispatching a review", async t => {
  const { productState, openPull, sweep, posted, errors } = fixture(t, {
    readJsonImpl: async () => { throw new Error("product pull listing unavailable"); },
  });
  openPull(1, { lane: true });
  await sweep();
  unlinkSync(productState);
  mkdirSync(productState);
  await sweep();
  assert.deepEqual(posted, []);
  assert.match(JSON.stringify(errors[0]), /product pull listing unavailable/);
  assert.match(JSON.stringify(errors[1]), /product store record is not a private, bounded file/);
});
