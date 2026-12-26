// W1-T15972 criterion 2: a review the reviewer failed on its acceptance criteria still reaches the fix rung through the
// ordinary runTask entry point (runTaskBody), in reviewer-unmet mode carrying the unmet criteria. The run is driven for
// real against a local origin with a green-CI `gh` shim; only the reviewer's verdict and the workers are injected.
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

test("W1-T15972 criterion 2: reviewer-unmet fixes continue through the existing runTaskBody dispatch path", async (t) => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}unmet-fix-root-`));
  const origin = gitRepo({ bare: true, kind: "unmet-fix-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "unmet-fix-seed" });
  const fixedTs = 1790700000000;
  const branch = `run-${TASK_ID}-${fixedTs}`;
  // CI is GREEN on the judged head, so the run reaches the review and the review alone is what blocks it.
  const gh = ghShim(
    [
      { when: "--json headRefName", stdout: JSON.stringify({ headRefName: branch, headRefOid: PR_HEAD, body: "" }) },
      { when: "--json headRefOid", stdout: JSON.stringify({ headRefOid: PR_HEAD }) },
      { when: "--json body", stdout: JSON.stringify({ body: "" }) },
      { when: "--json files", stdout: JSON.stringify({ files: [{ path: "src/lib/daemon.ts" }] }) },
      { when: "pulls/601/", stdout: "[]" },
      { when: "check-runs", stdout: JSON.stringify({ check_runs: [{ name: "ci", status: "completed", conclusion: "success" }] }) },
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
    let calls = 0;
    const spawn: typeof spawnWorker = async (args) => {
      calls += 1;
      if (calls === 1) return workerResult({ text: "RECON REPORT\nOBSERVED: fixture\n" });
      if (String(args.prompt).startsWith("You are a FIX worker")) {
        fixCalls.push(args);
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
        runReview: async () => BLOCKED_REVIEW,
      }),
    ).catch(() => undefined);

    const ledger = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    assert.ok(fixCalls.length >= 1, `the blocked review reaches the fix rung; steps=${JSON.stringify(ledger.map((r) => r.step))}`);
    const prompt = String(fixCalls[0]!.prompt);
    assert.match(prompt, /MODE: reviewer-unmet/, "the dispatch is the reviewer-unmet mode");
    assert.doesNotMatch(prompt, /MODE: ci-log/, "a green-CI blocked review is never a ci-log dispatch");
    assert.ok(prompt.includes(UNMET.claim) && prompt.includes(UNMET.reason), "the fix worker is handed the unmet criterion and the reviewer's reason");
  } finally {
    process.env.PATH = savedPath;
    if (savedHooksDir === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR;
    else process.env.RMD_HARNESS_HOOKS_DIR = savedHooksDir;
    rmSync(gh.dir, { recursive: true, force: true });
    origin.cleanup();
    seed.cleanup();
    rmSync(root, { recursive: true, force: true });
  }
});
