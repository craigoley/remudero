import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { spawnCodexWorker } from "#src/lib/worker-provider.js";
import { WorkerAbandonedError } from "#src/lib/worker.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import { loadDefaultPolicy } from "#src/lib/policy.js";
import { runReview } from "#src/run-task.js";
import { gitRepo } from "#test/helpers/git-repo.js";

test("W1-T2946: runReview gives Codex a test-capable disposable review sandbox", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-review-wiring-"));
  const sourceRepo = gitRepo({ kind: "codex-review-wiring-source", seedCommit: false });
  const binDir = mkdtempSync(join(tmpdir(), "rmd-codex-review-gh-"));
  const oldPath = process.env.PATH;
  try {
    const sourceDir = sourceRepo.dir;
    mkdirSync(join(sourceDir, "src"), { recursive: true });
    const dependencyRoot = join(root, "dependencies");
    mkdirSync(dependencyRoot);
    const physicalDependencyRoot = realpathSync(dependencyRoot);
    symlinkSync(physicalDependencyRoot, join(sourceDir, "node_modules"), "dir");
    writeFileSync(join(sourceDir, ".git", "info", "exclude"), "/node_modules\n");
    writeFileSync(join(sourceDir, "src", "example.ts"), "export const fixed = true;\n", "utf8");
    sourceRepo.git("add", "src/example.ts");
    sourceRepo.git("commit", "-q", "-m", "fixture");
    const headSha = sourceRepo.git("rev-parse", "HEAD");
    const settingsFile = join(root, "settings.json");
    const ledgerPath = join(root, "ledger.ndjson");
    const workerHome = join(root, "worker-home");
    mkdirSync(workerHome);
    writeFileSync(settingsFile, JSON.stringify({
      sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false },
      hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "bash /bin/true", timeout: 5, onFailure: "block" }] }] },
    }), "utf8");
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "api "*)
    case "$*" in
      *"/statuses?"*) echo '[[]]' ;;
      *pulls/*) echo '{"number":2829,"html_url":"https://github.com/acme/remudero/pull/2829","updated_at":"t","body":"","head":{"ref":"b","sha":"${headSha}"}}' ;;
      *) echo '{}' ;;
    esac ;;
  "pr diff") printf '%s\n' 'diff --git a/src/example.ts b/src/example.ts' '+export const fixed = true;' 'diff --git a/src/extra.ts b/src/extra.ts' '+export const extra = true;' ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}:${oldPath}`;

    let observedTools: string[] | undefined;
    let observedSpawn: SpawnWorkerArgs | undefined;
    let reviewerCwdWasGit: boolean | undefined;
    let reviewerHead: string | undefined;
    let reviewerNodeModulesLink: string | undefined;
    let codexArgs: string[] = [];
    let codexTmpDir: string | undefined;
    let reviewerError: string | undefined;
    const reviewerSpawnWorker = async (spawnArgs: SpawnWorkerArgs): Promise<WorkerResult> => {
      // A sampled shadow judge uses this same injection seam with a deliberately
      // smaller tool set. Keep the primary semantic reviewer observation instead
      // of letting a later advisory spawn overwrite the production-call evidence.
      const isPrimaryReviewer = spawnArgs.tools?.includes("Bash") === true;
      if (isPrimaryReviewer && observedSpawn === undefined) {
        observedSpawn = {
          ...spawnArgs,
          ...(spawnArgs.tools === undefined ? {} : { tools: [...spawnArgs.tools] }),
          ...(spawnArgs.cashTools === undefined ? {} : { cashTools: [...spawnArgs.cashTools] }),
          ...(spawnArgs.sandboxReadRoots === undefined ? {} : { sandboxReadRoots: [...spawnArgs.sandboxReadRoots] }),
        };
        observedTools = spawnArgs.tools === undefined ? undefined : [...spawnArgs.tools];
        try {
          reviewerCwdWasGit = execFileSync("git", ["rev-parse", "--is-inside-work-tree"], {
            cwd: spawnArgs.cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
          }).trim() === "true";
          reviewerHead = execFileSync("git", ["rev-parse", "HEAD"], {
            cwd: spawnArgs.cwd,
            encoding: "utf8",
          }).trim();
          reviewerNodeModulesLink = readlinkSync(join(spawnArgs.cwd, "node_modules"));
        } catch {
          reviewerCwdWasGit = false;
        }
      }

      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
      stdin.on("finish", () => {
        stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "codex-review-2829" })}\n`);
        stdout.write(`${JSON.stringify({ type: "turn.started" })}\n`);
        stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "REVIEW_VERDICT 1: PASS" } })}\n`);
        stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 2 } })}\n`);
        stdout.end();
        queueMicrotask(() => proc.emit("exit", 0));
      });
      return spawnCodexWorker(
        {
          ...spawnArgs,
          workerHome,
          containment: {
            spawn: (options) => {
              if (isPrimaryReviewer) {
                codexArgs = [...options.args];
                codexTmpDir = options.env.TMPDIR;
              }
              return { process: proc as never, pid: 28_290 };
            },
            teardown: () => {},
          },
        },
        spawnArgs.config!,
        { model: "gpt-5.5", effort: "high" },
      ) as Promise<WorkerResult>;
    };

    const result = await runReview({
      owner: "acme",
      repo: "remudero",
      prUrl: "https://github.com/acme/remudero/pull/2829",
      task: {
        id: "W1-T2829",
        files: ["src/example.ts"],
        acceptance: [{ claim: "the production reviewer keeps read-only inspection tools and disposable test scratch", proof: "grep: fixed in src/example.ts" }],
      },
      report: "The production reviewer has only read-only inspection tools.",
      settingsFile,
      config: {
        claudeBin: "/unused",
        root,
        workerProviders: { enabled: ["codex"], codexBin: "/bin/sh" },
      } as never,
      log: (step: string, extra?: Record<string, unknown>) => {
        if (step === "review.reviewer.error") reviewerError = String(extra?.error);
      },
      say: () => {},
      account: (worker: WorkerResult) => worker,
      spawnReviewer: true,
      reviewerSpawnWorker,
      reviewerMount: { model: "gpt-5.5", effort: "high", maxTurns: 10, contextBudget: 120_000 },
      headCheckoutDir: sourceDir,
      ledgerPath,
      runId: "RUN-W1-T2829",
      disarm: () => "not-armed" as const,
      arm: () => ({ armed: false, reason: "test" }),
    } as never);

    assert.equal(result.reviewerOutcome, "success", `the fake Codex semantic reviewer must complete through runReview: ${reviewerError ?? "no error logged"}`);
    assert.equal(reviewerCwdWasGit, true, "the reviewer cwd must be a real Git checkout");
    assert.equal(reviewerHead, headSha, "the reviewer must inspect the exact PR head");
    assert.deepEqual(observedTools, ["Read", "Grep", "Glob", "Bash"], "the production call site must preserve inspection while excluding write tools");
    // REVIEW-CASH-DIVERT — THE PRODUCTION CALL SITE MUST ALSO OFFER THE CASH SURFACE. This is the assertion
    // that makes `cashDivertSpawnFields("review")` load-bearing at the spawn itself rather than
    // only in the lane table: the table can be perfectly correct while nothing reads it, which is
    // the exact shape of the outage measured on 2026-09-17 (the auction refused this spawn for
    // naming Bash, `remudero-review` never posted, and every PR on the board stayed unmergeable).
    // `observedTools` above stays UNCHANGED — the Claude surface is not narrowed, only paired.
    assert.deepEqual(
      observedSpawn?.cashTools === undefined ? undefined : [...observedSpawn.cashTools],
      ["Read", "Grep", "Glob", "RunCheck"],
      "the reviewer spawn must carry a shell-less cash surface, or a blocked auction refuses it outright",
    );
    assert.equal(observedSpawn?.sandboxIntent, "disposable-review");
    assert.deepEqual(observedSpawn?.sandboxReadRoots, [physicalDependencyRoot]);
    assert.equal(reviewerNodeModulesLink, physicalDependencyRoot, "the reviewer link must not traverse a denied intermediate checkout");
    assert.equal(observedSpawn?.model, "gpt-5.5");
    assert.equal(observedSpawn?.effort, "high");
    assert.equal(observedSpawn?.maxTurns, 10);
    assert.deepEqual(
      observedSpawn?.clockBound,
      { boundMs: loadDefaultPolicy().values.workerAbandon },
      "the advisory reviewer must inherit the worker quiet-stream policy instead of waiting forever",
    );
    assert.match(observedSpawn?.prompt ?? "", /TASK UNDER REVIEW: W1-T2829/);
    assert.match(observedSpawn?.prompt ?? "", /DECLARED PATHS: \["src\/example\.ts"\]/);
    assert.match(observedSpawn?.prompt ?? "", /CHANGED PATHS: \["src\/example\.ts","src\/extra\.ts"\]/);
    assert.match(observedSpawn?.prompt ?? "", /WIDENED PATHS \(changed but not declared\): \["src\/extra\.ts"\]/);
    assert.match(observedSpawn?.prompt ?? "", /Scope expansion alone must NEVER cause FAILURE/i);
    assert.match(observedSpawn?.prompt ?? "", /REVIEW_VERDICT <n>:/);
    assert.equal(existsSync(observedSpawn?.cwd ?? root), false, "the semantic review scratch cwd must be removed after the spawn");
    assert.equal(codexArgs.includes("--skip-git-repo-check"), false, "a materialized repository must not need the non-repository bypass");
    assert.equal(codexArgs.includes("--sandbox"), false, "the explicit permission profile replaces legacy sandbox flags");
    assert.equal(codexArgs.includes("--add-dir"), false, "a review must not gain writable Git metadata roots");
    assert.ok(codexArgs.includes("network_proxy"), "review commands must stay behind the deny-by-default proxy");
    assert.ok(codexArgs.includes('default_permissions="rmd_review"'));
    assert.ok(codexArgs.includes('permissions.rmd_review.extends=":workspace"'));
    assert.ok(codexArgs.includes(
      `permissions.rmd_review.filesystem={":slash_tmp"="deny",":tmpdir"="write",${JSON.stringify(physicalDependencyRoot)}="read"}`,
    ));
    assert.ok(codexArgs.includes("permissions.rmd_review.network.enabled=true"));
    assert.equal(codexArgs.some((arg) => arg.includes("permissions.rmd_review.network.domains")), false,
      "reviews must not allow any external command destination");
    assert.equal(codexArgs.includes("sandbox_workspace_write.network_access=true"), false, "reviews do not gain network access");
    assert.equal(existsSync(codexTmpDir ?? root), false, "the private writable test scratch is reaped after review");
    assert.equal(sourceRepo.git("rev-parse", "HEAD"), headSha);
    assert.equal(sourceRepo.git("status", "--porcelain"), "");
  } finally {
    process.env.PATH = oldPath;
    sourceRepo.cleanup();
    rmSync(root, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

for (const requireSemanticReview of [false, true]) test(`W1-T3960: an abandoned reviewer writes the bound evidence to its ledger row (required=${requireSemanticReview})`, async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-codex-review-abandoned-"));
  const sourceRepo = gitRepo({ kind: "codex-review-abandoned-source", seedCommit: false });
  const binDir = mkdtempSync(join(tmpdir(), "rmd-codex-review-abandoned-gh-"));
  const oldPath = process.env.PATH;
  try {
    const sourceDir = sourceRepo.dir;
    mkdirSync(join(sourceDir, "src"), { recursive: true });
    const dependencyRoot = join(root, "dependencies");
    mkdirSync(dependencyRoot);
    symlinkSync(realpathSync(dependencyRoot), join(sourceDir, "node_modules"), "dir");
    writeFileSync(join(sourceDir, "src", "example.ts"), "export const fixed = true;\n", "utf8");
    sourceRepo.git("add", "src/example.ts");
    sourceRepo.git("commit", "-q", "-m", "fixture");
    const headSha = sourceRepo.git("rev-parse", "HEAD");
    const settingsFile = join(root, "settings.json");
    const ledgerPath = join(root, "ledger.ndjson");
    writeFileSync(settingsFile, "{}", "utf8");
    writeFileSync(
      join(binDir, "gh"),
      `#!/bin/sh
case "$1 $2" in
  "api "*)
    case "$*" in
      *"/statuses?"*) echo '[[]]' ;;
      *pulls/*) echo '{"number":3960,"html_url":"https://github.com/acme/remudero/pull/3960","updated_at":"t","body":"","head":{"ref":"b","sha":"${headSha}"}}' ;;
      *) echo '{}' ;;
    esac ;;
  "pr diff") printf '%s\n' 'diff --git a/src/example.ts b/src/example.ts' '+++ b/src/example.ts' '+export const fixed = true;' ;;
  *) exit 0 ;;
esac
`,
      { mode: 0o755 },
    );
    process.env.PATH = `${binDir}:${oldPath}`;

    let abandoned: Record<string, unknown> | undefined;
    const effects: string[] = [];
    const reviewerSpawnWorker = async (): Promise<WorkerResult> => {
      throw new WorkerAbandonedError({ elapsedMs: 7_201, boundMs: 7_200, lastState: "working", lastStateMs: 12_345 });
    };
    const result = await runReview({
      owner: "acme",
      repo: "remudero",
      prUrl: "https://github.com/acme/remudero/pull/3960",
      task: {
        id: "W1-T3960",
        files: ["src/example.ts"],
        acceptance: [{ claim: "the fixed source is present", proof: "grep: fixed in src/example.ts" }],
      },
      report: "fixed in src/example.ts",
      settingsFile,
      config: { claudeBin: "/unused", root } as never,
      log: (step: string, extra?: Record<string, unknown>) => {
        if (step === "review.reviewer.abandoned") abandoned = extra;
        if (step === "review.posted") effects.push("posted");
      },
      say: () => {},
      account: (worker: WorkerResult) => worker,
      spawnReviewer: true,
      requireSemanticReview,
      reviewerSpawnWorker,
      reviewerMount: { model: "gpt-5.5", effort: "high", maxTurns: 10, contextBudget: 120_000 },
      headCheckoutDir: sourceDir,
      ledgerPath,
      runId: "RUN-W1-T3960",
      disarm: () => "not-armed" as const,
      arm: () => { effects.push("arm"); return { armed: false, reason: "test" }; },
    } as never);

    assert.equal(result.reviewerOutcome, "spawn_error");
    if (requireSemanticReview) {
      assert.equal(result.verdictWithheld, "required-semantic-spawn_error");
      assert.deepEqual(effects, [], "an abandoned required reviewer cannot post the floor or arm merge");
    }
    assert.deepEqual(abandoned, {
      reason_class: "worker_abandoned",
      elapsed_ms: 7_201,
      bound_ms: 7_200,
      last_state: "working",
      last_state_ms: 12_345,
    });
  } finally {
    process.env.PATH = oldPath;
    sourceRepo.cleanup();
    rmSync(root, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
  }
});

test("W1-T2946 mutation: omitting the disposable review intent restores read-only reviewer argv", async () => {
  const rootRepo = gitRepo({ kind: "codex-review-intent-mutation", seedCommit: false });
  const root = rootRepo.dir;
  const workerHome = mkdtempSync(join(tmpdir(), "rmd-codex-review-intent-home-"));
  try {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    let codexArgs: string[] = [];
    stdin.on("finish", () => {
      stdout.write(`${JSON.stringify({ type: "thread.started", thread_id: "codex-review-missing-intent" })}\n`);
      stdout.write(`${JSON.stringify({ type: "turn.started" })}\n`);
      stdout.write(`${JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "done" } })}\n`);
      stdout.write(`${JSON.stringify({ type: "turn.completed", usage: {} })}\n`);
      stdout.end();
      queueMicrotask(() => proc.emit("exit", 0));
    });

    await spawnCodexWorker(
      {
        workerHome,
        cwd: root,
        prompt: "exercise reviewer argv without its explicit intent",
        settingsFile: join(process.cwd(), "settings", "worker.json"),
        tools: ["Read", "Grep", "Glob", "Bash"],
        containment: {
          spawn: (options) => {
            codexArgs = options.args;
            return { process: proc as never, pid: 29_461 };
          },
          teardown: () => {},
        },
      },
      { claudeBin: "/unused", root, workerProviders: { enabled: ["codex"], codexBin: "/bin/sh", codexModel: "gpt-6-luna" } },
    );

    assert.deepEqual(
      codexArgs.slice(codexArgs.indexOf("--sandbox"), codexArgs.indexOf("--sandbox") + 2),
      ["--sandbox", "read-only"],
      "deleting runReview's sandboxIntent would restore the old read-only reviewer argv",
    );
    assert.equal(codexArgs.includes("--add-dir"), false, "without the intent the private TMPDIR is not writable");
  } finally {
    rootRepo.cleanup();
    rmSync(root, { recursive: true, force: true });
    rmSync(workerHome, { recursive: true, force: true });
  }
});
