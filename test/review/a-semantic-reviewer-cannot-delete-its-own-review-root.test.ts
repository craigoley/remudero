/**
 * W1-T14946: a semantic reviewer's Bash call deleted the review root under it, and the review could only say its checkout
 * was unreadable. A missing checkout at the integrity check is now `review.reviewer.checkout_removed`, its own phase,
 * naming the reviewer's last command call (tool, kind, digest, cwd); and every worker.tool_lineage row for a reviewer
 * Bash call carries a digest of the command and the directory it ran in. The command text is still never recorded.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitRepo } from "#test/helpers/git-repo.js";
import { runReview } from "#test/helpers/run-task-test.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { shadowJudgeSampled } from "#src/lib/shadow-judge.js";
import { reviewDecisionDigest } from "#src/lib/review.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";
import {
  assertReviewerSnapshotIntegrity,
  assertShadowSnapshotIntegrity,
  ReviewerSnapshotError,
  reviewerSnapshotErrorRow,
  reviewerSnapshotErrorStep,
} from "#src/cli/commands/review.js";
import {
  createWorkerToolLineage, type ReviewerCommandCall, type WorkerToolReceipt,
} from "#src/lib/worker-tool-lineage.js";

const HOST = { GIT_UNTRACKED_FILES_ALL: "--untracked-files=all" };
const digestOf = (text: string) => createHash("sha256").update(text).digest("hex");

/** Drives a reviewer's lineage over `events`, returning its receipts and the last command call its observer was told of. */
function drive(provider: "claude" | "codex", events: unknown[], cwd: string, reviewer = true) {
  const receipts: WorkerToolReceipt[] = [];
  const last: { call?: ReviewerCommandCall } = {};
  const lineage = createWorkerToolLineage({ provider, runId: "run-14946", taskId: "W1-T14946",
    sink: (receipt) => { receipts.push(receipt); },
    ...(reviewer ? { reviewer: { recordedProofCommands: [], cwd, onCommand: (call: ReviewerCommandCall) => { last.call = call; } } } : {}) });
  for (const event of events) lineage.observe(event);
  lineage.finish("stream-ended");
  return { receipts, last };
}

const claudeBash = (id: string, command: string) => ({ type: "assistant", message: { id: `m-${id}`, content: [
  { type: "tool_use", id, name: "Bash", input: { command } }] } });
const claudeResult = (id: string) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] } });

test("W1-T14946 criterion 1: a reviewer command that deletes its review root cannot remove the checkout", async () => {
  const repo = gitRepo({ kind: "w1-t14946" });
  try {
    const head = repo.git("rev-parse", "HEAD");
    const root = dirname(repo.dir);
    const command = `rm -rf ${root}`;
    // The reviewer's Bash call as the provider streams it, then the root is gone when the spawn returns.
    const { last } = drive("claude", [claudeBash("u1", "git status"), claudeResult("u1"), claudeBash("u2", command)], repo.dir);
    rmSync(repo.dir, { recursive: true, force: true });
    assert.equal(existsSync(repo.dir), false);

    const rows: { step: string; fields: Record<string, unknown> }[] = [];
    const log = (step: string, fields: Record<string, unknown>) => { rows.push({ step, fields }); };
    await assert.rejects(assertShadowSnapshotIntegrity(HOST, repo.dir, head, log, { lastCall: last.call }),
      (e: unknown) => e instanceof ReviewerSnapshotError && e.phase === "checkout_removed" && e.reason === "checkout-removed");

    assert.deepEqual(rows.map((row) => row.step), ["review.reviewer.checkout_removed"], "its own step, not integrity_error");
    const fields = rows[0]!.fields;
    assert.equal(fields.reason, "checkout-removed");
    assert.equal(fields.checkout_path, repo.dir);
    assert.deepEqual(fields.last_tool_call, { tool: "Bash", command_kind: "read", command_digest: digestOf(command), cwd: repo.dir },
      "the row names the last tool call and its cwd");
    assert.ok(!("git_command" in fields), "a removed checkout is not an unreadable one");
    assert.ok(!JSON.stringify(fields).includes("rm -rf"), "the command text is never recorded");

    // The primary reviewer's own check names it the same way, and a reviewer that made no call says so.
    const primary = await assertReviewerSnapshotIntegrity(HOST, repo.dir, head, { lastCall: undefined }).catch((e: unknown) => e);
    assert.ok(primary instanceof ReviewerSnapshotError);
    assert.equal(reviewerSnapshotErrorStep(primary), "review.reviewer.checkout_removed");
    assert.equal(reviewerSnapshotErrorRow(primary).last_tool_call, null);
  } finally {
    repo.cleanup();
  }
});

test("W1-T14946 criterion 2: reviewer lineage rows carry a command digest and cwd", () => {
  const cwd = "/reviewer/snapshot";
  const claudeStream = [claudeBash("u1", "node --test test/a.test.ts"), claudeResult("u1"), claudeBash("u2", "ls -la")];
  const claude = drive("claude", claudeStream, cwd);
  const bash = claude.receipts.filter((r) => r.tool === "Bash");
  assert.deepEqual(bash.map((r) => r.state), ["attempt", "joined", "attempt", "unfinished"]);
  for (const r of bash) assert.equal(r.cwd, cwd, `${r.state} row carries the cwd`);
  assert.deepEqual(bash.map((r) => r.commandDigest),
    [digestOf("node --test test/a.test.ts"), digestOf("node --test test/a.test.ts"), digestOf("ls -la"), digestOf("ls -la")]);
  assert.ok(!JSON.stringify(claude.receipts).includes("ls -la"), "the command text is never recorded");
  assert.deepEqual(claude.last.call, { tool: "Bash", commandKind: "read", commandDigest: digestOf("ls -la"), cwd });

  const plain = drive("claude", claudeStream, cwd, false);
  assert.ok(plain.receipts.every((r) => !("commandDigest" in r) && !("cwd" in r)), "a run that is not a reviewer carries neither");

  const codexStream = [
    { type: "turn.started" },
    { type: "item.started", item: { id: "i1", type: "command_execution", status: "in_progress", command: "/bin/bash -lc 'ls'", cwd: "/elsewhere" } },
    { type: "item.completed", item: { id: "i1", type: "command_execution", status: "completed", exit_code: 0, command: "/bin/bash -lc 'ls'" } },
    { type: "item.started", item: { id: "i2", type: "command_execution", status: "in_progress", command: ["sed", "-n", "1p", "a.ts"] } },
    { type: "turn.completed" },
  ];
  const codex = drive("codex", codexStream, cwd);
  const commands = codex.receipts.filter((r) => r.tool === "command_execution");
  assert.deepEqual(commands.map((r) => r.state), ["attempt", "joined", "attempt", "unfinished"]);
  assert.deepEqual(commands.map((r) => r.cwd), ["/elsewhere", "/elsewhere", cwd, cwd], "a call's own cwd wins; else the reviewer's");
  assert.deepEqual(commands.map((r) => r.commandDigest),
    [digestOf("/bin/bash -lc 'ls'"), digestOf("/bin/bash -lc 'ls'"), digestOf("sed -n 1p a.ts"), digestOf("sed -n 1p a.ts")]);
});

test("W1-T14946 criterion 3: a reviewer test run writing its TMPDIR still passes", async () => {
  const repo = gitRepo({ kind: "w1-t14946-tmpdir" });
  const scratch = mkdtempSync(join(tmpdir(), "rmd-w1-t14946-"));
  try {
    const head = repo.git("rev-parse", "HEAD");
    const command = "node --test --import tsx test/a.test.ts";
    const { last, receipts } = drive("claude", [claudeBash("u1", command), claudeResult("u1")], repo.dir);
    // The test run writes only its TMPDIR, outside the checkout.
    writeFileSync(join(scratch, "out.json"), "{}\n");
    assert.equal(readFileSync(join(scratch, "out.json"), "utf8"), "{}\n");
    assert.equal(last.call?.commandKind, "test-run");
    assert.ok(receipts.some((r) => r.state === "joined" && r.commandKind === "test-run"));
    await assert.doesNotReject(assertReviewerSnapshotIntegrity(HOST, repo.dir, head, { lastCall: last.call }),
      "an exact, clean checkout still passes beside the reviewer's TMPDIR writes");
    await assert.doesNotReject(assertShadowSnapshotIntegrity(HOST, repo.dir, head, () => assert.fail("no row for a passing check"),
      { lastCall: last.call }));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    repo.cleanup();
  }
});

// The production shadow: runReview's sampled second reviewer. Its spawn must carry its own command observer, and a
// shadow that removes its checkout is named by the SHADOW's last call, never the primary reviewer's.
test("W1-T14946 criterion 1: a reviewer command that deletes its review root cannot remove the checkout, and a sampled shadow is named by its own call", async () => {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t14946-shadow-`));
  const sourceDir = join(root, "source"), binDir = join(root, "bin");
  mkdirSync(join(sourceDir, "src"), { recursive: true });
  mkdirSync(binDir);
  mkdirSync(join(root, ".remudero"), { recursive: true });
  copyFileSync(join(import.meta.dirname, "..", "..", ".remudero", "mounts.yaml"), join(root, ".remudero", "mounts.yaml"));
  const git = (...args: string[]) => execFileSync("git", ["-C", sourceDir, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", sourceDir]);
  git("config", "user.name", "RMD Test");
  git("config", "user.email", "rmd-test@example.invalid");
  writeFileSync(join(sourceDir, "src", "example.ts"), "export const fixed = true;\n");
  git("add", "src/example.ts");
  git("commit", "-q", "-m", "fixture");
  const headSha = git("rev-parse", "HEAD");
  const settingsFile = join(root, "settings.json");
  writeFileSync(settingsFile, "{}\n");
  writeFileSync(join(binDir, "gh"), `#!/bin/sh
case "$1 $2" in
  "api "*) case "$*" in
    *"/statuses?"*) echo '[[]]' ;;
    *pulls/*) echo '{"number":2868,"html_url":"https://github.com/acme/remudero/pull/2868","updated_at":"t","body":"fixed","state":"open","head":{"ref":"b","sha":"${headSha}"}}' ;;
    *) echo '{}' ;;
  esac ;;
  "pr diff") printf '%s\\n' 'diff --git a/src/example.ts b/src/example.ts' '+export const fixed = true;' ;;
  *) exit 0 ;;
esac
`, { mode: 0o755 });
  const prUrl = "https://github.com/acme/remudero/pull/2868";
  const diff = "diff --git a/src/example.ts b/src/example.ts\n+export const fixed = true;\n";
  const acceptance = [{ claim: "the fixed source is present", proof: "grep: fixed in src/example.ts" }];
  let report: string | undefined;
  for (let i = 0; i < 1000 && report === undefined; i += 1) {
    const candidate = `the fixed source is present (${i})`;
    const digest = reviewDecisionDigest({ headSha, diff, report: candidate, body: candidate, acceptance, declaredFiles: ["src/example.ts"] });
    if (shadowJudgeSampled(`review:${prUrl}:${headSha}:${digest}`)) report = candidate;
  }
  assert.ok(report, "a sampled review decision exists");
  const result = (text: string): WorkerResult => ({ sessionId: "reviewer", costUsd: 0, numTurns: 1, text, blocks: [], stderr: "",
    subtype: "success", isError: false, apiError: false, permissionDenials: [], childEnvKeys: [], model: "claude-sonnet-5",
    effort: "high", tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false, provider: "claude" });
  const logs: { step: string; extra: Record<string, unknown> }[] = [];
  const calls: SpawnWorkerArgs[] = [];
  const primaryCall: ReviewerCommandCall = { tool: "Bash", commandKind: "read", commandDigest: digestOf("git status") };
  const shadowCall: ReviewerCommandCall = { tool: "Bash", commandKind: "other", commandDigest: digestOf("rm -rf ."), cwd: "/shadow" };
  const oldPath = process.env.PATH;
  process.env.PATH = `${binDir}:${oldPath}`;
  try {
    await runReview({
      owner: "acme", repo: "remudero", prUrl,
      task: { id: "W1-T2868", files: ["src/example.ts"], acceptance },
      report, settingsFile, config: { claudeBin: "/unused", root } as never,
      log: (step: string, extra: Record<string, unknown> = {}) => logs.push({ step, extra }),
      say: () => {}, account: (worker: WorkerResult) => worker, spawnReviewer: true,
      reviewerSpawnWorker: (async (args: SpawnWorkerArgs) => {
        calls.push(args);
        if (calls.length === 1) args.reviewer?.onCommand?.(primaryCall);
        else {
          args.reviewer?.onCommand?.(shadowCall);
          rmSync(args.cwd!, { recursive: true, force: true });
        }
        return result("REVIEW_VERDICT 1: PASS");
      }) as never,
      reviewerMount: { model: "sonnet", effort: "high", maxTurns: 10, contextBudget: 120_000 },
      headCheckoutDir: sourceDir, ledgerPath: join(root, "ledger.ndjson"), runId: "RUN-W1-T14946-shadow",
      disarm: () => "not-armed" as const, arm: () => ({ armed: false, reason: "test" }),
    } as never);
  } finally {
    process.env.PATH = oldPath;
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(calls.length, 2, "the sampled path spawned one shadow reviewer");
  assert.ok(calls[1]!.reviewer, "the shadow spawn carries reviewer lineage metadata, so its rows get a digest and cwd");
  const removed = logs.filter((row) => row.step === "review.reviewer.checkout_removed");
  assert.ok(removed.length >= 1, "the shadow's removed checkout is its own row");
  assert.deepEqual(removed[0]!.extra.last_tool_call,
    { tool: "Bash", command_kind: "other", command_digest: digestOf("rm -rf ."), cwd: "/shadow" },
    "the row names the shadow's own last call, not the primary reviewer's");
});
