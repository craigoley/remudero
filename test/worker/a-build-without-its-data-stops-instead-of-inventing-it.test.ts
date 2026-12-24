// W1-T14671 — invariant no-invented-inputs. A build that cannot fetch the data its task names ends
// blocked_external_data with the fetch command and commits nothing; review refuses a labelled stand-in for that data
// unless the task design allows one. The run tests drive the real runTask over a local origin with a scripted worker.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parseExternalDataUnreachable } from "#src/lib/block-reason.js";
import type { IssueGateway } from "#src/lib/escalate.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { renderImplementPrompt, renderImplementPromptWithParts } from "#src/lib/prompt-render.js";
import { inventedInputs, preparePromisedReviewDecision } from "#src/lib/review.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { WorkerResult, spawnWorker } from "#src/lib/worker.js";
import { gitRepo } from "#test/helpers/git-repo.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { runTask } from "#test/helpers/run-task-test.js";

const TASK_ID = "W1-T991467";
const FETCH = "curl -fsSL https://agency.example/readings.csv -o data/stations.csv";
const BLOCKED_REPORT = `REPORT\nthe agency API is unreachable from this host\nEXTERNAL_DATA_UNREACHABLE: ${FETCH}\n` +
  "COMMIT_MESSAGE: feat(data): load the station readings\n";
const DONE_REPORT = "REPORT\nloaded the readings\nCOMMIT_MESSAGE: feat(data): load the station readings\n";

const PLAN = [
  `- id: ${TASK_ID}`,
  "  title: load the pinned snapshot of station readings",
  "  repo: remudero",
  "  type: implement",
  "  verify: auto",
  "  risk: high",
  "  band_meaning: span",
  "  files: [data/stations.csv, src/lib/stations.ts]",
  "  origin: test",
  "  status: queued",
  "  acceptance:",
  "    - claim: the station readings are loaded",
  "      proof: \"grep: station in src/lib/stations.ts\"",
  "",
].join("\n");

function worker(text: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

interface Drive {
  /** The report of each implement turn, in order. */
  reports: string[];
  issues?: IssueGateway;
  /** Make the kept-head ref unwritable, so its failure arm runs. */
  blockKeptRef?: boolean;
  gate?: "fails-once" | "passes";
  selfCheck?: boolean;
}

async function drive(d: Drive) {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}invented-input-`));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, PLAN);
  const origin = gitRepo({ bare: true, kind: "invented-input-origin" });
  const seed = gitRepo({ cloneFrom: origin.dir, kind: "invented-input-seed" });
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "plan", "tasks.yaml"), PLAN);
  seed.git("add", "-A");
  seed.git("commit", "-q", "-m", "seed");
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repoDir = join(root, "repos", "remudero");
  const git = (...args: string[]) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["clone", "-q", origin.dir, repoDir]);
  git("config", "user.email", "fixture@remudero.invalid");
  git("config", "user.name", "remudero test fixture");
  if (d.blockKeptRef) git("update-ref", "refs/rmd-kept", "HEAD");

  const filed: Array<{ title: string; body: string }> = [];
  const issues: IssueGateway = d.issues ?? {
    create: (title, body) => { filed.push({ title, body }); return "https://github.com/acme/remudero/issues/9"; },
  };
  const prompts: string[] = [];
  const created: string[][] = [];
  let calls = 0;
  let worktree = "";
  const spawn = async (args: { cwd: string; prompt: string }) => {
    calls += 1;
    if (calls === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
    prompts.push(args.prompt);
    worktree = args.cwd;
    // The worker leaves an invented copy on disk: the harness must not commit it.
    mkdirSync(dirname(join(args.cwd, "data/stations.csv")), { recursive: true });
    writeFileSync(join(args.cwd, "data/stations.csv"), "# synthetic stand-in\nstation,reading\na,1\n");
    return worker(d.reports[Math.min(prompts.length, d.reports.length) - 1]!);
  };
  let gateRuns = 0;
  const result = await withLiveWritesAllowed(() => runTask(TASK_ID, {
    skipGitSync: true,
    owner: "acme",
    planPath,
    config: { claudeBin: "/bin/true", root, installRoot: REPO_ROOT, workerProviders: { harnessCommitsImplement: true } },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    spawn: spawn as unknown as typeof spawnWorker,
    containmentExec: async (token) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    otherOpenPrReader: async () => [],
    prOpenProofRunner: async () => ({ status: 0, stdout: "verdict:    pass" }),
    prCreateExec: (_command, args) => { created.push(args); return ""; },
    prOpenRefusalIssues: issues,
    ...(d.gate ? { preopenGate: async () => (d.gate === "fails-once" && ++gateRuns === 1
      ? { kind: "fail" as const, failedSteps: ["typecheck"], durationMs: 0 }
      : { kind: "pass" as const, durationMs: 0 }) } : {}),
    ...(d.selfCheck ? { implementSelfCheck: async () => ({ transcript: "REVIEW_VERDICT 1: FAIL (a) the readings are missing" }) } : {}),
  }));
  const rows = readFileSync(join(root, "state", "ledger.ndjson"), "utf8").split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const verdict = rows.findLast((row) => row.step === "verdict")!;
  const seen = {
    result, rows, verdict, filed, prompts, created,
    originBranches: execFileSync("git", ["-C", origin.dir, "for-each-ref", "--format=%(refname)", "refs/heads"], { encoding: "utf8" }).trim(),
    localBranch: git("branch", "--list", String(verdict.branch)),
    keptRef: git("for-each-ref", "--format=%(objectname)", `refs/rmd-kept/${String(verdict.branch)}`),
    commitsOnBranch: git("rev-list", "--count", `origin/main..${String(verdict.branch)}`),
    worktreeKept: existsSync(join(worktree, "data/stations.csv")),
  };
  origin.cleanup();
  seed.cleanup();
  rmSync(root, { recursive: true, force: true });
  return seen;
}

function assertBlocked(seen: Awaited<ReturnType<typeof drive>>): void {
  assert.equal(seen.result.verdict, "blocked_external_data");
  assert.equal(seen.verdict.verdict, "blocked_external_data");
  assert.equal(seen.verdict.reason, "external-data-unreachable");
  assert.equal(seen.verdict.fetch_command, FETCH);
  assert.match(String(seen.verdict.pre_dispatch_contract_revision), /^pre-dispatch-v1:/, "a changed record can free the task");
  assert.equal(seen.commitsOnBranch, "0", "no data, and nothing else, was committed");
  // W1-T9741: a stop found after the pre-gate harness commit rewinds every harness commit it made.
  const rewound = seen.rows.filter((row) => row.step === "implement.harness_commit_rewound").flatMap((row) => row.shas as string[]);
  assert.deepEqual(seen.rows.filter((row) => row.step === "implement.harness_commit").map((row) => row.sha), rewound);
  assert.equal(seen.originBranches, "refs/heads/main", "nothing was pushed");
  assert.equal(seen.created.length, 0, "no PR opened");
}

test("W1-T14671: a build that cannot fetch its data stops with the fetch command", async () => {
  const seen = await drive({ reports: [BLOCKED_REPORT] });
  assertBlocked(seen);
  assert.match(seen.prompts[0]!, /EXTERNAL_DATA_UNREACHABLE: <the exact fetch command/, "the worker was told the rule");
  assert.match(seen.prompts[0]!, /Never write or commit generated, synthetic or stand-in data/);
  assert.equal(seen.prompts.length, 1, "the blocked worker is not resumed");
  assert.equal(seen.filed.length, 1);
  assert.ok(seen.filed[0]!.body.includes(FETCH), "the escalation names the command");
  assert.match(seen.filed[0]!.body, /on a host that has network/);
  assert.equal(seen.verdict.issue_url, "https://github.com/acme/remudero/issues/9");
  assert.match(seen.localBranch, new RegExp(`run-${TASK_ID}-\\d+`), "the run keeps its branch");
  assert.equal(seen.keptRef, seen.verdict.head_sha);
  assert.equal(seen.worktreeKept, true, "the uncommitted work stays for a person to read");
});

test("W1-T14671: a failed escalation or kept ref still ends the run blocked and says why", async () => {
  const seen = await drive({
    reports: [BLOCKED_REPORT], blockKeptRef: true,
    issues: { create: () => { throw new Error("fixture: issue create refused"); } },
  });
  assertBlocked(seen);
  assert.match(String(seen.verdict.escalation_error), /issue create refused/);
  assert.equal(typeof seen.verdict.head_ref_error, "string");
  assert.equal(seen.verdict.issue_url, undefined);
});

test("W1-T14671: a gate repair turn that cannot fetch the data also stops the run", async () => {
  const seen = await drive({ reports: [DONE_REPORT, BLOCKED_REPORT], gate: "fails-once" });
  assertBlocked(seen);
  assert.equal(seen.prompts.length, 2);
});

test("W1-T14671: a self-check continuation that cannot fetch the data also stops the run", async () => {
  const seen = await drive({ reports: [DONE_REPORT, BLOCKED_REPORT], gate: "passes", selfCheck: true });
  assertBlocked(seen);
});

test("W1-T14671: only a task that speaks of fetching is sent the rule", () => {
  const task: Parameters<typeof renderImplementPrompt>[0] = { id: TASK_ID, title: "render the board", repo: "remudero", depends_on: [], type: "implement",
    risk: "high", verify: "auto", status: "queued", attempts: 0 };
  const told = (extra: Partial<typeof task>) => renderImplementPrompt({ ...task, ...extra }, "", "RUN").includes("no-invented-inputs");
  assert.equal(told({}), false);
  assert.equal(told({ design: "Commit the pinned\nsnapshot of station readings." }), true);
  assert.equal(told({ amendment: "Download the agency file first." }), true);
  assert.equal(told({ acceptance: [{ claim: "the API extract is committed", proof: "grep: a in b.csv" }] }), true);
});

test("W1-T14671: renderImplementPromptWithParts carries the rule in the prompt it returns", () => {
  const task: Parameters<typeof renderImplementPromptWithParts>[0] = { id: TASK_ID, title: "render the board", repo: "remudero", depends_on: [],
    type: "implement", risk: "high", verify: "auto", status: "queued", attempts: 0, design: "Commit the pinned snapshot of station readings." };
  const { prompt } = renderImplementPromptWithParts(task, "", "RUN");
  assert.ok(prompt.includes("no-invented-inputs"));
  assert.ok(prompt.includes("EXTERNAL_DATA_UNREACHABLE"));
  assert.equal(prompt, renderImplementPrompt(task, "", "RUN"));
});

test("W1-T14671: the contract's own placeholder is not a fetch command", () => {
  assert.equal(parseExternalDataUnreachable("EXTERNAL_DATA_UNREACHABLE: <the exact fetch command, on one line>"), undefined);
  assert.equal(parseExternalDataUnreachable("it never says EXTERNAL_DATA_UNREACHABLE: mid-line"), undefined);
  assert.deepEqual(parseExternalDataUnreachable("  EXTERNAL_DATA_UNREACHABLE: `rmd fetch x`"), { fetchCommand: "rmd fetch x" });
});

const DESIGN = "Fetch the pinned snapshot of station readings from the agency API and commit it as\ndata/stations.csv.";
const CRITERIA = [{ claim: "the station readings are committed", proof: "grep: station in data/stations.csv" }];

function added(path: string, ...lines: string[]): string {
  return [`diff --git a/${path} b/${path}`, "new file mode 100644", "--- /dev/null", `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`, ...lines.map((line) => `+${line}`)].join("\n");
}

const STAND_IN = added("data/stations.csv", "# Synthetic stand-in: the agency API was unreachable.", "station,reading", "a,1");

/** The production path: `rmd review` hands the head task's design to this preparation inside its decision input. */
async function judged(design: string, diff: string) {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}invented-review-`));
  try {
    const report = "station readings are committed: grep station in data/stations.csv";
    const prepared = await preparePromisedReviewDecision({
      input: { headSha: "a".repeat(40), diff, report, acceptance: CRITERIA, design },
      task: { id: TASK_ID }, ledgerPath: join(dir, "ledger.ndjson"), prUrl: "https://github.com/acme/remudero/pull/1",
    });
    return await prepared.judge({ diff, report });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("W1-T14671: review refuses a stand-in for fetched data", async () => {
  const verdict = await judged(DESIGN, STAND_IN);
  assert.equal(verdict.state, "failure");
  assert.equal(verdict.floorState, "failure");
  const refusal = verdict.criteria.find((c) => !c.met);
  assert.equal(refusal?.claim, "invented-input: data/stations.csv");
  assert.match(String(refusal?.reason), /^invented-input: data\/stations\.csv /);
  assert.match(verdict.summary, /invented-input: data\/stations\.csv/);
  const real = await judged(DESIGN, added("data/stations.csv", "station,reading", "a,1"));
  assert.equal(real.state, "success", "fetched data that carries no such mark passes");
});

test("W1-T14671: a task that allows a stand-in passes review", async () => {
  const verdict = await judged(`${DESIGN} A labelled stand-in is acceptable while the API is down.`, STAND_IN);
  assert.equal(verdict.state, "success");
  assert.equal(verdict.criteria.some((c) => c.claim.startsWith("invented-input")), false);
  const conditional = await judged(`${DESIGN} If the API is not reachable, a labelled stand-in is acceptable.`, STAND_IN);
  assert.equal(conditional.state, "success", "a negation in the condition does not refuse the allowance");
  const refused = await judged(`${DESIGN} No stand-in is acceptable.`, STAND_IN);
  assert.equal(refused.state, "failure", "a design that refuses a stand-in does not allow one");
});

test("W1-T14671: a data file's flag, notice key or own notice marks it as a stand-in", () => {
  const found = (...diffs: string[]) => inventedInputs(diffs.join("\n"), CRITERIA, { design: DESIGN });
  assert.deepEqual(found(added("data/a.json", "{", '  "synthetic": true,', '  "rows": []', "}")), ["data/a.json"]);
  assert.deepEqual(found(added("data/b.json", '{"_comment": "generated rows", "rows": []}')), ["data/b.json"]);
  assert.deepEqual(found(added("ref/c.csv", "a,b", "1,2"), added("ref/c.notice", "These rows are a stand-in.")), ["ref/c.csv"]);
  assert.deepEqual(found(added("data/d.csv", "a,b"), added("data/README.md", "Synthetic rows.")), ["data/d.csv"]);
  assert.deepEqual(found(added("test/stations.csv", "# synthetic")), ["test/stations.csv"], "a file the task names");
});

test("W1-T14671: real data, test inputs and tasks that fetch nothing are left alone", () => {
  const found = (design: string, ...diffs: string[]) => inventedInputs(diffs.join("\n"), CRITERIA, { design });
  assert.deepEqual(found(DESIGN, added("data/e.json", "{", '  "rows": [', '      { "description": "synthetic rubber" }', "  ]", "}")), []);
  assert.deepEqual(found(DESIGN, added("data/f.csv", "id,generated_at", "1,2")), []);
  assert.deepEqual(found(DESIGN, added("data/g.csv", "# not synthetic: fetched from the agency", "a")), []);
  assert.deepEqual(found(DESIGN, added("test/fixtures/h.json", '{"synthetic": true}')), []);
  assert.deepEqual(found(DESIGN, added("src/lib/i.ts", "// generated by the loader")), []);
  assert.deepEqual(found("Render the board.", added("data/j.csv", "# synthetic stand-in")), []);
});
