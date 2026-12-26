// W1-T15972: the ordinary runTask entry point (runTaskBody) reaches the fix rung from BOTH blocks. A required check that is red
// reaches it in ci-log mode carrying the failing check, with no review run first (criterion 1); a review that failed the
// acceptance criteria on green CI reaches it in reviewer-unmet mode carrying the unmet criteria (criterion 2). The run is driven
// for real against a local origin with a `gh` shim; only the reviewer's verdict and the workers are injected.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runTask } from "#test/helpers/run-task-test.js";
import type { Config } from "#src/lib/config.js";
import type { ProbeExecResult } from "#src/lib/containment.js";
import type { ProbeExecResult as IsolationProbeExecResult } from "#src/lib/isolation.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { CriterionVerdict } from "#src/lib/review.js";
import type { GitHub } from "#src/lib/status.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { SpawnWorkerArgs, WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK_ID = "T-UNMET-FIX";
const PR_URL = "https://github.com/acme/remudero/pull/601";
const PR_HEAD = "cafed00d9012";

const PLAN = [
  `- id: ${TASK_ID}`,
  "  title: a reviewer-unmet fix reaches the fix rung",
  "  repo: remudero",
  "  type: implement",
  "  verify: auto",
  "  risk: medium",
  "  files: [src/lib/daemon.ts]",
  "  origin: test",
  "  status: queued",
  "",
].join("\n");

const OFFLINE_GITHUB: GitHub = { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined };
const holdingContainmentExec = (token: string): Promise<ProbeExecResult> =>
  Promise.resolve({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 });
const cleanIsolationExec = (): Promise<IsolationProbeExecResult> =>
  Promise.resolve({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 });

function workerResult(over: Partial<WorkerResult>): WorkerResult {
  return {
    sessionId: "implement-session",
    costUsd: 0.02,
    numTurns: 1,
    text: "",
    blocks: [],
    stderr: "",
    subtype: "success",
    isError: false,
    apiError: false,
    permissionDenials: [],
    childEnvKeys: [],
    model: "test",
    effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {},
    compactionEvents: [],
    qualitySuspect: false,
    ...over,
  };
}

const UNMET: CriterionVerdict = {
  claim: "the daemon names its fixture claim",
  proof: "grep: fixture claim in src/lib/daemon.ts",
  met: false,
  reason: "reason-unmet-fixture-gap",
  proof_exec: "not_executable",
};

const BLOCKED_REVIEW = {
  state: "failure" as const,
  criteria: [UNMET],
  testTheater: false,
  summary: "failure — one unmet criterion",
  floorDegraded: false,
  capped: false,
  keywordOnly: false,
  planOnly: false,
  headSha: PR_HEAD,
  reviewerOutcome: "success",
};

type CiConclusion = "success" | "failure";

/** Drives the real runTask through recon and implement to PR 601, with every check `ciConclusion`, and records each
 *  fix worker's spawn together with how many reviews had run when it spawned. */
async function drive(t: { mock: { method: (o: object, k: string, f: () => number) => unknown } }, ciConclusion: CiConclusion) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}unmet-fix-root-`));
  const origin = gitRepo({ bare: true, kind: "unmet-fix-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "unmet-fix-seed" });
  const fixedTs = 1790700000000;
  const branch = `run-${TASK_ID}-${fixedTs}`;
  const gh = ghShim(
    [
      { when: "--json headRefName", stdout: JSON.stringify({ headRefName: branch, headRefOid: PR_HEAD, body: "" }) },
      { when: "--json headRefOid", stdout: JSON.stringify({ headRefOid: PR_HEAD }) },
      { when: "--json body", stdout: JSON.stringify({ body: "" }) },
      { when: "--json files", stdout: JSON.stringify({ files: [{ path: "src/lib/daemon.ts" }] }) },
      { when: "pulls/601/", stdout: "[]" },
      { when: "check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: ciConclusion }] }) },
      { when: "/status", stdout: JSON.stringify({ statuses: [] }) },
      { when: "pulls/601", stdout: JSON.stringify({ state: "open", merged: false, head: { sha: PR_HEAD } }) },
      { when: "issue create", stdout: "https://github.com/acme/remudero/issues/601" },
      { when: "api", stdout: "[]" },
    ],
    { kind: "unmet-fix-gh" },
  );
  const savedPath = process.env.PATH;
  const savedHooksDir = process.env.RMD_HARNESS_HOOKS_DIR;
  try {
    writeFileSync(join(root, "tasks.yaml"), PLAN);
    writeFileSync(join(seed.dir, "README.md"), "seed\n");
    mkdirSync(join(seed.dir, "plan"), { recursive: true });
    writeFileSync(join(seed.dir, "plan", "tasks.yaml"), PLAN);
    // The host push runs the HARNESS's pre-push, never the lane's copy; this seed's hooks/ plays the harness and accepts.
    mkdirSync(join(seed.dir, "hooks"), { recursive: true });
    writeFileSync(join(seed.dir, "hooks", "pre-push"), "#!/bin/sh\ncat >/dev/null\nexit 0\n");
    chmodSync(join(seed.dir, "hooks", "pre-push"), 0o755);
    process.env.RMD_HARNESS_HOOKS_DIR = join(seed.dir, "hooks");
    seed.git("add", "-A");
    seed.git("commit", "-q", "-m", "seed");
    seed.git("push", "-q", "origin", "main");
    mkdirSync(join(root, "repos"), { recursive: true });
    const local = join(root, "repos", "remudero");
    execFileSync("git", ["clone", "-q", origin.dir, local]);
    execFileSync("git", ["-C", local, "config", "user.email", "fixture@remudero.invalid"]);
    execFileSync("git", ["-C", local, "config", "user.name", "remudero test fixture"]);

    const fixCalls: SpawnWorkerArgs[] = [];
    const reviewsAtFix: number[] = [];
    let reviews = 0;
    let calls = 0;
    const spawn: typeof spawnWorker = async (args) => {
      calls += 1;
      if (calls === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
      if (String(args.prompt).startsWith("You are a FIX worker")) {
        fixCalls.push(args);
        reviewsAtFix.push(reviews);
        return workerResult({ sessionId: `fix-session-${fixCalls.length}`, text: "REPORT\nfix applied\n" });
      }
      return workerResult({ text: `REPORT\nPR_URL: ${PR_URL}\n` });
    };
    t.mock.method(Date, "now", () => fixedTs);
    process.env.PATH = `${gh.dir}:${savedPath}`;

    await withLiveWritesAllowed(() =>
      runTask(TASK_ID, {
        skipGitSync: true,
        planPath: join(root, "tasks.yaml"),
        config: { claudeBin: "/bin/true", root, installRoot: process.cwd() } as Config,
        github: OFFLINE_GITHUB,
        spawn,
        containmentExec: holdingContainmentExec,
        isolationExec: cleanIsolationExec,
        runReview: async () => {
          reviews += 1;
          return BLOCKED_REVIEW;
        },
      }),
    ).catch(() => undefined);

    const ledger = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    return { fixCalls, reviewsAtFix, ledger };
  } finally {
    process.env.PATH = savedPath;
    if (savedHooksDir === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR;
    else process.env.RMD_HARNESS_HOOKS_DIR = savedHooksDir;
    rmSync(gh.dir, { recursive: true, force: true });
    origin.cleanup();
    seed.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
}

test("W1-T15972 criterion 1: a CI-red PR reaches the ordinary fix dispatch in runTaskBody", async (t) => {
  const run = await drive(t, "failure");
  assert.ok(run.fixCalls.length >= 1, `a red required check reaches the fix rung; steps=${JSON.stringify(run.ledger.map((r) => r.step))}`);
  const prompt = String(run.fixCalls[0]!.prompt);
  assert.match(prompt, /MODE: ci-log/, "the dispatch is the ci-log mode");
  assert.match(prompt, /check: ci\b/, "the fix worker is handed the failing check's own evidence");
  assert.doesNotMatch(prompt, /MODE: reviewer-unmet/, "a red check is never a reviewer-unmet dispatch");
  assert.equal(run.reviewsAtFix[0], 0, "no review runs before the first ci-log strike: a fresh review only runs once checks are green");
});

test("W1-T15972 criterion 2: reviewer-unmet fixes continue through the existing runTaskBody dispatch path", async (t) => {
  // CI is GREEN on the judged head, so the run reaches the review and the review alone is what blocks it.
  const run = await drive(t, "success");
  assert.ok(run.fixCalls.length >= 1, `the blocked review reaches the fix rung; steps=${JSON.stringify(run.ledger.map((r) => r.step))}`);
  const prompt = String(run.fixCalls[0]!.prompt);
  assert.match(prompt, /MODE: reviewer-unmet/, "the dispatch is the reviewer-unmet mode");
  assert.doesNotMatch(prompt, /MODE: ci-log/, "a green-CI blocked review is never a ci-log dispatch");
  assert.ok(prompt.includes(UNMET.claim) && prompt.includes(UNMET.reason), "the fix worker is handed the unmet criterion and the reviewer's reason");
  assert.equal(run.reviewsAtFix[0], 1, "the reviewer ran first, and its failing verdict is what dispatched the fix");
});
