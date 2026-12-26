import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { parse, stringify } from "yaml";

import type { TaskFileInput } from "#src/lib/feedback-landing.js";
import { PARKED_PR_REMEDY_STEP, type ParkedPrHost } from "#src/lib/parked-pr-remedy.js";
import { runSweep, type OpenPrView, type SweepDeps } from "#src/lib/sweep.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

const TASK = "W1-T900563", HELD = "W1-T900564";
const HEAD = "f15563a".padEnd(40, "0");
const URL = "https://github.com/fixture/remudero/pull/15563";
const QUESTION = "which behavior should the rebuild keep?";
const ACCEPTANCE = [{ claim: "the selected behavior holds", proof: "unit test: selected behavior" }];
type Row = Record<string, unknown>;

async function rebuild(t: TestContext, filingState: "OPEN" | "CLOSED" | "MERGED") {
  const root = ownedFixtureDir(t, "closed-pr-rebuild").dir;
  const now = Date.now();
  const stamp = (offset: number) => new Date(now + offset).toISOString();
  const round = { task_id: TASK, head_sha: HEAD, run_id: "design-round", round_id: "design-round:1", repair_pr_url: URL,
    host: "fixture-host", actor_pid: 777 };
  const rows: Row[] = [
    { ...round, step: "fix.dispatch", ts: stamp(-60_000), mode: "reviewer-unmet" },
    { ...round, step: "fix.needs_design", ts: stamp(-50_000), contract_revision: "contract-A", reason: QUESTION,
      covers_criteria: [ACCEPTANCE[0]!.claim], covers_checks: [] },
    { ...round, step: "fix.done", ts: stamp(-40_000), fix_outcome: "NEEDS_DESIGN" },
  ];
  const files: TaskFileInput[] = [];
  const reads: { state: string; fresh: true | undefined }[] = [];
  let filingRead: typeof reads[number] | undefined;
  const calls: string[] = [];
  let filing = false;
  const host: ParkedPrHost = {
    readTaskShard: async () => ({ outcome: "read", target: { owner: "fixture", repo: "remudero", checkoutDir: root },
      shard: { relPath: `plan/tasks.d/${TASK}-fixture.yaml`, text: stringify([{
        id: TASK, title: "Selected behavior", repo: "remudero", files: ["src/behavior.ts"], type: "implement",
        risk: "high", verify: "auto", status: "queued", attempts: 0, depends_on: [], acceptance: ACCEPTANCE,
        design: "NO-INVARIANTS: this fixture declares none.", rationale: "WHY: the selected behavior is needed.",
      }]) } }),
    // A human can close the source while the reservation is awaited, after the head guard read it as open.
    reserveTaskId: async () => { filing = true; return HELD; },
    landTaskFiles: async landed => {
      filingRead = reads.at(-1);
      files.push(...landed);
      return { staged: landed.map(f => f.relPath) };
    },
    closePr: async () => { calls.push("close"); },
  };
  const pr: OpenPrView = {
    prNumber: 15563, prUrl: URL, headSha: HEAD, taskId: TASK, body: `Remudero-Task: ${TASK}`,
    checksState: "green", reviewState: "failure", autoMergeArmed: false, priorStrikes: 1, lastActivityAt: stamp(-60_000),
    unmetCriteria: [{ ...ACCEPTANCE[0]!, met: false, reason: "a design answer is needed", proof_exec: "executed_fail" }],
  };
  const deps: SweepDeps = {
    ledgerPath: join(root, "ledger.ndjson"), runId: "held-rebuild", now: () => now,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push(row); },
    parkedPr: host, readTaskContractRevision: () => "contract-A",
    readMainTip: async () => HEAD, behindMainByPr: new Map([[pr.prNumber, 0]]),
    readLiveState: (_pr, fresh) => {
      const state = filing ? filingState : "OPEN";
      reads.push({ state, fresh });
      return { ok: true, state, headSha: HEAD };
    },
    arm: () => { calls.push("arm"); }, close: () => { calls.push("unexpected close"); },
    escalate: () => { calls.push("escalate"); }, dispatchFix: () => { calls.push("fix"); },
    claimFixAdmission: () => ({ admitted: true }),
  };
  await runSweep([pr], deps);
  assert.equal(files.length, 1, `the sweep files the rebuild: ${JSON.stringify(rows.slice(3))}`);
  assert.deepEqual(calls, ["close"], "the rebuild retains the remedy and opens no issue or fix round");
  const held = parse(files[0]!.content)[0];
  assert.equal(held.id, HELD);
  assert.deepEqual(held.acceptance, ACCEPTANCE);
  assert.match(held.rationale, /WHY: the selected behavior is needed/);
  assert.match(held.rationale, /REBUILD of W1-T900563/);
  const row = rows.find(r => r.step === PARKED_PR_REMEDY_STEP && r.outcome === "taken" && r.held_task_id === HELD);
  assert.ok(row, "the filing row names the held task");
  return { held, row, filingRead };
}

test("a held rebuild of a pull request closed unmerged carries no needs_input question", async t => {
  const { held } = await rebuild(t, "CLOSED");
  assert.equal(held.needs_input, undefined);
});

test("a held rebuild of an open pull request keeps the question its parked state asked", async t => {
  const { held, row, filingRead } = await rebuild(t, "OPEN");
  assert.equal(held.needs_input.source_pr, URL);
  assert.match(held.needs_input.question, /which behavior should the rebuild keep\?/);
  assert.ok(Number.isFinite(Date.parse(held.needs_input.asked_at)));
  assert.equal(held.needs_input.question, `Pull request ${URL} (task ${TASK}) cannot merge without your input. ` +
    `"${ACCEPTANCE[0]!.claim}". What it needs: ${row.text}`);
  assert.deepEqual(filingRead, { state: "OPEN", fresh: true }, "the question uses a fresh filing-time read");
});

test("a rebuild filed from a closed pull request ledgers that closure on its filing row", async t => {
  const { row } = await rebuild(t, "CLOSED");
  assert.equal(row.source_pr_state, "CLOSED");
  assert.equal(row.needs_input_dropped, true);
  assert.match(String(row.reason), /closed unmerged before filing/);
});

test("a held rebuild carries needs_input only for an open source pull request", async t => {
  for (const state of ["OPEN", "CLOSED", "MERGED"] as const) {
    const { held, filingRead } = await rebuild(t, state);
    assert.deepEqual(filingRead, { state, fresh: true });
    assert.equal(held.needs_input?.source_pr, state === "OPEN" ? URL : undefined);
  }
});
