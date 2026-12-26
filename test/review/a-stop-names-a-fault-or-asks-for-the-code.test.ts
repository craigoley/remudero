/**
 * W1-T19178 — the risk judge stopped pull requests because it had not been shown something (13 of 22 stops in two weeks). These
 * drive the real orchestrator, parser and prompt; only the judge's words and GitHub are faked.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { pullRequestHeadFiles } from "#src/lib/pull-request-head-files.js";
import { buildRiskJudgePrompt, parseRiskJudgeResponse, realRiskJudge, runRiskJudge, type RiskJudgeInput, type RiskJudgeOrchestratorDeps } from "#src/lib/risk-judge.js";
import type { SpawnWorkerArgs, WorkerResult } from "#src/lib/worker.js";

type Row = Record<string, unknown>;
const LINE = "  if (paid) return refund(order);";
const FILES: Record<string, string> = { "src/pay.ts": `export function pay() {\n${LINE}\n}\n`, "src/other.ts": "export const other = 1;\n" };
const VIEW = { truncated: false, files: [
  { path: "src/pay.ts", additions: 1, deletions: 0, patch: `@@ -1 +1,2 @@\n+${LINE}`, status: "modified" },
  { path: "src/big.ts", additions: 900, deletions: 0, status: "modified" },
  { path: "src/gone.ts", additions: 0, deletions: 9, status: "removed" },
] };
const INPUT: RiskJudgeInput = { change: { description: "a change" }, gatesState: {}, planContext: {}, prNumber: 7, headSha: "d4".repeat(20) } as unknown as RiskJudgeInput;
const say = (verdict: "low" | "high", extra = "", confidence = 0.9): string => `RISK_VERDICT: ${verdict}\nRISK_CONFIDENCE: ${confidence}\nRISK_REASON: said so\n${extra}`;
const FAULT = `RISK_FAULT: ${JSON.stringify({ path: "src/pay.ts", line: LINE, breaks: "a paid order is refunded" })}`;
const needs = (...asks: Row[]): string => `RISK_NEEDS: ${JSON.stringify(asks)}`;

/** One judgement: `replies` answer the judge's spawns in turn, the description look first. */
async function judged(replies: Array<string | Error>, over: Partial<RiskJudgeOrchestratorDeps> = {}) {
  const prompts: string[] = [];
  const rows: Array<Row & { step: string }> = [];
  let ruledOn: string | undefined;
  const result = await runRiskJudge(INPUT, {
    judge: realRiskJudge({ mount: { model: "haiku", effort: "low", maxTurns: 1, contextBudget: 60_000 } as never, cwd: "/", settingsFile: "s", maxAttempts: 1, onRuled: (prompt) => { ruledOn = prompt; },
      spawn: (async (args: SpawnWorkerArgs) => {
        prompts.push(args.prompt);
        const reply = replies.shift();
        if (reply instanceof Error) throw reply;
        assert.ok(reply !== undefined, "the judge was asked once too often");
        return { text: reply } as unknown as WorkerResult;
      }) as never }),
    escalate: () => "issue", log: (step, extra) => rows.push({ step, ...extra }),
    diffSource: { read: () => VIEW, inputBudgetChars: (chars) => 180_000 - chars },
    headFiles: async (paths) => new Map(paths.flatMap((p) => (FILES[p] === undefined ? [] : [[p, FILES[p]!] as const]))),
    captureInput: () => (ruledOn === undefined ? undefined : `digest-of-prompt-${prompts.indexOf(ruledOn) + 1}`), ...over,
  });
  return { action: result.action.kind, prompts, rows, decision: rows.find((row) => row.step === "risk_judge.decision")! };
}

test("W1-T19178 criterion 1: a stop that names a fault the head holds stands at once and says where", async () => {
  const f = await judged([say("high"), say("high", FAULT)]);
  assert.equal(f.action, "escalate");
  assert.equal(f.prompts.length, 2, "nothing more is asked");
  assert.deepEqual([f.decision.fault_named, f.decision.evidence_rounds, f.decision.input_digest], [true, 0, "digest-of-prompt-2"]);
  assert.equal((f.decision.reasons as string[])[0], "src/pay.ts:2 — a paid order is refunded");
});

test("W1-T19178 criterion 1: a short line, or one the head holds twice, is a fault too and every place is told", async () => {
  const source = "if (a) {\n  return;\n}\nif (b) {\n  return;\n}\n";
  const fault = `RISK_FAULT: ${JSON.stringify({ path: "src/pay.ts", line: "return;", breaks: "the order is dropped" })}`;
  const f = await judged([say("high"), say("high", fault)], { headFiles: async () => new Map([["src/pay.ts", source]]) });
  assert.deepEqual([f.action, f.prompts.length, f.decision.fault_named], ["escalate", 2, true]);
  assert.equal((f.decision.reasons as string[])[0], "src/pay.ts:2, 5 — the order is dropped");
});

test("W1-T19178 criterion 2: a judge that lacks code gets what it asks for and rules again", async () => {
  const f = await judged([say("high"), say("high", needs({ path: "src/other.ts" }, { path: "src/none.ts", find: "x" })), say("low")]);
  assert.equal(f.action, "proceed");
  assert.match(f.prompts[2]!, /MORE OF THE CODE AT THIS HEAD[\s\S]*src\/other\.ts, whole\nexport const other = 1;[\s\S]*src\/none\.ts around "x"\nThe tree holds no such file/);
  assert.deepEqual([f.decision.fault_named, f.decision.evidence_rounds, f.decision.evidence_supplied], [false, 1, ["src/other.ts", "src/none.ts around x"]]);
  assert.equal(f.decision.input_digest, "digest-of-prompt-3", "the ruling that a second look changed is kept too");
});

test("W1-T19178 criterion 3: with the code it asked for and still no fault named the stop stands", async () => {
  const f = await judged([say("high"), say("high", needs({ path: "src/other.ts" })), say("high", needs({ path: "src/other.ts" }))]);
  assert.equal(f.action, "escalate");
  assert.equal(f.rows.filter((row) => row.step === "risk_judge.escalated").length, 1);
  assert.deepEqual([f.decision.fault_named, f.decision.evidence_rounds], [false, 1], "code it has seen is not shown again for another try");

  const twice = await judged([say("high"), say("high"), say("high", needs({ path: "src/other.ts" })), say("high", needs({ path: "src/pay.ts" }))]);
  assert.deepEqual([twice.action, twice.decision.evidence_rounds], ["escalate", 2]);
  assert.match(twice.prompts[2]!, /### src\/big\.ts\nThe tree holds no such file/, "without a request it is shown the changed files the diff left out");
  assert.doesNotMatch(twice.prompts[2]!, /### src\/gone\.ts\n/);
});

test("W1-T19178 criterion 4: a fault on a line the head does not hold is no fault", async () => {
  const f = await judged([say("high"), say("high", FAULT.replace("refund(order)", "nothing(order)")), say("high", FAULT)]);
  assert.deepEqual([f.action, f.decision.fault_named, f.decision.evidence_rounds], ["escalate", true, 1]);
});

test("W1-T19178 criterion 5: a read or a look that fails lifts no stop", async () => {
  const unread = await judged([say("high"), say("high", needs({ path: "src/other.ts" }))], { headFiles: async () => { throw new Error("GitHub is down"); } });
  assert.deepEqual([unread.action, unread.decision.evidence_unread], ["escalate", "GitHub is down"]);
  const unasked = await judged([say("high"), say("high", needs({ path: "src/other.ts" })), new Error("no capacity")]);
  assert.equal(unasked.action, "escalate");
  assert.match(String(unasked.decision.evidence_unread), /judge unavailable \(no capacity\)/);
  assert.equal(unasked.decision.input_digest, "digest-of-prompt-2", "the prompt that was ruled on, not the one that failed");
});

test("W1-T19178 criterion 6: a prompt that cannot be kept changes no ruling", async () => {
  for (const captureInput of [() => undefined, () => { throw new Error("private path"); }]) {
    const f = await judged([say("high"), say("high", FAULT)], { captureInput });
    assert.deepEqual([f.action, f.decision.input_digest, f.decision.replay_input_capture], ["escalate", undefined, "unavailable"]);
  }
  const passed = await judged([say("low")]);
  assert.deepEqual([passed.action, passed.decision.input_digest, passed.decision.replay_input_capture, passed.decision.fault_named], ["proceed", undefined, undefined, undefined]);
  const cleared = await judged([say("high"), say("low")]);
  assert.deepEqual([cleared.action, cleared.decision.evidence_tier, cleared.decision.input_digest], ["proceed", "diff", "digest-of-prompt-2"], "a go-ahead on the diff is kept as a healthy case");
});

test("W1-T19178: a head file is read once, an absent one is left out and a failed read throws", async () => {
  const reads: string[] = [];
  const read = pullRequestHeadFiles("https://github.com/craigoley/remudero/pull/7", "abc", (async (args: string[]) => {
    reads.push(args[1]!);
    if (args[1]!.includes("gone")) throw Object.assign(new Error("exit 1"), { stderr: "gh: Not Found (HTTP 404)" });
    if (args[1]!.includes("broken")) throw new Error("HTTP 502");
    return "text";
  }) as never);
  assert.deepEqual([...await read(["src/a b.ts", "src/gone.ts"])], [["src/a b.ts", "text"]]);
  await read(["src/a b.ts", "src/gone.ts"]);
  assert.deepEqual(reads, ["repos/craigoley/remudero/contents/src/a%20b.ts?ref=abc", "repos/craigoley/remudero/contents/src/gone.ts?ref=abc"]);
  await assert.rejects(read(["src/broken.ts"]), /502/);
  await assert.rejects(pullRequestHeadFiles("not a url", "abc")(["a"]), /cannot resolve/);
});

test("W1-T19178: the description look is asked for no fault, and an unreadable objection names none", () => {
  assert.doesNotMatch(buildRiskJudgePrompt(INPUT), /RISK_FAULT|RISK_NEEDS/);
  const parsed = parseRiskJudgeResponse(say("high", 'RISK_FAULT: {nope\nRISK_NEEDS: [{"find":"no path"}]'));
  assert.deepEqual(parsed, { kind: "parsed", verdict: { verdict: "high", confidence: 0.9, reasons: ["said so"] } });
});
