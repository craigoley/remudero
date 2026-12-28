import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseSync, type CallExpression, type Expression } from "@swc/core";
import { readLedgerLines } from "#src/lib/status.js";
import { DEFAULT_SWEEP_POLICY, runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { openPrListReadStart } from "#src/lib/tick-read-worker.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

// @source-text-subject: executable caller wiring is the subject; legacy comments must not count as callers.
// @census-reads: src/run-task.ts src/cli/commands/sweep.ts
const CLI = "src/cli/commands/sweep.ts";
const RUN_TASK = "src/run-task.ts";
const START = "listReadStartedAtMs";

function sweepCalls(source: string): Array<{ call: CallExpression; owner: string }> {
  const calls: Array<{ call: CallExpression; owner: string }> = [];
  function visit(node: unknown, owner = ""): void {
    if (!node || typeof node !== "object") return;
    const syntax = node as CallExpression | { type: "FunctionDeclaration"; identifier?: { value: string } };
    if (syntax.type === "FunctionDeclaration") owner = syntax.identifier?.value ?? owner;
    if (syntax.type === "CallExpression" && syntax.callee.type === "Identifier" && syntax.callee.value === "runSweep") {
      calls.push({ call: syntax, owner });
    }
    for (const child of Object.values(node)) visit(child, owner);
  }
  // Parsing strips comments from the tree and keeps string lookalikes distinct from executable calls.
  visit(parseSync(source, { syntax: "typescript", comments: false }));
  return calls;
}

function isName(expression: unknown, value: string): boolean {
  const node = expression as { type?: string; value?: string } | undefined;
  return node?.type === "Identifier" && node.value === value;
}

function forwardsStart(expression: Expression | undefined, allowUnknown: boolean): boolean {
  if (expression?.type === "ParenthesisExpression") return forwardsStart(expression.expression, allowUnknown);
  if (expression?.type === "CallExpression" && isName(expression.callee, "withFullSweepRepairAdmission")) {
    return forwardsStart(expression.arguments[0]?.expression, allowUnknown);
  }
  if (expression?.type !== "ObjectExpression") return false;
  return expression.properties.some((property) => {
    if (property.type === "Identifier") return property.value === START;
    if (property.type === "KeyValueProperty") return isName(property.key, START) && isName(property.value, START);
    if (property.type !== "SpreadElement" || !allowUnknown) return false;
    let spread = property.arguments;
    if (spread.type === "ParenthesisExpression") spread = spread.expression;
    if (spread.type !== "ConditionalExpression" || spread.test.type !== "BinaryExpression") return false;
    // The daemon deliberately omits the key when a served tick read has no before_open_pr_list stage.
    return spread.test.operator === "!==" && isName(spread.test.left, START) && isName(spread.test.right, "undefined") &&
      forwardsStart(spread.consequent, false) && spread.alternate.type === "ObjectExpression" && spread.alternate.properties.length === 0;
  });
}

function assertCallerWiring(runTask: string, cli: string): void {
  assert.equal(sweepCalls(runTask).length, 0, `${RUN_TASK} must delegate executable sweeps to ${CLI}`);
  const calls = sweepCalls(cli);
  assert.ok(calls.length >= 2, "positive control: the one-shot and daemon callers were found");
  for (const { call, owner } of calls) {
    assert.ok(forwardsStart(call.arguments[1]?.expression, owner === "buildSweepHook"),
      `${CLI}: runSweep in ${owner} must forward ${START} in its deps argument`);
  }
}

test("W1-T16955 criterion 1: every executable runSweep caller supplies its list read start", () => {
  const runTask = readFileSync(join(REPO_ROOT, RUN_TASK), "utf8");
  const cli = readFileSync(join(REPO_ROOT, CLI), "utf8");
  assertCallerWiring(runTask, cli);

  const landmarks = '\n/* runSweep([], {}); */\n// runSweep([], {});\nconst text = "runSweep([], {})";';
  assertCallerWiring(runTask + landmarks, cli + landmarks);
  assert.throws(() => assertCallerWiring(runTask + "\nrunSweep([], {});", cli), /must delegate/);
  for (const deps of ["{}", "{ note: 'listReadStartedAtMs' }", "{ nested: { listReadStartedAtMs } }",
    "{ listReadStartedAtMs: undefined }"]) {
    assert.throws(() => assertCallerWiring("", `${cli}\nrunSweep([], ${deps});`), /must forward/);
  }
  for (const { call } of sweepCalls(cli)) {
    // Remove each real caller's forwarding independently: neither can borrow a key from the other call.
    const bytes = Buffer.from(cli);
    const deps = call.arguments[1].expression;
    assert.ok("span" in deps);
    const start = deps.span.start - 1;
    const end = deps.span.end - 1;
    const removed = Buffer.concat([bytes.subarray(0, start), Buffer.from("{}"), bytes.subarray(end)]).toString();
    assert.throws(() => assertCallerWiring("", removed), /must forward/);
  }
});

const NOW = Date.UTC(2026, 11, 28, 12);

async function disposition(t: TestContext, timing: Partial<SweepDeps>): Promise<Record<string, unknown>> {
  const pr: OpenPrView = {
    prNumber: 10001, prUrl: "https://github.com/o/r/pull/10001", taskId: "W1-T10001", headSha: "head-10001",
    reviewState: "success", checksState: "green", unmetCriteria: [], priorStrikes: 0, autoMergeArmed: false,
    createdAt: new Date(NOW - 1_800_000).toISOString(), lastActivityAt: new Date(NOW - 300_000).toISOString(),
  };
  const { path } = writeLedger([{ ts: new Date(NOW - 600_000).toISOString(), run_id: "REVIEW-10001", task_id: pr.taskId,
    step: "review.posted", pr_url: pr.prUrl, head_sha: pr.headSha, capped: false, plan_only: false }], { scope: t });
  await runSweep([pr], {
    ledgerPath: path, runId: "DAEMON-T16955", now: () => NOW,
    arm: () => "armed", close: () => {}, dispatchFix: () => {}, escalate: () => {}, postReview: () => {},
    readLiveStateAtAct: () => ({ ok: true, state: "OPEN", headSha: pr.headSha }),
    readLedgerUnion: () => ({ complete: false, lines: [] }),
    ...timing,
  }, DEFAULT_SWEEP_POLICY);
  const row = readLedgerLines(path).find((line) => line.step === "sweep.disposed" && line.pr_number === pr.prNumber);
  assert.ok(row, "the real sweep wrote a disposition row");
  return row;
}

test("W1-T16955 criterion 2: an unknown list read start leaves list_age_ms null", async (t) => {
  const published = NOW - 90_000;
  assert.equal(openPrListReadStart(published, {}), undefined, "the daemon's unstamped tick read is the allowed exception");
  const row = await disposition(t, { snapshotPublishedAtMs: published });
  assert.equal(row.snapshot_age_ms, 90_000, "a known publish time does not invent the list's read start");
  assert.equal(row.list_age_ms, null);
});

test("W1-T16955 criterion 3: a known list read start still writes a numeric list_age_ms", async (t) => {
  const start = openPrListReadStart(NOW - 150_000, { before_open_pr_list: 30_000 });
  assert.equal(start, NOW - 120_000);
  const row = await disposition(t, { listReadStartedAtMs: start, snapshotPublishedAtMs: NOW - 90_000 });
  assert.equal(typeof row.list_age_ms, "number");
  assert.equal(row.list_age_ms, 120_000);
  assert.equal(row.snapshot_age_ms, 90_000);
});
