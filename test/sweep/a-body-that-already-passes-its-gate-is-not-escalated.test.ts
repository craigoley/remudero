import assert from "node:assert/strict";
import { test } from "node:test";

// @ts-expect-error The gate script has no declaration file.
import { evaluateGate } from "#scripts/acceptance-author-gate.mjs";
import type { AcceptanceCriterion } from "#src/lib/plan.js";
import type { FixProgressInput } from "#src/lib/fix-progress-judge.js";
import { acceptanceAuthorTimeCheck } from "#src/lib/review.js";
import { repairPrMetadata } from "#test/helpers/run-task-test.js";
import { runSweep, type CiFailure, type FixDispatchEvidence, type OpenPrView, type SweepDeps } from "#test/helpers/sweep-test.js";

/**
 * W1-T10336, the shape of #13039: a light pass repaired the body and the gate's `edited` run passed, then a full pass
 * that had read its ledger and check runs earlier found nothing to edit and escalated a defect the body no longer had.
 */

const TASK = "W1-T9265";
const NOW = Date.now();
const HEAD = "17e9cfff1aa";
const GATE = "acceptance-author-gate";
const GUARD = "unit test: test/keeps.test.ts";
const PLAN: AcceptanceCriterion[] = [
  { claim: "the first thing holds", proof: "unit test: test/first.test.ts" },
  { claim: "the second thing holds", proof: "grep: export function second in src/second.ts" },
];
const block = (rows: readonly { claim: string; proof: string }[], extra = "") =>
  `Summary.\n\n## Acceptance\n\n${rows.map((r) => `- claim: ${r.claim}\n  proof: ${r.proof}\n${extra}`).join("")}\nRemudero-Task: ${TASK}\n`;
const HEALTHY = block(PLAN);
/** Both of the plan's proofs parse; the wrapped third claim cuts the block short, and no trailer names a task. */
const WRAPPED_CLAIM = `${block(PLAN).split("\nRemudero-Task")[0]}- claim: a third claim that\n  wraps here\n  proof: unit test: c\n- claim: four\n  proof: unit test: d\n`;
const refusal = (defect: string): CiFailure => ({ name: GATE, conclusion: "FAILURE",
  logTail: `acceptance-author-gate: REFUSED (${defect}) — see the message` });
const DIVERGED = refusal("trailer-body-proof-divergence");
const UNREAD: CiFailure = { name: GATE, conclusion: "FAILURE", logTail: "" };

const gatePasses = (body: string, plan: readonly AcceptanceCriterion[]): boolean => evaluateGate({
  body, headRefName: `run-${TASK}-1791907722564`, trailerResolves: (id: string) => id === TASK, criteriaFromHeadPlan: true,
  taskAcceptanceForId: (id: string) => (id === TASK ? plan : undefined),
}).ok;

function red(over: Partial<OpenPrView> = {}): OpenPrView {
  return {
    prNumber: 13039, prUrl: "https://github.com/acme/remudero/pull/13039", taskId: TASK,
    headRefName: `run-${TASK}-1791907722564`, body: HEALTHY, headSha: HEAD,
    reviewState: "pending", checksState: "red", unmetCriteria: [], priorStrikes: 0,
    lastActivityAt: new Date(NOW).toISOString(), autoMergeArmed: false,
    redRequiredChecks: [GATE], ciFailures: [DIVERGED], changedFiles: ["src/second.ts"], ...over,
  };
}

interface Live { title?: string; body?: string; plan?: readonly AcceptanceCriterion[] }

/** The sweep over the real metadata repair; only GitHub, the plan read and the head's test list are given. */
function lane(live: Live = {}, extra: Partial<SweepDeps> = {}) {
  const rows: Record<string, unknown>[] = [];
  const seen = { fixed: [] as FixDispatchEvidence[], escalated: [] as string[], judged: [] as FixProgressInput[],
    repairs: 0, writes: [] as { title?: string; body?: string }[] };
  const deps: SweepDeps = {
    ledgerPath: "/unused/already-healthy", runId: "SWEEP-W1-T10336", now: () => NOW,
    readLedger: () => rows, appendLine: (_path, row) => { rows.push({ ts: new Date(NOW).toISOString(), ...row }); },
    arm: () => "armed", close: () => {},
    dispatchFix: (_pr, evidence) => { seen.fixed.push(evidence); },
    escalate: (_pr, reason) => { seen.escalated.push(reason); },
    repairMetadata: (pr, checks) => {
      seen.repairs++;
      return repairPrMetadata(pr, checks, (_url, fields) => { seen.writes.push(fields); },
        () => ({ title: live.title ?? "fix(second): add it", body: live.body ?? HEALTHY }),
        () => live.plan ?? PLAN, () => ({ kind: "read", files: [] }));
    },
    readPlanRepairFacts: () => ({ authorLogin: "an-operator" }),
    fixProgressJudge: async (input) => { seen.judged.push(input); return { verdict: "continue", reason: "the wait may end" }; },
    ...extra,
  };
  const disposed = () => rows.findLast((row) => row.step === "sweep.disposed")!;
  return { rows, seen, disposed, pass: (view: OpenPrView) => runSweep([view], deps) };
}
const outcome = (f: ReturnType<typeof lane>) => f.disposed().metadata_repair_outcome;
const counts = ({ seen }: ReturnType<typeof lane>) => [seen.fixed.length, seen.escalated.length, seen.writes.length];

test("W1-T10336: a live body that already passes its gate opens no escalation", async () => {
  assert.equal(gatePasses(HEALTHY, PLAN), true, "control: the gate itself passes this body");
  for (const failure of [DIVERGED, refusal("no-header"), refusal("proof-shape"), UNREAD]) {
    const f = lane();
    await f.pass(red({ ciFailures: [failure] }));
    assert.equal(outcome(f), "already-healthy", failure.logTail);
    assert.deepEqual(counts(f), [0, 0, 0], "no worker, no question, no write");
    assert.deepEqual([f.disposed().disposition, f.disposed().acted], ["wait", false]);
    assert.match(String(f.disposed().stand_down_reason), /already passes acceptance-author-gate.*no fix worker dispatched/);
  }
});

test("W1-T10336: a failing body with no cure is still escalated", async () => {
  const guarded = block([...PLAN, { claim: "it keeps", proof: GUARD }], "  kind: guard\n");
  const withGuard = [...PLAN, { claim: "it keeps", proof: GUARD }];
  const credited: AcceptanceCriterion[] = [{ claim: "an earlier merge did it", proof: "", satisfied_by: "#1" }];
  const prose: AcceptanceCriterion[] = [{ claim: "it reads well", proof: "a person reads it" }];
  assert.deepEqual([acceptanceAuthorTimeCheck(WRAPPED_CLAIM).defect, acceptanceAuthorTimeCheck(guarded).ok], ["unparseable", true]);
  const cases: [string, Live, CiFailure][] = [
    ["a wrapped claim cuts the block short", { body: WRAPPED_CLAIM }, refusal("unparseable")],
    ["the plan criteria could not be read", { plan: [] }, DIVERGED],
    ["the body has no block to compare", { body: `Summary.\n\nRemudero-Task: ${TASK}\n` }, DIVERGED],
    ["the plan names no proof to compare", { body: block(credited), plan: credited }, DIVERGED],
    ["the block differs and the plan has no proof to render", { plan: credited }, DIVERGED],
    ["a body guard the task does not declare", { body: guarded, plan: withGuard }, refusal("body-guard-unbacked")],
    ["a proof the gate cannot execute", { body: block(prose), plan: prose }, refusal("proof-shape")],
  ];
  assert.equal(gatePasses(guarded, withGuard), false, "control: the gate refuses the unbacked guard");
  for (const [name, live, failure] of cases) {
    const f = lane(live);
    await f.pass(red({ ciFailures: [failure] }));
    assert.equal(outcome(f), "escalated", name);
    assert.deepEqual(counts(f), [0, 1, 0], name);
    assert.match(f.seen.escalated[0]!, /no deterministic acceptance repair/, name);
  }
  const headless = await repairPrMetadata({ prUrl: red().prUrl }, [GATE], assert.fail, () => ({ body: HEALTHY }), () => PLAN);
  assert.deepEqual([headless.noCure, headless.alreadyHealthy], [true, undefined], "no head, so no criteria were read");
});

test("W1-T10336: a healthy body never hides a refusal it does not decide", async () => {
  for (const defect of ["rule-15-split", "files-and-credits-the-same-task", "canonical-task-scope-unreadable", "grep-proof-target-missing", "a-later-class"]) {
    const f = lane();
    await f.pass(red({ ciFailures: [refusal(defect)] }));
    assert.deepEqual([outcome(f), f.seen.escalated.length], ["escalated", 1], defect);
  }

  // A scope refusal keeps its own route, also when an earlier pass could not read the log and called the body healthy.
  const f = lane();
  await f.pass(red({ ciFailures: [UNREAD] }));
  assert.equal(outcome(f), "already-healthy");
  await f.pass(red({ ciFailures: [{ ...UNREAD, logTail: "acceptance-author-gate: REFUSED (canonical-task-scope-exceeded) — " +
    `${TASK} changes paths outside its merge-base scope: "src/other.ts". Merge a separate scope amendment.` }] }));
  assert.equal(f.disposed().scope_refusal_outcome, "escalated");
  assert.match(f.seen.escalated.at(-1)!, /src\/other\.ts/);
  assert.deepEqual([f.seen.repairs, f.seen.judged.length], [1, 0], "the scope route needs no body repair and no released wait");
});

test("W1-T10336: a red proof-discrimination keeps its route beside a healthy body", async () => {
  const stale: CiFailure = { name: "proof-discrimination", conclusion: "FAILURE",
    logTail: `proof-discrimination: FAIL — 1 proof(s) pass at both PR head and merge base (abc123):\n  proof: ${PLAN[0]!.proof}` };
  for (const checks of [["proof-discrimination"], [GATE, "proof-discrimination"]]) {
    const view = () => red({ redRequiredChecks: checks, ciFailures: checks.length > 1 ? [DIVERGED, stale] : [stale] });
    const operator = lane();
    await operator.pass(view());
    assert.deepEqual([outcome(operator), ...counts(operator)], ["escalated", 0, 1, 0], checks.join());
    const fleet = lane({}, { readPlanRepairFacts: () => ({ authorLogin: "remudero-fleet[bot]" }) });
    await fleet.pass(view());
    // The proof-repair route opens only when the stale proof is the head's sole red.
    assert.deepEqual([outcome(fleet), ...counts(fleet)], checks.length > 1 ? ["escalated", 0, 1, 0] : ["proof-repair", 1, 0, 0], checks.join());
  }
});

test("W1-T10336: a bad title beside a healthy body is still repaired", async () => {
  const checks = ["commitlint", GATE];
  const view = () => red({ redRequiredChecks: checks, ciFailures: [DIVERGED, { name: "commitlint", logTail: "type may not be empty" }] });
  const f = lane({ title: "Add the second thing" });
  await f.pass(view());
  assert.deepEqual([outcome(f), f.seen.escalated.length], ["repaired", 0]);
  assert.deepEqual(f.seen.writes.map((fields) => Object.keys(fields)), [["title"]]);
  const both = lane();
  await both.pass(view());
  assert.deepEqual([outcome(both), ...counts(both)], ["already-healthy", 0, 0, 0], "one edit had already repaired both");
});

test("W1-T10336: a gate still red on a later pass ends the wait through the progress judge", async () => {
  const released = lane();
  await released.pass(red());
  assert.equal(released.seen.judged.length, 0, "the pass that finds the body healthy asks nothing");
  await released.pass(red());
  assert.equal(released.seen.judged.length, 1);
  assert.match(String(released.seen.judged[0]!.parkedReason), /^metadata red already-healthy at this head and red set; awaiting a fresh edited-event verdict/);
  assert.deepEqual([released.seen.repairs, ...counts(released)], [1, 1, 0, 0], "the judge's release takes the ordinary fix round");
  assert.equal(outcome(released), "not-metadata");

  const stopped = lane({}, { fixProgressJudge: async (input) => {
    if (stopped.seen.judged.push(input) === 1) throw new Error("no judge answered");
    return { verdict: "escalate", loop: "the gate stays red", reason: "the body is not the cause" };
  } });
  await stopped.pass(red());
  await stopped.pass(red());
  assert.deepEqual([stopped.seen.judged.length, ...counts(stopped)], [1, 0, 0, 0], "an unanswered judge holds this pass only");
  await stopped.pass(red());
  await stopped.pass(red());
  assert.deepEqual([stopped.seen.judged.length, ...counts(stopped)], [2, 0, 1, 0], "the judge's stop is one question");
  assert.match(stopped.seen.escalated[0]!, /the gate stays red/);
});

test("W1-T10336: a new head, a new red set or a green gate leaves the wait behind", async () => {
  const waiting = async () => {
    const f = lane();
    await f.pass(red());
    assert.equal(outcome(f), "already-healthy");
    return f;
  };
  const head = await waiting();
  await head.pass(red({ headSha: "28fad0002bb" }));
  assert.deepEqual([head.seen.repairs, head.seen.judged.length, outcome(head)], [2, 0, "already-healthy"], "a new head is read afresh");

  const wider = await waiting();
  await wider.pass(red({ redRequiredChecks: ["commitlint", GATE] }));
  assert.deepEqual([wider.seen.repairs, wider.seen.judged.length], [2, 0], "a new red set is read afresh");

  const code = await waiting();
  await code.pass(red({ redRequiredChecks: ["ci"], ciFailures: [{ name: "ci", logTail: "failure" }] }));
  assert.equal(code.seen.fixed[0]?.ciFailures?.[0]?.name, "ci", "the gate went green and the code red gets its round");
  assert.deepEqual([code.seen.repairs, code.seen.escalated.length], [1, 0]);
});
