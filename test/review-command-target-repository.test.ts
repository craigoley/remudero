import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Config } from "#src/lib/config.js";
import { postReviewStatusGuarded } from "#src/lib/review.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import type { GatePostureOutcome, GatePostureRuntime } from "#src/lib/gate-posture.js";
import type { RiskJudgeInput, RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import type { spawnWorker } from "#src/lib/worker.js";
import { emptyReviewerHealthState, ingestReviewerHealthRows, reviewerHealthEvidence, reviewerHealthStatePath,
  saveReviewerHealthState } from "#src/lib/reviewer-health.js";
import {
  buildBaseProofDir,
  resolveReviewSubjectCheckout,
  reviewCommand,
  reviewSubjectFallbackAllowed,
  runReview,
  type BaseProofDir,
  type ReviewRunResult,
} from "#src/run-task.js";

const CONTROLLER_HEAD = execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

function taskYaml(id: string, claim: string, repo = "portal"): string {
  return [
    `- id: ${id}`,
    `  title: ${id.toLowerCase()}`,
    `  repo: ${repo}`,
    "  type: implement",
    "  depends_on: []",
    "  verify: auto",
    "  risk: high",
    "  budget_usd: 12",
    "  status: queued",
    "  attempts: 0",
    "  acceptance:",
    `    - claim: "${claim}"`,
    "      proof: \"grep: target-only-marker in src/app.ts\"",
  ].join("\n");
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initTargetRepo(root: string, owner = "acme", repo = "portal", taskId = "W1-TARGET"): { repoDir: string; head: string } {
  const repoDir = join(root, "repos", repo);
  mkdirSync(join(repoDir, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(repoDir, "src"), { recursive: true });
  git(repoDir, ["init", "--quiet", "-b", "main"]);
  git(repoDir, ["config", "user.email", "review-target@example.invalid"]);
  git(repoDir, ["config", "user.name", "Review Target"]);
  git(repoDir, ["remote", "add", "origin", `https://github.com/${owner}/${repo}.git`]);
  writeFileSync(join(repoDir, "plan", "tasks.yaml"), taskYaml(taskId, "target-only criteria") + "\n");
  writeFileSync(join(repoDir, "plan", "tasks.d", ".gitkeep"), "");
  writeFileSync(join(repoDir, "src", "app.ts"), "export const targetOnly = true;\n");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["commit", "--quiet", "-m", "seed target plan"]);
  return { repoDir, head: git(repoDir, ["rev-parse", "HEAD"]) };
}

function restPull(body: string, head: string, repo = "portal") {
  return {
    body,
    html_url: `https://github.com/acme/${repo}/pull/8`,
    head: { ref: "run-W1-TARGET-1789243954858", sha: head },
    updated_at: new Date(0).toISOString(),
    number: 8,
  };
}

function verdict(head: string): ReviewRunResult {
  return {
    state: "success",
    headSha: head,
    reviewerOutcome: "test",
    keywordOnly: false,
    criteria: [],
    testTheater: false,
    summary: "test verdict",
    floorDegraded: false,
    capped: false,
    planOnly: false,
  };
}

test("a replayed review checks the target head's live status and records a restored terminal post", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-replay-target-"));
  try {
    const target = initTargetRepo(root);
    let reads = 0;
    let posts = 0;
    const code = await reviewCommand("8", ["--repo", "acme/portal"], {
      enforceReviewSubjectCheckout: true,
      fetchView: (args) => {
        if (args[1]?.endsWith(`/commits/${target.head}/status`)) {
          reads++;
          return { statuses: [{ context: "remudero-review", state: "pending" }] };
        }
        return restPull("Remudero-Task: W1-TARGET", target.head);
      },
      loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
      fetchHead: () => {},
      postReviewPending: async () => ({ posted: false }) as never,
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "test", message: "skip worktree" } }) as never,
      runReview: (async () => ({ ...verdict(target.head), decisionDisposition: "replayed", reviewDecisionDigest: "v2:prior" })) as never,
      arm: () => "armed",
      reviewerCodeFreshness: () => ({ status: "fresh", codeSha: CONTROLLER_HEAD, originMainSha: CONTROLLER_HEAD, advance: "none" }),
      postStatus: (async (opts) => {
        posts++;
        assert.equal(opts.sha, target.head);
        assert.equal(opts.fetchCurrentStatus?.(), "pending");
        return { posted: true };
      }) as typeof postReviewStatusGuarded,
    });
    assert.equal(code, 0);
    assert.equal(reads, 1);
    assert.equal(posts, 1);
    const ledger = readFileSync(join(root, "state", "ledger.ndjson"), "utf8");
    assert.match(ledger, /"step":"review.posted".*"status_recovered":true/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("target review uses only the target checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-target-root-"));
  try {
    const target = initTargetRepo(root);
    const calls: Record<string, string[]> = { fetchHead: [], materialize: [] };
    let reviewedClaims: string[] = [];

    await reviewCommand("8", ["--repo", "acme/portal"], {
      enforceReviewSubjectCheckout: true,
      fetchView: () => restPull("Remudero-Task: W1-TARGET", target.head),
      loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
      fetchHead: (repoDir) => {
        calls.fetchHead.push(repoDir);
        throw new Error("best-effort fetch is retried by materialization");
      },
      postReviewPending: async () => ({ posted: true }) as never,
      materialize: (_config, repoDir) => {
        calls.materialize.push(repoDir);
        return { worktreePath: undefined, failure: { errorClass: "test", message: "skip worktree" } } as never;
      },
      runReview: (async (args: Parameters<typeof runReview>[0]) => {
        reviewedClaims = (args.task.acceptance ?? []).map((c) => c.claim);
        return verdict(target.head);
      }) as never,
    });

    assert.deepEqual(calls.fetchHead, [target.repoDir]);
    assert.deepEqual(calls.materialize, [target.repoDir]);
    assert.deepEqual(reviewedClaims, ["target-only criteria"]);
    assert.ok(!calls.fetchHead.includes(REPO_ROOT), "the controller checkout must not supply target review data");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("target checkout resolver names local validation failures", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-target-resolver-"));
  try {
    const base = {
      config: { root, installRoot: REPO_ROOT } as Config,
      rest: ["--repo", "acme/portal"],
      self: { owner: "acme", repo: "remudero" },
      target: { owner: "acme", repo: "portal" },
      controllerRepoRoot: REPO_ROOT,
    };

    const missing = resolveReviewSubjectCheckout({ ...base, exists: () => true });
    assert.equal(missing.ok, false);
    if (!missing.ok) assert.equal(missing.reason, "review-subject-missing");

    mkdirSync(join(root, "repos", "portal"), { recursive: true });
    const notGit = resolveReviewSubjectCheckout({
      ...base,
      exists: () => true,
      isDirectory: () => true,
      git: () => "false",
    });
    assert.equal(notGit.ok, false);
    if (!notGit.ok) assert.equal(notGit.reason, "review-subject-not-git");

    const noOrigin = resolveReviewSubjectCheckout({
      ...base,
      exists: () => true,
      isDirectory: () => true,
      git: (_repoDir, argv) => {
        if (argv[0] === "rev-parse") return "true";
        throw new Error("origin unavailable");
      },
    });
    assert.equal(noOrigin.ok, false);
    if (!noOrigin.ok) assert.equal(noOrigin.reason, "review-subject-origin-mismatch");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("injected review fixtures may retain the historical controller fallback", () => {
  assert.equal(reviewSubjectFallbackAllowed({ enforceReviewSubjectCheckout: true, fetchView: () => ({}) }), false);
  assert.equal(reviewSubjectFallbackAllowed({}), false);
  assert.equal(reviewSubjectFallbackAllowed({ fetchView: () => ({}) }), true);
  assert.equal(reviewSubjectFallbackAllowed({ fetchHead: () => {} }), true);
  assert.equal(reviewSubjectFallbackAllowed({ materialize: (() => undefined) as never }), true);
  assert.equal(reviewSubjectFallbackAllowed({ runReview: (async () => verdict(CONTROLLER_HEAD)) as never }), true);
  assert.equal(reviewSubjectFallbackAllowed({ postReviewPending: async () => ({ posted: true }) as never }), true);
});

test("target proof worktrees use and clean only the target checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-target-worktree-"));
  try {
    const target = initTargetRepo(root);
    const headWorktree = join(root, "worktrees", "head");
    const baseWorktree = join(root, "worktrees", "base");
    const removed: Array<{ repoDir: string; worktreePath: string }> = [];
    let headCheckoutDir: string | undefined;

    await reviewCommand("8", ["--repo", "acme/portal"], {
      enforceReviewSubjectCheckout: true,
      fetchView: () => restPull("Remudero-Task: W1-TARGET", target.head),
      loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
      fetchHead: () => {},
      postReviewPending: async () => ({ posted: true }) as never,
      materialize: (_config, repoDir) => {
        assert.equal(repoDir, target.repoDir);
        return { worktreePath: headWorktree } as never;
      },
      buildBaseProof: ((_criteria: Parameters<typeof buildBaseProofDir>[0], checkoutDir: string) => {
        headCheckoutDir = checkoutDir;
        return {
          baseCheckoutDir: baseWorktree,
          baseUnreadablePaths: new Set<string>(),
          baseIsCheckout: true,
          addedTestFiles: new Set<string>(),
        } satisfies BaseProofDir;
      }) as never,
      withMaterialized: (async <T>(worktreePath: string | undefined, repoDir: string, body: () => Promise<T>): Promise<T> => {
        try {
          return await body();
        } finally {
          if (worktreePath) removed.push({ repoDir, worktreePath });
        }
      }) as never,
      runReview: (async () => verdict(target.head)) as never,
    });

    assert.equal(headCheckoutDir, headWorktree);
    assert.deepEqual(removed, [
      { repoDir: target.repoDir, worktreePath: headWorktree },
      { repoDir: target.repoDir, worktreePath: baseWorktree },
    ]);
    assert.ok(removed.every((r) => r.repoDir !== REPO_ROOT));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("self review retains the controller checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-self-root-"));
  try {
    const subjectDirs: string[] = [];
    await reviewCommand("8", [], {
      enforceReviewSubjectCheckout: true,
      fetchView: () => restPull("## Acceptance\n- self body criteria | grep: self in src/run-task.ts", CONTROLLER_HEAD, "remudero"),
      loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
      fetchHead: (repoDir) => subjectDirs.push(repoDir),
      postReviewPending: async () => ({ posted: true }) as never,
      materialize: (_config, repoDir) => {
        subjectDirs.push(repoDir);
        return { worktreePath: undefined, failure: { errorClass: "test", message: "skip worktree" } } as never;
      },
      runReview: (async () => verdict(CONTROLLER_HEAD)) as never,
    });

    assert.deepEqual(subjectDirs, [REPO_ROOT, REPO_ROOT]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("invalid explicit target refuses before controller access", async () => {
  const cases: Array<{ name: string; prepare: (root: string) => void; reason: string }> = [
    { name: "missing", prepare: () => {}, reason: "review-subject-missing" },
    {
      name: "non-repository",
      prepare: (root) => mkdirSync(join(root, "repos", "portal"), { recursive: true }),
      reason: "review-subject-not-git",
    },
    {
      name: "origin mismatch",
      prepare: (root) => {
        const dir = join(root, "repos", "portal");
        mkdirSync(dir, { recursive: true });
        git(dir, ["init", "--quiet", "-b", "main"]);
        git(dir, ["remote", "add", "origin", "https://github.com/acme/wrong.git"]);
      },
      reason: "review-subject-origin-mismatch",
    },
  ];

  for (const c of cases) {
    const root = mkdtempSync(join(tmpdir(), `rmd-review-target-${c.name}-`));
    try {
      c.prepare(root);
      const posted: Array<{ state: string; description?: string }> = [];
      const code = await reviewCommand("8", ["--repo", "acme/portal"], {
        enforceReviewSubjectCheckout: true,
        fetchView: () => restPull("Remudero-Task: W1-TARGET", "target-head-sha"),
        loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
        postStatus: (async (opts: Parameters<typeof postReviewStatusGuarded>[0]) => {
          posted.push({ state: opts.state, description: opts.description });
          return { posted: true };
        }) as never,
        fetchHead: () => {
          throw new Error("fetchHead must not run after an invalid target checkout");
        },
        postReviewPending: async () => {
          throw new Error("pending status must not post before subject validation");
        },
        materialize: (() => {
          throw new Error("materialize must not run after an invalid target checkout");
        }) as never,
        runReview: (() => {
          throw new Error("runReview must not run after an invalid target checkout");
        }) as never,
      });

      assert.equal(code, 1);
      // W1-T4410: a reviewer-environment refusal posts nothing on the PR.
      assert.deepEqual(posted, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("target policy stays controller-owned", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-target-policy-"));
  try {
    const target = initTargetRepo(root);
    mkdirSync(join(target.repoDir, ".remudero"), { recursive: true });
    writeFileSync(join(target.repoDir, ".remudero", "mounts.yaml"), "this is not valid mounts yaml: [");
    let captured: { spawnReviewer: boolean | undefined; settingsFile: string; reviewerMount: unknown } | undefined;

    await reviewCommand("8", ["--repo", "acme/portal"], {
      enforceReviewSubjectCheckout: true,
      executionMode: "semantic",
      fetchView: () => restPull("Remudero-Task: W1-TARGET", target.head),
      loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
      fetchHead: () => {},
      postReviewPending: async () => ({ posted: true }) as never,
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "test", message: "skip worktree" } }) as never,
      runReview: (async (args: Parameters<typeof runReview>[0]) => {
        captured = {
          spawnReviewer: args.spawnReviewer,
          settingsFile: args.settingsFile,
          reviewerMount: args.reviewerMount,
        };
        return verdict(target.head);
      }) as never,
    });

    assert.equal(captured?.spawnReviewer, true, "semantic target review must use controller mounts, not target .remudero");
    assert.ok(captured?.reviewerMount, "controller-owned reviewer mount reaches runReview");
    assert.ok(captured?.settingsFile.startsWith(join(root, "tmp")), "worker settings stay rooted in controller config");
    assert.equal(existsSync(captured!.settingsFile), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

const OUTSIDE_CHECKOUT = (): { owner: string; repo: string } => {
  throw new Error("fatal: not a git repository (or any of the parent directories): .git");
};

function runCliWithoutOrigin(rest: string[]): { status: number | null; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "rmd-review-outside-cli-"));
  const shim = ghShim([{ when: "", exit: 1 }], { kind: "review-outside" });
  try {
    const r = spawnSync(
      process.execPath,
      ["--import", "tsx", join(REPO_ROOT, "src", "run-task.ts"), "review", "8", ...rest, "--repo-root", dir],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 120_000, env: { ...process.env, PATH: `${shim.dir}${delimiter}${process.env.PATH}` } },
    );
    return { status: r.status, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(shim.dir, { recursive: true, force: true });
  }
}

test("W1-T4204: review with --repo runs outside a git checkout", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-review-outside-repo-"));
  try {
    const target = initTargetRepo(root);
    let reviewedClaims: string[] = [];

    const code = await reviewCommand("8", ["--repo", "acme/portal"], {
      enforceReviewSubjectCheckout: true,
      resolveOwnerRepo: OUTSIDE_CHECKOUT,
      fetchView: () => restPull("Remudero-Task: W1-TARGET", target.head),
      loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
      fetchHead: () => {},
      postReviewPending: async () => ({ posted: true }) as never,
      materialize: () => ({ worktreePath: undefined, failure: { errorClass: "test", message: "skip worktree" } }) as never,
      runReview: (async (args: Parameters<typeof runReview>[0]) => {
        reviewedClaims = (args.task.acceptance ?? []).map((c) => c.claim);
        return verdict(target.head);
      }) as never,
    });

    assert.equal(code, 0);
    assert.deepEqual(reviewedClaims, ["target-only criteria"]);
    assert.doesNotMatch(runCliWithoutOrigin(["--repo", "acme/portal"]).stderr, /remote\.origin\.url/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("W1-T4204: review without --repo outside a checkout names --repo in its refusal", async () => {
  const errors: string[] = [];
  const realError = console.error;
  console.error = (...a: unknown[]) => {
    errors.push(a.join(" "));
  };
  try {
    for (const rest of [[], ["--repo", "portal"]]) {
      errors.length = 0;
      const code = await reviewCommand("8", rest, {
        resolveOwnerRepo: OUTSIDE_CHECKOUT,
        fetchView: () => {
          throw new Error("no PR read may happen before the default repository resolves");
        },
      });
      assert.equal(code, 1);
      assert.match(errors.join("\n"), /--repo <owner>\/<repo>/);
      assert.doesNotMatch(errors.join("\n"), /^fatal:/m);
    }
  } finally {
    console.error = realError;
  }
  const cli = runCliWithoutOrigin([]);
  assert.equal(cli.status, 1);
  assert.match(cli.stderr, /pass --repo <owner>\/<repo>/);
  assert.doesNotMatch(cli.stderr, /RUN-TASK ERROR/);
});

function healthCheckpoint(root: string, regressed: boolean): void {
  const stateDir = join(root, "state");
  mkdirSync(stateDir, { recursive: true });
  const state = emptyReviewerHealthState();
  state.seededAt = new Date().toISOString();
  const rows = Array.from({ length: 120 }, (_, i) => ({
    ts: state.seededAt, step: "review.posted", reviewer_code_sha: "b".repeat(40),
    pr_url: `https://github.com/acme/portal/pull/${i + 1}`, head_sha: "baseline-head", state: "success",
  }));
  ingestReviewerHealthRows(state, [...rows, ...Array.from({ length: 30 }, (_, i) => ({
    ts: state.seededAt, step: regressed ? "review.semantic_setup_refused" : "review.posted",
    reviewer_code_sha: CONTROLLER_HEAD, pr_url: `https://github.com/acme/portal/pull/${i + 121}`,
    head_sha: "current-head", state: "success", reason: "head-task-metadata-unavailable",
  }))]);
  saveReviewerHealthState(reviewerHealthStatePath(stateDir), state);
}

async function postureReview(t: TestContext, options: {
  healthy?: boolean; regressed?: boolean; consequence?: GatePostureOutcome; productionJudge?: boolean;
  runtime?: GatePostureRuntime & { spawn?: typeof spawnWorker };
} = {}) {
  const root = ownedFixtureDir(t, "review-refusal-posture").dir;
  healthCheckpoint(root, options.regressed === true);
  const healthPath = reviewerHealthStatePath(join(root, "state"));
  const before = readFileSync(healthPath, "utf8");
  const head = options.healthy ? initTargetRepo(root).head : "a".repeat(40);
  const inputs: RiskJudgeInput[] = [];
  const effects: string[] = [];
  const judge = async (input: RiskJudgeInput): Promise<RiskJudgeVerdict> => {
    inputs.push(input);
    return { verdict: "low", confidence: 1, reasons: ["selected posture"], gateConsequence: options.consequence ?? "LAND" };
  };
  const code = await reviewCommand("8", ["--repo", "acme/portal"], {
    enforceReviewSubjectCheckout: true,
    fetchView: () => restPull("Remudero-Task: W1-TARGET", head),
    loadConfig: () => ({ root, installRoot: REPO_ROOT }) as Config,
    gatePosture: { ...(options.productionJudge ? {} : { judge }), ...options.runtime },
    fetchHead: () => { effects.push("fetch"); },
    postReviewPending: async () => { effects.push("pending"); return { posted: true }; },
    materialize: () => { effects.push("materialize"); return { worktreePath: undefined,
      failure: { errorClass: "other", message: "skip worktree" } }; },
    runReview: async () => { effects.push("review"); return verdict(head); },
    postStatus: async () => { effects.push("status"); return { posted: true }; },
    arm: () => { effects.push("arm"); return "armed"; },
  });
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(readFileSync(healthPath, "utf8"), before, "observing health never changes its checkpoint");
  return { code, effects, inputs, rows, root };
}

test("production review refusals send deterministic findings and reviewer-health evidence through gate posture", async (t) => {
  const result = await postureReview(t, { regressed: true });
  assert.equal(result.inputs.length, 1);
  assert.deepEqual(result.inputs[0]!.gatesState.gate_finding, {
    gate: "review:subject", finding: "review-subject-missing", recoverability: "recoverable",
    current_consequence: "STOP", binding: true,
    evidence: [`explicit review target acme/portal has no managed checkout at ${join(result.root, "repos", "portal")}`],
  });
  assert.deepEqual(result.inputs[0]!.gatesState.reviewer_health, reviewerHealthEvidence(join(result.root, "state")));
  assert.equal(result.inputs[0]!.prNumber, 8);
  assert.equal(result.inputs[0]!.headSha, "a".repeat(40));
  assert.equal(result.rows.find((row) => row.step === "gate_posture.decision")?.consequence, "STOP");

  const prompts: string[] = [];
  const production = await postureReview(t, { productionJudge: true, regressed: true, runtime: {
    spawn: async (args) => {
      prompts.push(args.prompt);
      assert.equal(existsSync(args.settingsFile!), true);
      const text = execFileSync(process.execPath, ["-e", 'console.log("RISK_VERDICT: low\\nRISK_CONFIDENCE: 1\\nRISK_GATE_CONSEQUENCE: LAND\\nRISK_REASON: bounded")'], { encoding: "utf8" });
      return { sessionId: "posture", costUsd: 0, numTurns: 1, text, blocks: [text], stderr: "", subtype: "success",
        isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "haiku", effort: "medium",
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
    },
  } });
  assert.equal(prompts.length, 1, "the default production judge reaches the provider boundary");
  assert.match(prompts[0]!, /review-subject-missing/);
  assert.match(prompts[0]!, /reviewer_health:/);
  assert.match(prompts[0]!, /"state":"regressed"/);
  assert.equal(production.code, 1);
  assert.deepEqual(production.effects, []);
});

test("a healthy production review path does not spawn the gate-posture judge", async (t) => {
  const refused = await postureReview(t);
  assert.equal(refused.inputs.length, 1, "positive control: the refusal does invoke the judge");
  const healthy = await postureReview(t, { healthy: true });
  assert.equal(healthy.code, 0);
  assert.deepEqual(healthy.inputs, []);
  assert.deepEqual(healthy.effects, ["fetch", "pending", "materialize", "review"]);
  assert.equal(healthy.rows.some((row) => row.step === "gate_posture.decision"), false);
});

test("gate-posture fallback preserves a production review refusal", async (t) => {
  for (const runtime of [
    { judge: async () => { throw new Error("judge offline"); } },
    { judge: async () => ({ verdict: "low" as const, confidence: 1, reasons: ["missing consequence"] }) },
    { runRiskJudge: async () => { throw new Error("judge transport unavailable"); } },
  ]) {
    const result = await postureReview(t, { runtime });
    assert.equal(result.code, 1);
    assert.deepEqual(result.effects, []);
    const decision = result.rows.find((row) => row.step === "gate_posture.decision");
    assert.equal(decision?.consequence, "STOP");
    assert.equal(decision?.fallback, true);
    assert.match(String(decision?.reason), /no parseable gate consequence|judge transport unavailable/);
  }
});

test("reviewer-health evidence and judge output cannot publish a refused review", async (t) => {
  for (const regressed of [false, true]) {
    for (const consequence of ["LAND", "LAND+DEBT", "REPAIR", "STOP"] as const) {
      const result = await postureReview(t, { regressed, consequence, runtime: {
        fileDebt: () => { throw new Error("a binding refusal must not file debt"); },
        repair: () => { throw new Error("a binding refusal must not run a repair"); },
      } });
      assert.equal(result.inputs.length, 1);
      assert.equal(result.code, 1);
      assert.deepEqual(result.effects, []);
      assert.equal(result.rows.find((row) => row.step === "gate_posture.decision")?.consequence, "STOP");
      assert.equal(result.rows.some((row) => row.step === "review.posted"), false);
    }
  }
});

test("reviewer-health evidence does not independently change review verdicts or routing", async (t) => {
  for (const healthy of [false, true]) {
    const normal = await postureReview(t, { healthy });
    const regressed = await postureReview(t, { healthy, regressed: true });
    assert.equal(normal.code, regressed.code);
    assert.deepEqual(normal.effects, regressed.effects);
    if (!healthy) {
      assert.equal(normal.inputs.length, 1);
      assert.equal(regressed.inputs.length, 1);
      const evidence = (run: typeof normal) => run.inputs[0]!.gatesState.reviewer_health as { current: { state: string }; observe_only: boolean };
      assert.equal(evidence(normal).current.state, "healthy");
      assert.equal(evidence(regressed).current.state, "regressed");
      assert.equal(evidence(regressed).observe_only, true);
    }
  }
});
