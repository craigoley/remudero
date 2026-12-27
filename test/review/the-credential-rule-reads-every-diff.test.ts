import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Plan, Task } from "#src/lib/plan.js";
import { runRiskJudge, type RiskJudgeChangeView, type RiskJudgeInput, type RiskJudgeOrchestratorDeps, type RiskJudgeVerdict } from "#src/lib/risk-judge.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { handedOffHeadRiskJudge } from "#test/helpers/run-task-test.js";

// Joined at run time, so that this file holds no credential-shaped value of its own.
const MADE_UP = "sk-ant-" + "fixture-value";
const confident: RiskJudgeVerdict = { verdict: "low", confidence: 0.95, reasons: ["the description matches the plan"] };

const view = (patch: string | undefined, path = "src/lib/settings.ts"): RiskJudgeChangeView =>
  ({ files: [{ path, additions: 2, deletions: 1, ...(patch === undefined ? {} : { patch }) }], truncated: false });
const adding = (value: string) => view(["@@ -10,2 +40,3 @@ export function f() {", " const a = 1;", "-const b = 2;", "+const b = 3;", `+const token = "${value}";`].join("\n"));

async function ruled(read: () => RiskJudgeChangeView | Promise<RiskJudgeChangeView>, over: { headSha?: string; verdict?: RiskJudgeVerdict } = {}) {
  const rows: Array<{ step: string; row: Record<string, unknown> }> = [];
  const told: string[] = [];
  let asked = 0;
  const input: RiskJudgeInput = { change: { description: "a routine change", files: ["src/lib/settings.ts"] }, gatesState: { ci: "pass" },
    planContext: { taskId: "W1-T999" }, prNumber: 24584, headSha: over.headSha ?? "a".repeat(40) };
  const deps: RiskJudgeOrchestratorDeps = {
    judge: async () => { asked++; return over.verdict ?? confident; },
    diffSource: { read, inputBudgetChars: () => 100_000 },
    wholeChange: read,
    escalate: (_verdict, action) => { told.push(action.reason); return "https://github.com/example/repo/issues/1"; },
    log: (step, row) => { rows.push({ step, row: row ?? {} }); },
  };
  const result = await runRiskJudge(input, deps, { judgeUnavailableAction: "proceed" });
  return { result, asked, told, rows, decision: rows.find((r) => r.step === "risk_judge.decision")!.row };
}

test("W1-T19380 criterion 1: a credential in an added line stops a change its description alone would let go", async () => {
  const { result, asked, decision } = await ruled(() => adding(MADE_UP));
  assert.equal(result.action.kind, "escalate");
  assert.equal(result.verdict.gateConsequence, "STOP");
  assert.equal(asked, 0, "no model is asked, so no confidence can decide it");
  assert.equal(decision.action, "escalate");
  assert.equal(decision.gate_consequence, "STOP");
  assert.equal(decision.evidence_tier, "credential-scan");
});

test("W1-T19380 criterion 2: the credential stop names the file and the line and never the value", async () => {
  const { told, rows } = await ruled(() => adding(MADE_UP));
  assert.match(told.join("\n"), /credential-shaped value at src\/lib\/settings\.ts:42;/);
  assert.ok(!JSON.stringify([told, rows]).includes(MADE_UP));
});

test("W1-T19380 criterion 3: a later head that still adds the value is stopped again", async () => {
  for (const headSha of ["b".repeat(40), "c".repeat(40)]) {
    const { decision } = await ruled(() => adding(MADE_UP), { headSha });
    assert.equal(decision.action, "escalate", headSha);
  }
  assert.equal((await ruled(() => adding("a plain word"), { headSha: "d".repeat(40) })).decision.action, "proceed", "once it is reworded the change goes on");
});

test("W1-T19380 criterion 5: a ruling counts the files whose added lines it could not read", async () => {
  const without = await ruled(() => view(undefined, "assets/big.json"));
  assert.equal(without.decision.credential_scan_unread_files, 1);
  assert.equal(without.decision.action, "proceed");
  const cut = await ruled(() => ({ ...adding("a plain word"), truncated: true }));
  assert.equal(cut.decision.credential_scan_cut, true);
  const failed = await ruled(() => { throw new Error("HTTP 502"); });
  assert.equal(failed.decision.credential_scan_unread, "HTTP 502");
});

test("W1-T19380 criterion 6: a credential on a removed or unchanged line stops nothing", async () => {
  const { decision } = await ruled(() => view(["@@ -10,2 +40,2 @@", ` const kept = "${MADE_UP}";`, `-const old = "${MADE_UP}";`, "+const old = readToken();"].join("\n")));
  assert.equal(decision.action, "proceed");
});

test("W1-T19380 criterion 7: a clean change is judged as before", async () => {
  const { result, asked, decision } = await ruled(() => adding("a plain word"));
  assert.equal(result.action.kind, "proceed");
  assert.equal(asked, 1);
  assert.equal(decision.evidence_tier, "description");
  assert.deepEqual(Object.keys(decision).filter((key) => key.startsWith("credential_scan")), []);
  assert.equal((await ruled(() => adding("a plain word"), { verdict: { ...confident, confidence: 0.4 } })).asked, 2, "an unsure ruling still reads the diff");
});

test("W1-T19380 criterion 8: the daemon stops a confident go-ahead whose diff adds a credential, on one read of the change", async () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-w1-t19380-"));
  const task = { id: "W1-T7092", title: "widen the cache key", type: "implement", files: ["src/a.ts"] } as unknown as Task;
  const plan: Plan = { tasks: [task], byId: new Map([[task.id, task]]) };
  const spawned: string[] = [];
  const told: string[] = [];
  let reads = 0;
  const judge = handedOffHeadRiskJudge("o", "r", { claudeBin: "/bin/true", root, installRoot: process.cwd() }, plan, join(root, "ledger.ndjson"), "SWEEP-19380", () => {},
    async (args) => {
      spawned.push(String(args.prompt));
      return { text: "RISK_VERDICT: low\nRISK_CONFIDENCE: 0.92\nRISK_REASON: narrow", costUsd: 0.01, numTurns: 1 } as unknown as WorkerResult;
    },
    (escalation) => { told.push(escalation.detail); return "https://github.com/o/r/issues/2"; },
    () => { reads++; return adding(MADE_UP); });
  const judgment = await judge({ prNumber: 7, prUrl: "https://github.com/o/r/pull/7", taskId: task.id, reviewState: "success", checksState: "green",
    unmetCriteria: [], priorStrikes: 0, lastActivityAt: "2026-12-27T00:00:00Z", headSha: "abc", autoMergeArmed: false } as never);
  assert.equal(judgment.action, "escalate");
  assert.deepEqual([spawned.length, reads], [0, 1]);
  assert.match(told.join("\n"), /src\/lib\/settings\.ts:42/);
});

test("W1-T19380 criterion 8: every caller that gives the judge a diff gives it the whole change too", () => {
  const callers = ["src/run-task.ts", "src/cli/commands/run-task-verb.ts"].map((file) => readFileSync(join(REPO_ROOT, file), "utf8"));
  const count = (text: string, key: RegExp) => [...text.matchAll(key)].length;
  const gives = callers.map((text) => [count(text, /^\s+diffSource: \{$/gm), count(text, /^\s+wholeChange: /gm)]);
  assert.deepEqual(gives, [[1, 1], [1, 1]]);
});
