/**
 * W1-T14946: a semantic reviewer's Bash call deleted the review root under it, and the review could only say its checkout
 * was unreadable. A missing checkout at the integrity check is now `review.reviewer.checkout_removed`, its own phase,
 * naming the reviewer's last command call (tool, kind, digest, cwd); and every worker.tool_lineage row for a reviewer
 * Bash call carries a digest of the command and the directory it ran in. The command text is still never recorded.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gitRepo } from "#test/helpers/git-repo.js";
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
