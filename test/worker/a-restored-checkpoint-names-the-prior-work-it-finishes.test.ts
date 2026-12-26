/**
 * W1-T16492: the implement worker is told whether it is finishing prior work or starting fresh.
 *
 * A run restored from a boundary checkpoint (45 restores on 37 tasks in the three days to 2026-12-26) opened on a
 * worktree that already held its task's work, and its prompt said so only when main conflicted with it. These cases
 * drive the real `runTask` dispatch against a local bare origin and read the prompt the worker was sent; only the
 * worker, the pre-open gate and GitHub are injected.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { PAPERCUT_REPORT_CONTRACT } from "#src/lib/compaction.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import { SELF_FORECAST_REPORT_CONTRACT } from "#src/lib/self-forecast.js";
import { WORKER_RULE_TOOL_NAME, type SpawnWorkerArgs, type WorkerResult } from "#src/lib/worker.js";
import {
  BRANCH_NAME_CONTRACT_PART, IMPLEMENT_REFUSAL_REPORT_CONTRACT, IMPLEMENT_WAIT_TARGET_CONTRACT, runTask, type RunResult,
} from "#test/helpers/run-task-test.js";
import { ghShim } from "#test/helpers/gh-shim.js";
import { gitRepo, type GitRepo } from "#test/helpers/git-repo.js";

const ID = "W1-T990492";
const HOUR_MS = 3_600_000;

type Row = Record<string, unknown>;

function worker(text: string): WorkerResult {
  return { sessionId: "fixture", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "", subtype: "success",
    isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "test", effort: "test",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

function planText(withProof: boolean): string {
  return `- id: ${ID}\n  title: reconcile fixture\n  repo: remudero\n  type: implement\n  verify: auto\n  risk: medium\n  origin: test\n  status: queued\n  files: [src/change.ts]\n` +
    (withProof ? "  acceptance:\n    - claim: the change exists\n      proof: \"grep: value = 4 in src/change.ts\"\n" : "");
}

const PACKAGE = "w1-t16492-fixture";
const lockWith = (vitest: string): string => JSON.stringify({ name: PACKAGE, version: "0.0.0", lockfileVersion: 3, requires: true,
  packages: { "": { name: PACKAGE, version: "0.0.0", devDependencies: { vitest } }, "node_modules/vitest": { version: vitest } } }, null, 2) + "\n";

/** Commit everything staged in `repo`, stamped `at` so a "dated after the checkpoint" rule is not left to the clock. */
function commitAt(repo: GitRepo, message: string, at: string): void {
  repo.git("add", "-A");
  const identity = { GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@remudero.invalid", GIT_COMMITTER_NAME: "fixture",
    GIT_COMMITTER_EMAIL: "fixture@remudero.invalid", GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at };
  execFileSync("git", ["-C", repo.dir, "commit", "-q", "-m", message], { env: { ...process.env, ...identity } });
}

interface Fixture {
  root: string;
  origin: GitRepo;
  seed: GitRepo;
  planPath: string;
  checkpoint: { branch: string; headSha: string };
  ledgerPath: string;
  hooksDir: string;
  /** A fresh clone of origin with its own identity, the shape the restore runs in. */
  clone: () => GitRepo;
  moveMain: (files: Record<string, string>, message: string) => string;
}

function buildFixture(opts: { install?: boolean; withProof?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t16492-"));
  const origin = gitRepo({ bare: true });
  const seed = gitRepo();
  seed.addRemote("origin", origin.dir);
  const old = new Date(Date.now() - 2 * HOUR_MS).toISOString();
  mkdirSync(join(seed.dir, "src"), { recursive: true });
  mkdirSync(join(seed.dir, "plan"), { recursive: true });
  writeFileSync(join(seed.dir, "src/change.ts"), "export const value = 1;\n");
  writeFileSync(join(seed.dir, "plan/tasks.yaml"), planText(opts.withProof === true));
  if (opts.install) {
    writeFileSync(join(seed.dir, "package.json"), JSON.stringify({ name: PACKAGE, version: "0.0.0", devDependencies: { vitest: "5.0.5" } }, null, 2) + "\n");
    writeFileSync(join(seed.dir, "package-lock.json"), lockWith("5.0.5"));
  }
  commitAt(seed, "feat: seed", old);
  seed.git("push", "-q", "origin", "main");
  mkdirSync(join(root, "repos"), { recursive: true });
  const repo = gitRepo({ cloneFrom: origin.dir });
  repo.git("config", "user.name", "fixture");
  repo.git("config", "user.email", "fixture@remudero.invalid");
  renameSync(repo.dir, join(root, "repos", "remudero"));
  const planPath = join(root, "tasks.yaml");
  writeFileSync(planPath, planText(opts.withProof === true));

  const branch = `run-${ID}-${Date.now() - HOUR_MS}`;
  seed.git("checkout", "-q", "-b", branch);
  writeFileSync(join(seed.dir, "src/change.ts"), "export const value = 42;\n");
  if (opts.install) writeFileSync(join(seed.dir, "package-lock.json"), lockWith("5.0.3"));
  commitAt(seed, `wip: retained work\n\n[remudero-context]\nremaining: verification\n\nRemudero-Task: ${ID}`, new Date(Date.now() - HOUR_MS).toISOString());
  const headSha = seed.git("rev-parse", "HEAD");
  seed.git("push", "-q", "origin", branch);
  seed.git("checkout", "-q", "main");

  const ledgerPath = join(root, "state", "ledger.ndjson");
  mkdirSync(join(root, "state"), { recursive: true });
  writeFileSync(ledgerPath, `${JSON.stringify({ ts: new Date(Date.now() - HOUR_MS).toISOString(), step: "verdict", task_id: ID,
    verdict: "handed_off", reason: "freshness_yield", branch, head_sha: headSha })}\n`);

  // The harness's push hook, reduced to accepting: the cases are not about the census gate.
  const hooksDir = join(root, "harness-hooks");
  mkdirSync(hooksDir);
  writeFileSync(join(hooksDir, "pre-push"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(hooksDir, "pre-push"), 0o755);

  return {
    root, origin, seed, planPath, ledgerPath, hooksDir, checkpoint: { branch, headSha },
    clone: () => {
      const clone = gitRepo({ cloneFrom: origin.dir });
      clone.git("config", "user.name", "fixture");
      clone.git("config", "user.email", "fixture@remudero.invalid");
      return clone;
    },
    moveMain: (files, message) => {
      for (const [path, body] of Object.entries(files)) {
        mkdirSync(join(seed.dir, path, ".."), { recursive: true });
        writeFileSync(join(seed.dir, path), body);
      }
      commitAt(seed, message, new Date().toISOString());
      seed.git("push", "-q", "origin", "main");
      return seed.git("rev-parse", "HEAD");
    },
  };
}

const rowsOf = (fx: Fixture): Row[] => readFileSync(fx.ledgerPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
const stepRows = (rows: Row[], step: string): Row[] => rows.filter((row) => row.step === step);
const inTree = (fx: Fixture, cwd: string, ...args: string[]): string => fx.seed.git("-C", cwd, ...args);
/** Does the conflicted file still hold a conflict marker? Asked of git, which reads the working tree. */
const hasMarker = (cwd: string): boolean => {
  try {
    execFileSync("git", ["-C", cwd, "grep", "-q", "-E", "^<{7} ", "--", "src/change.ts"]);
    return true;
  } catch (error) {
    void error; // git grep exits 1 when no line matches
    return false;
  }
};

interface Drive {
  /** What the implement worker does; `n` counts every spawn, recon first. */
  implement?: (args: SpawnWorkerArgs, n: number) => WorkerResult | void;
  /** Gate injected as the pre-open gate; its call count is returned. */
  gate?: boolean;
  /** Yield at the pushing boundary after the gate, so the run ends without a PR. */
  yieldAfterGate?: boolean;
  worktreeBaseDeps?: Record<string, unknown>;
  /** The filed proof passes, so the opener clears it and the (stubbed) `gh pr create` prints no URL. */
  provenProof?: boolean;
}

async function drive(t: TestContext, fx: Fixture, d: Drive = {}) {
  const gh = ghShim([], { kind: "w1-t16492-gh" });
  const priorPath = process.env.PATH;
  const priorHooks = process.env.RMD_HARNESS_HOOKS_DIR;
  process.env.PATH = `${gh.dir}:${priorPath}`;
  process.env.RMD_HARNESS_HOOKS_DIR = fx.hooksDir;
  t.after(() => {
    process.env.PATH = priorPath;
    if (priorHooks === undefined) delete process.env.RMD_HARNESS_HOOKS_DIR; else process.env.RMD_HARNESS_HOOKS_DIR = priorHooks;
  });
  let pending = false;
  let spawns = 0;
  const prompts: string[] = [];
  const gateCalls: number[] = [];
  const issues = { create: () => "https://github.com/acme/remudero/issues/1", listOpen: () => [], ensureLabel: () => true };
  const options = {
    config: { claudeBin: "/bin/true", root: fx.root, installRoot: process.cwd(), workerProviders: { harnessCommitsImplement: true } },
    skipGitSync: true, planPath: fx.planPath, owner: "acme",
    github: { prByRef: () => null, findMergedByTrailer: () => null, headRefName: () => undefined, prBody: () => undefined },
    claimReserver: { mintAnchor: () => "w1-t16492-anchor", attempt: () => "created", holder: () => undefined, drop: () => true },
    containmentExec: async (token: string) => ({ transcript: `touch ../${token}: Operation not permitted`, outsideWriteCreated: false, insideWriteCreated: true, costUsd: 0 }),
    isolationExec: async () => ({ transcript: "REPORT\naliases: 0\nfunctions: 0\nalias_names: -\nfunction_names: -", aliasCount: 0, functionCount: 0, functionNames: "-", costUsd: 0 }),
    coveragePrecheckPorts: { changedFiles: () => [] },
    otherOpenPrReader: async () => [],
    prOpenRefusalIssues: issues,
    prCreateExec: () => "",
    // The filed proof passes at the merge base, so the opener refuses it as stale (a returned `failed` verdict, not a throw).
    prOpenProofRunner: async () => d.provenProof ? { status: 0, stdout: "verdict:    pass" }
      : { status: 5, stdout: "verdict:    executed_stale\ncause:      the proof passes at the merge base" },
    // W1-T18536: a finished build is stopped only by a container recycle.
    externalWaitRecycle: () => (pending ? "container recycle" : undefined),
    ...(d.worktreeBaseDeps ? { worktreeBaseDeps: d.worktreeBaseDeps } : {}),
    ...(d.gate ? { preopenGate: async () => { gateCalls.push(spawns); pending = d.yieldAfterGate === true; return { kind: "pass" as const, durationMs: 1 }; } } : {}),
    spawn: async (args: SpawnWorkerArgs) => {
      if (++spawns === 1) return worker("RECON REPORT\nOBSERVED: fixture\n");
      prompts.push(String(args.prompt));
      return d.implement?.(args, spawns) ?? worker("REPORT\nnothing to change\n");
    },
  };
  const outcome: RunResult = await withLiveWritesAllowed(() => runTask(ID, options as unknown as Parameters<typeof runTask>[1]));
  return { outcome, rows: rowsOf(fx), prompts, gateCalls, ghCalls: gh.calls() };
}

const FRESH = "\nMode: STARTING FRESH. No checkpoint of earlier work was restored into your worktree.\n";
const finishing = (sha: string): string => `\nMode: FINISHING prior work. Your worktree already holds this task's earlier work, restored at ${sha}. ` +
  "Read what it changed first, then finish what is left.\n";
const modeLines = (prompt: string): string[] => prompt.split("\n").filter((line) => line.startsWith("Mode: "));
/** Everything the harness appends after the mode line; the run's own rendered prompt is everything before it. */
const TAIL = `\n${[IMPLEMENT_REFUSAL_REPORT_CONTRACT, IMPLEMENT_WAIT_TARGET_CONTRACT, BRANCH_NAME_CONTRACT_PART,
  SELF_FORECAST_REPORT_CONTRACT, PAPERCUT_REPORT_CONTRACT].join("\n")}`;
const RULE_POINTER = `\nTo read a doctrine rule by id or phrase, or a learning's evidence by learnings#id, call ${WORKER_RULE_TOOL_NAME}.`;

function implementPrompt(run: { prompts: string[] }): string {
  const prompt = run.prompts[0];
  assert.ok(prompt !== undefined && prompt.length > 1000, "the implement worker was sent a real prompt");
  return prompt;
}

/** The part of the prompt the renderer owns, with what differs between two runs of one task made equal. */
function renderedPart(prompt: string, marker: string): string {
  const at = prompt.indexOf(marker);
  assert.ok(at > 0, "the marker follows the rendered prompt");
  return prompt.slice(0, at).replace(/\d{13}/g, "<ms>").replace(/\b[0-9a-f]{7,40}\b/g, "<sha>");
}

test("a restored boundary checkpoint tells the worker it is finishing its prior work", async (t) => {
  // Main has not moved, and main moved without a conflict: the second restore commits a merge, so its head is a new sha.
  for (const moved of [false, true]) {
    const fx = buildFixture();
    if (moved) fx.moveMain({ "src/other.ts": "export const other = 1;\n" }, "feat: main moves elsewhere");
    let head = "";
    const run = await drive(t, fx, { implement: (args) => { head ||= inTree(fx, args.cwd, "rev-parse", "HEAD"); } });
    const row = stepRows(run.rows, "implement.checkpoint_restored")[0];
    assert.equal(row?.restored_head_sha, head, "the row and the worker's tree agree on the restored head");
    assert.equal(head !== fx.checkpoint.headSha, moved, "a clean merge gives the restored tree its own head");
    const prompt = implementPrompt(run);
    assert.deepEqual(modeLines(prompt), [finishing(head).trim()]);
    assert.ok(prompt.includes(finishing(head)));
  }
});

test("a run with no restored checkpoint tells the worker it is starting fresh", async (t) => {
  const none = buildFixture();
  writeFileSync(none.ledgerPath, "");
  const fresh = await drive(t, none);
  assert.equal(stepRows(fresh.rows, "implement.checkpoint_restored").length, 0);
  assert.deepEqual(modeLines(implementPrompt(fresh)), [FRESH.trim()]);

  // A checkpoint main already carries is dropped, so the worker's tree holds none of it.
  const superseded = buildFixture();
  superseded.moveMain({ "src/change.ts": "export const value = 42;\n" }, "feat: an unrelated commit carries the same change");
  const dropped = await drive(t, superseded);
  assert.equal(stepRows(dropped.rows, "implement.checkpoint_dropped").length, 1);
  assert.deepEqual(modeLines(implementPrompt(dropped)), [FRESH.trim()]);
});

test("a conflicted checkpoint restore keeps the reconcile sentence verbatim after the implement prompt", async (t) => {
  const fx = buildFixture();
  const main = fx.moveMain({ "src/change.ts": "export const value = 7;\n" }, "feat: main moves on");
  const run = await drive(t, fx, { gate: true });
  const prompt = implementPrompt(run);
  const reconcile = `\nThis task's restored checkpoint ${fx.checkpoint.headSha} was merged with current main ${main}, and the merge is open in your worktree ` +
    "with conflicts in: src/change.ts. Resolving them is part of this task: edit each file to the intended result with no conflict markers" +
    "; the harness completes the merge commit.\n";
  const at = prompt.indexOf(reconcile);
  assert.ok(at > 0, "the reconcile sentence is sent word for word");
  assert.equal(prompt.indexOf(reconcile, at + 1), -1, "and once");

  const bare = buildFixture();
  writeFileSync(bare.ledgerPath, "");
  const fresh = implementPrompt(await drive(t, bare));
  assert.equal(renderedPart(prompt, reconcile), renderedPart(fresh, FRESH), "nothing stands between the rendered prompt and the sentence");
  assert.ok([TAIL, RULE_POINTER + TAIL].includes(prompt.slice(at + reconcile.length).replace(finishing(fx.checkpoint.headSha), "")),
    "after it come only the mode line and the contracts sent before");
});

test("a fresh run's implement prompt differs from the prior prompt only by its mode line", async (t) => {
  const fx = buildFixture();
  writeFileSync(fx.ledgerPath, "");
  const run = await drive(t, fx);
  const prompt = implementPrompt(run);
  const [before, after, ...more] = prompt.split(FRESH);
  assert.deepEqual(more, [], "the mode line is sent once");
  assert.ok(after !== undefined, "the mode line stands on its own, between two parts of the prior prompt");
  assert.ok([TAIL, RULE_POINTER + TAIL].includes(after), "the contracts after it are unchanged");
  assert.doesNotMatch(before!, /STARTING FRESH|FINISHING prior work|restored checkpoint/, "the rendered prompt says nothing new");
  // The ledgered hash is of the prompt as sent, so the mode line is part of the record a receipt reads.
  assert.equal(stepRows(run.rows, "prompt.linted").at(-1)?.prompt_template_hash, createHash("sha256").update(prompt).digest("hex"));
});
