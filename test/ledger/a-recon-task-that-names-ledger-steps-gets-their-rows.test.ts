import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { prepareLedgerEvidenceBlock, stageLedgerEvidence } from "#src/lib/ledger-evidence.js";
import { loadPlan, PlanError } from "#src/lib/plan.js";
import { renderImplementPromptWithParts, renderReconPrompt } from "#src/lib/prompt-render.js";
import { assertProvenance } from "#src/lib/provenance.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";

const now = Date.now();
const iso = (daysAgo: number) => new Date(now - daysAgo * 86_400_000).toISOString();
const evidence = { steps: ["worker.state", "dispatch.claim", "never.emitted"], window_days: 3 };

function fixture(t: TestContext, withEvidence = true) {
  const { dir } = ownedFixtureDir(t, "ledger-evidence");
  const repo = join(dir, "repo");
  const worktreePath = join(dir, "worker");
  mkdirSync(repo);
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();
  git(repo, "init", "-q", "--initial-branch=main");
  writeFileSync(join(repo, "README.md"), "ledger evidence fixture\n");
  git(repo, "add", "README.md");
  git(repo, "-c", "user.name=evidence-test", "-c", "user.email=evidence@example.invalid", "commit", "-q", "--allow-empty", "-m", "seed");
  git(repo, "worktree", "add", "-q", "-b", "run-unfiled-1", worktreePath);
  const planPath = join(dir, "tasks.yaml");
  const record = { id: "W1-T16950", title: "ledger evidence", repo: "remudero", type: "implement", verify: "auto",
    origin: "architect", files: ["README.md"],
    ...(withEvidence ? { ledger_evidence: evidence } : {}) };
  writeFileSync(planPath, JSON.stringify([record]));
  const task = loadPlan(planPath).tasks[0]!;
  const duplicate = { ts: iso(1), step: "worker.state", state: "working" };
  const ledger = writeLedger([duplicate, { ts: iso(0), step: "worker.state" },
    { ts: iso(-1), step: "worker.state" }, { ts: iso(1), step: "worker.state.extra" }], {
    dir: join(dir, "state"), rotations: [
      { at: iso(1), rows: [duplicate, { ts: iso(3), step: "dispatch.claim", outcome: "won" }] },
      { at: iso(0.5), gz: true, rows: [{ ts: iso(2), step: "worker.state" }, { ts: iso(4), step: "dispatch.claim" }] },
    ],
  });
  const logs: Array<{ step: string; fields: Record<string, unknown> }> = [];
  const args = { task, worktreePath, stateDir: ledger.dir, now,
    log: (step: string, fields: Record<string, unknown>) => { logs.push({ step, fields }); } };
  return { ...args, args, logs, git, repo, planPath, record, ledger };
}

test("a recon task that names ledger steps gets their rows inside its window, from live and rotated files", async (t) => {
  const f = fixture(t);
  const before = readdirSync(f.stateDir).map((name) => [name, createHash("sha256").update(readFileSync(join(f.stateDir, name))).digest("hex")]);
  const staged = await stageLedgerEvidence({ ...f.args, taskId: f.task.id, evidence: f.task.ledger_evidence! });
  const rows = readFileSync(join(f.worktreePath, staged.path), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(rows.length, 3);
  assert.deepEqual(staged.summary.rows_per_step, { "worker.state": 2, "dispatch.claim": 1, "never.emitted": 0 });
  assert.equal(staged.summary.newest_ts, iso(1));
  assert.deepEqual(Object.fromEntries(Object.entries(staged.summary.sources_read).map(([form, files]) => [form, files.length])),
    { live: 1, plain: 1, gzip: 1 });
  assert.deepEqual(staged.summary.unread_archives, []);
  assert.deepEqual(JSON.parse(readFileSync(join(f.worktreePath, staged.summaryPath), "utf8")), staged.summary);
  assert.equal(rows.some((row) => row.ts === iso(3)), true, "inclusive lower boundary");
  assert.equal(statSync(join(f.worktreePath, staged.path)).mode & 0o222, 0);
  assert.equal(statSync(join(f.worktreePath, staged.summaryPath)).mode & 0o222, 0);
  assert.deepEqual(readdirSync(f.stateDir).map((name) => [name, createHash("sha256").update(readFileSync(join(f.stateDir, name))).digest("hex")]), before);
});

test("a recon task that names ledger steps is told the extract's path and coverage in its implement prompt", async (t) => {
  const f = fixture(t);
  const block = await prepareLedgerEvidenceBlock(f.args);
  const implement = renderImplementPromptWithParts(f.task, "", "run", "", "", "", "", false, "", "", block);
  const recon = renderReconPrompt("", "", f.task, undefined, block);
  for (const prompt of [implement.prompt, recon]) {
    assert.ok(prompt.includes(block));
    assert.match(prompt, /\.rmd-evidence\/W1-T16950\.ledger\.ndjson/);
    assert.match(prompt, /"worker.state":2/);
    assert.match(prompt, /"plain":\["ledger\./);
    assert.match(prompt, /"gzip":\["ledger\./);
  }
  assertProvenance(implement.prompt);
  assert.deepEqual(implement.parts.find((part) => part.name === "ledger_evidence"), { name: "ledger_evidence", value: block });
  assert.equal(f.logs.length, 1);
  assert.equal(f.logs[0]!.step, "ledger_evidence.staged");
  assert.equal(f.git(f.worktreePath, "status", "--porcelain", "--untracked-files=all"), "");
  assert.equal(f.git(f.worktreePath, "check-ignore", ".rmd-evidence/W1-T16950.ledger.ndjson"), ".rmd-evidence/W1-T16950.ledger.ndjson");
  assert.equal((readFileSync(join(f.repo, ".git/info/exclude"), "utf8").match(/^\/\.rmd-evidence\/$/gm) ?? []).length, 1);
  assert.equal(await prepareLedgerEvidenceBlock(f.args), block, "read-only files can be refreshed");
});

test("a task that names no ledger steps stages nothing and its prompt is unchanged", async (t) => {
  const f = fixture(t, false);
  const block = await prepareLedgerEvidenceBlock({ ...f.args, stateDir: "/unreadable", worktreePath: "/unwritable" });
  assert.equal(block, "");
  assert.deepEqual(f.logs, []);
  assert.equal(existsSync(join(f.worktreePath, ".rmd-evidence")), false);
  assert.equal(readFileSync(join(f.repo, ".git/info/exclude"), "utf8").includes(".rmd-evidence"), false);
  const prior = renderImplementPromptWithParts(f.task, "recon", "run");
  assert.deepEqual(renderImplementPromptWithParts(f.task, "recon", "run", "", "", "", "", false, "", "", block), prior);
  assert.equal(prior.parts.some((part) => part.name === "ledger_evidence"), false);
  assert.equal(renderReconPrompt("index", "notes", f.task, undefined, block), renderReconPrompt("index", "notes", f.task));
});

test("an unreadable ledger or a failed git exclude tells the worker to report the figures unmeasured", async (t) => {
  const f = fixture(t);
  for (const failure of ["directory", "live", "archive", "malformed", "exclude"]) {
    const stateDir = join(f.stateDir, failure);
    mkdirSync(stateDir);
    if (failure !== "directory") writeFileSync(join(stateDir, "ledger.ndjson"), JSON.stringify({ ts: iso(1), step: "worker.state" }) + "\n");
    if (failure === "live") {
      unlinkSync(join(stateDir, "ledger.ndjson"));
      mkdirSync(join(stateDir, "ledger.ndjson"));
    }
    if (failure === "archive") writeFileSync(join(stateDir, `ledger.${iso(1).replace(/[:.]/g, "-")}.ndjson.gz`), "corrupt gzip");
    if (failure === "malformed") writeFileSync(join(stateDir, "ledger.ndjson"), "broken row\n");
    const worktreePath = f.worktreePath;
    if (failure === "exclude") {
      const exclude = join(f.repo, ".git/info/exclude");
      writeFileSync(exclude, "# exclusion write must fail\n");
      chmodSync(exclude, 0o444);
    }
    const block = await prepareLedgerEvidenceBlock({ ...f.args, stateDir: failure === "directory" ? join(stateDir, "missing") : stateDir, worktreePath });
    if (failure === "exclude") chmodSync(join(f.repo, ".git/info/exclude"), 0o644);
    assert.match(block, /Report the figures unmeasured, with this reason/);
    assert.equal(f.logs.at(-1)!.step, "ledger_evidence.unavailable");
    assert.equal(typeof f.logs.at(-1)!.fields.reason, "string");
    assert.equal(existsSync(join(worktreePath, ".rmd-evidence/W1-T16950.ledger.ndjson")), false);
    assert.match(renderReconPrompt("", "", f.task, undefined, block), /unmeasured/);
    assert.match(renderImplementPromptWithParts(f.task, "", "run", "", "", "", "", false, "", "", block).prompt, /unmeasured/);
  }
  assert.equal(f.logs.filter((row) => row.step === "ledger_evidence.staged").length, 0);
});

test("dispatch carries a loaded ledger evidence request through recon and implement", async (t) => {
  const f = fixture(t);
  const root = join(f.repo, "..");
  const origin = join(root, "origin.git");
  f.git(root, "clone", "-q", "--bare", f.repo, origin);
  const repos = join(root, "repos");
  mkdirSync(repos);
  f.git(root, "clone", "-q", origin, join(repos, "remudero"));
  const calls: SpawnWorkerArgs[] = [];
  const extracts: string[] = [];
  const stop = new Error("captured implement prompt");
  const { runTask } = await import("#src/run-task.js");
  const result: WorkerResult = {
    sessionId: "recon", costUsd: 0, numTurns: 1, text: "RECON REPORT\nOBSERVED: fixture\nINFERRED: none\nCOULDN'T-VERIFY: none",
    blocks: [], stderr: "", subtype: "success", isError: false, apiError: false, permissionDenials: [],
    childEnvKeys: [], model: "default", effort: "default", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    modelUsage: {}, compactionEvents: [], qualitySuspect: false,
  };
  await assert.rejects(withLiveWritesAllowed(() => runTask(f.task.id, {
    planPath: f.planPath,
    skipGitSync: true,
    config: { root, installRoot: REPO_ROOT, claudeBin: "/bin/true" },
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    containmentExec: async (token) => ({ transcript: `touch ../${token}.txt: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    spawn: async (args) => {
      calls.push(args);
      extracts.push(readFileSync(join(args.cwd, ".rmd-evidence/W1-T16950.ledger.ndjson"), "utf8"));
      if (calls.length === 1) return result;
      throw stop;
    },
  })), (error) => error === stop);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.match(call.prompt, /Read-only ledger extract: \.rmd-evidence\/W1-T16950\.ledger\.ndjson/);
    assert.match(call.prompt, /"worker.state":3/);
  }
  for (const rows of extracts) assert.match(rows, /"state":"working"/);
  const events = readFileSync(join(f.stateDir, "ledger.ndjson"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(events.filter((event) => event.step === "ledger_evidence.staged").length, 1);
  assert.equal(events.filter((event) => event.step === "ledger_evidence.unavailable").length, 0);
});

test("a task record whose ledger_evidence names no steps or no whole-day window is refused at load", (t) => {
  const f = fixture(t);
  for (const bad of [null, [], {}, { steps: [], window_days: 1 }, { steps: ["worker.state"] },
    ...["", "worker.*", "worker..state", "worker state", 4].map((step) => ({ steps: [step], window_days: 1 })),
    ...[0, -1, 0.5, "3", null].map((window_days) => ({ steps: ["worker.state"], window_days }))]) {
    writeFileSync(f.planPath, JSON.stringify([{ ...f.record, ledger_evidence: bad }]));
    assert.throws(() => loadPlan(f.planPath), (error) => error instanceof PlanError && /ledger_evidence/.test(error.message));
  }
});
