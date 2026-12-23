import assert from "node:assert/strict";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { pauseDetail, pauseFilePath } from "#src/lib/fleet-control.js";
import { UNIT_TEST_DISCRIMINATES_NOTE, type ReplayIdleSignal } from "#src/lib/golden-corpus.js";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import type { LedgerLine } from "#src/lib/ledger.js";
import type { Task } from "#src/lib/plan.js";
import { recycleYieldSignal } from "#src/lib/recycle-yield.js";
import { autoEvaluateSkillDrafts, SKILL_EVAL_AUTO_STEPS } from "#src/lib/skill-eval-auto.js";
import { evaluateStagedSkillDraft, skillEvalProductionInput, type SkillEvalCommandInput } from "#src/lib/skill-eval-command.js";
import { createSkillEvalControl } from "#src/lib/skill-eval-control.js";
import { SKILL_EVAL_STANDING_APPROVAL, SKILL_EVAL_STEPS } from "#src/lib/skill-eval.js";
import { withTempDir } from "#src/lib/tmp.js";
import { writeLedger } from "#test/helpers/ledger-fixture.js";

const PROPOSAL = "skill-draft:types-first";
const DRAFT = "---\nname: types-first\ndescription: Run the type checker first\napplies-to: implement\n---\n\n"
  + "## Procedure\n\n- Run the type checker before the tests.\n";
const AT = Date.parse("2026-12-10T12:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const IDLE: ReplayIdleSignal = {
  liveness: { state: "up" },
  headroom: { billingMode: "subscription", session: { percentUsed: 20 }, weekly: [{ label: "all models", percentUsed: 40 }] },
};
const TASKS = ["W1-T100", "W1-T101", "W1-T102", "W1-T103", "W1-T104"].map((id): Task => ({
  id, title: `held-out ${id}`, repo: "remudero", depends_on: [], type: "implement", verify: "auto", risk: "medium",
  status: "queued", attempts: 0, files: [`src/lib/${id}.ts`],
} as Task));

function fixture(root: string) {
  const stateDir = join(root, "state");
  const registryPath = join(stateDir, "inbox-proposals.json");
  const approvedSkillsDir = join(root, "skills");
  mkdirSync(stateDir);
  mkdirSync(approvedSkillsDir);
  writeFileSync(registryPath, JSON.stringify({ proposals: [{
    id: PROPOSAL, summary: "Run the type checker first", evidenceAnchors: [],
    skillFile: { name: "types-first", markdown: DRAFT }, skillFileStagedAt: iso(AT),
  }] }));
  writeLedger(TASKS.flatMap(({ id }, index) => {
    const merged = AT + (index - 1) * 60_000;
    return [
      { ts: iso(merged - 1), step: "review.posted", task_id: id, run_id: `R-${id}`, merge_base_sha: `base-${id}`,
        head_sha: `head-${id}`, decision_verdict: { criteria: [{ claim: `claim of ${id}`, proof: `unit test: held-out ${id}`,
          proof_exec: "executed_pass", reason: `passed; ${UNIT_TEST_DISCRIMINATES_NOTE}` }] } },
      { ts: iso(merged), step: "verdict.merged", task_id: id, run_id: `R-${id}` },
    ];
  }), { dir: stateDir });
  const rows: LedgerLine[] = [];
  const dispatched: { taskId: string; arm: string }[] = [];
  const cleaned: string[] = [];
  const proposal = () => loadProposalRegistry(registryPath).find(({ id }) => id === PROPOSAL)!;
  let now = AT + 60 * 60_000;
  const clock = { ...fixedClock(now), now: () => now, iso: () => iso(now) };
  const input: SkillEvalCommandInput = {
    registryPath: () => registryPath,
    stateDir: () => stateDir,
    approvedSkillsDir: () => approvedSkillsDir,
    loadPlanTasks: () => TASKS,
    dispatcherFor: () => async ({ taskId, arm }) => {
      const headDir = `/heads/${dispatched.push({ taskId, arm })}`;
      return { headDir, headSha: headDir, servedModel: "model-under-test", billingMode: "subscription", costUsd: 1,
        cleanup: () => { cleaned.push(headDir); } };
    },
    stack: () => ({
      pin: { provider: "claude", model: "model-under-test", effort: "high", billing: "subscription", stackHash: "stack-1" },
      revisions: { harnessRevision: "h1", promptRevision: "p1", toolRevision: "t1", scorerRevision: "s1", environmentRevision: "e1" },
      stackEvidence: {},
    }),
    readIdle: async () => IDLE,
    readSpendFit: () => ({ dayCostUsd: 10, unpricedRows: 0, ceilingUsd: 500 }),
    log: (row) => { rows.push(row); },
    grade: ({ headDir }) => {
      const pass = dispatched[Number(headDir.split("/").pop()) - 1]!.arm === "with-skill";
      return { verdict: pass ? "pass" : "fail", passed: Number(pass), failed: Number(!pass), unmeasurable: 0, holdouts: 0, reasons: [] };
    },
    clock,
    print: () => {},
  };
  const auto = (deps: SkillEvalCommandInput) => autoEvaluateSkillDrafts(deps,
    (id, approval, runId) => evaluateStagedSkillDraft(id, approval, deps, runId));
  const productionControl = (signal: AbortSignal) => {
    return skillEvalProductionInput(root, undefined, async () => undefined, { signal }).control;
  };
  return { input, auto, productionControl, rows, dispatched, cleaned, proposal, advance: () => { now++; } };
}

function writeRecyclePause(root: string): void {
  writeFileSync(pauseFilePath(root), JSON.stringify({
    reason: "container recycle (deploy/recycle-container.sh)", requestedAt: iso(AT), pid: 1201323, host: "remudero-fleet",
    container: "9f2c4e1d7a3b", containerName: "remudero", writerStart: "Thu Dec 10 12:00:00 2026",
    caller: "deploy-supervisor", phase: "waiting",
    actor_evidence: { kind: "human", os_user: "azureuser", host: "remudero-fleet", agent_markers: [],
      tty: { stdin: false, stdout: false }, parents: ["deploy-supervis", "bash", "systemd"], caller_class: "host automation" },
  }));
}

test("W1-T16765 criterion 1: signal-only control stops at the attempt boundary with the source reason", async () => {
  await withTempDir("skill-eval-abort", async (root) => {
    const fx = fixture(root);
    const source = new AbortController();
    const dispatch = fx.input.dispatcherFor;
    await evaluateStagedSkillDraft(PROPOSAL, { standingApproval: SKILL_EVAL_STANDING_APPROVAL }, {
      ...fx.input, control: { signal: source.signal },
      dispatcherFor: (...args) => async (request) => {
        const result = await dispatch(...args)(request);
        source.abort("operator stopped this eval");
        return result;
      },
    });
    assert.equal(fx.dispatched.length, 1);
    assert.equal(fx.rows.find(({ step }) => step === SKILL_EVAL_STEPS.cancelled)?.detail, "operator stopped this eval");
  });
});

test("W1-T16765 criterion 1: an absent control is inert and a fixed window still stops at its shutdown reserve", () => {
  assert.equal(createSkillEvalControl(), undefined);
  assert.equal(createSkillEvalControl({}), undefined);
  let now = 899;
  const input = { finishByMs: 1000, shutdownReserveMs: 100, clock: { ...fixedClock(now), now: () => now } };
  const control = createSkillEvalControl(input)!;
  try {
    assert.equal(control.checkpoint(), true);
    input.finishByMs = 5000;
    now++;
    assert.equal(control.checkpoint(), false);
    assert.equal(control.signal.reason, "fixed-eval-shutdown-deadline");
  } finally {
    control.dispose();
  }
});

test("W1-T16765 criterion 2: a recycle PAUSE cancels after one attempt and the next retro retries the same draft", async (t) => {
  await withTempDir("skill-eval-recycle", async (root) => {
    const fx = fixture(root);
    const release = new AbortController();
    const signal = recycleYieldSignal(root, { release: release.signal, clock: { every: () => () => {} } });
    try {
      const dispatch = fx.input.dispatcherFor;
      await fx.auto({
        ...fx.input, control: fx.productionControl(signal),
        dispatcherFor: (...args) => async (request) => {
          const result = await dispatch(...args)(request);
          assert.equal(fx.proposal().skillEvalAuto?.state, "claimed");
          writeRecyclePause(root);
          return result;
        },
      });
      const attempt = fx.rows.filter(({ step }) => step === SKILL_EVAL_STEPS.attempt);
      const cancelled = fx.rows.filter(({ step }) => step === SKILL_EVAL_STEPS.cancelled);
      const claim = fx.rows.find(({ step }) => step === SKILL_EVAL_AUTO_STEPS.claimed);
      assert.equal(fx.dispatched.length, 1);
      assert.equal(attempt.length, 1);
      assert.equal(cancelled.length, 1);
      assert.equal(cancelled[0]!.detail, pauseDetail(root));
      assert.equal(cancelled[0]!.run_id, claim?.run_id);
      assert.equal(cancelled[0]!.attempts, 1);
      await t.test("W1-T16765 criterion 3: yielding still cleans up the attempt and retains capacity", () => {
        assert.deepEqual(fx.cleaned, ["/heads/1"]);
        assert.equal(cancelled[0]!.capacity_release_allowed, false);
        assert.equal(cancelled[0]!.termination, "unverified");
      });
      assert.equal(fx.proposal().skillEval, undefined);
      assert.equal(fx.proposal().skillEvalAuto, undefined);

      unlinkSync(pauseFilePath(root));
      fx.advance();
      const afterSwap = recycleYieldSignal(root, { release: release.signal });
      await fx.auto({ ...fx.input, control: fx.productionControl(afterSwap) });
      assert.equal(fx.proposal().skillEval?.draftSha256, claim?.draft_sha256);
      assert.equal(fx.proposal().skillEval?.verdict, "pass");
      assert.notEqual(fx.proposal().skillEvalAuto?.runId, claim?.run_id);
    } finally {
      release.abort();
    }
  });
});

test("W1-T16765 criterion 2: a non-recycle cancellation keeps the claim", async () => {
  await withTempDir("skill-eval-deadline", async (root) => {
    const fx = fixture(root);
    await fx.auto({ ...fx.input, control: { finishByMs: 1000, shutdownReserveMs: 100, clock: fixedClock(AT) } });
    assert.equal(fx.rows.find(({ step }) => step === SKILL_EVAL_STEPS.cancelled)?.detail, "fixed-eval-shutdown-deadline");
    assert.equal(fx.proposal().skillEvalAuto?.state, "claimed");
    await fx.auto(fx.input);
    assert.equal(fx.dispatched.length, 0);
  });
});

test("W1-T16765 criterion 3: approval, capacity, the held-out draw, and the finished verdict still gate evaluation", async () => {
  await withTempDir("skill-eval-gates", async (root) => {
    const fx = fixture(root);
    const unapproved = await evaluateStagedSkillDraft(PROPOSAL, { argv: [] }, fx.input);
    assert.equal(unapproved.refusedBeforeDispatch, true);
    assert.equal(fx.rows.at(-1)?.reason, "spend-not-confirmed");
    await fx.auto({ ...fx.input, readIdle: async () => ({ liveness: { state: "down" } }) });
    assert.match(String(fx.rows.at(-1)?.reason), /fleet is down/);
    assert.equal(fx.dispatched.length, 0);

    await fx.auto(fx.input);
    assert.equal(fx.dispatched.length, 12);
    assert.deepEqual([...new Set(fx.dispatched.map(({ taskId }) => taskId))].sort(), ["W1-T102", "W1-T103", "W1-T104"]);
    assert.equal(fx.proposal().skillEval?.reason, "held-out-benefit");
    assert.equal(fx.proposal().skillEvalAuto?.state, "claimed");
    await fx.auto(fx.input);
    assert.equal(fx.dispatched.length, 12);
  });
});

test("W1-T18445: a recycle PAUSE stops the eval's ledger read, and the draft stays free for the next retro", async () => {
  await withTempDir("skill-eval-read", async (root) => {
    const fx = fixture(root);
    const release = new AbortController();
    const signal = recycleYieldSignal(root, { release: release.signal, pollMs: 1 });
    let read = 0;
    try {
      await fx.auto({ ...fx.input, control: fx.productionControl(signal), readLedger: async function* () {
        writeRecyclePause(root);
        for (; read < 1_000; read++) {
          await new Promise((resolve) => setTimeout(resolve, 2));
          yield { step: "archived.row" };
        }
      } });
    } finally {
      release.abort();
    }
    assert.ok(read < 1_000, "the read ended early");
    assert.equal(fx.rows.at(-1)?.step, SKILL_EVAL_STEPS.cancelled);
    assert.equal(fx.rows.at(-1)?.detail, pauseDetail(root));
    assert.equal(fx.dispatched.length, 0);
    assert.equal(fx.proposal().skillEvalAuto, undefined, "the claim is released");
  });
});
