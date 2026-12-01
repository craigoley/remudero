// W1-T15448: a live review is paired, while measured capacity has room, with a shadow review on the other provider,
// and each pair is scored once the pull request's later history shows which verdict was right. These tests drive the
// pairing module through its injected ports, the live ports over a temp ledger with a fake review command, and the
// review lane's own postReview effect.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import { appendLedger } from "#src/lib/ledger.js";
import { withLiveWritesAllowed } from "#src/lib/live-write-guard.js";
import {
  criterionDisagreements, liveShadowPairPorts, newlyScoredPairRows, pairLiveReview, pairScores, postedLiveReviewOf,
  REVIEW_SHADOW_PAIR_SCORED_STEP, REVIEW_SHADOW_PAIR_STEP, scorePair, shadowPairAdmission, shadowPairFromRow, shadowPairHook,
  type PostedLiveReview, type ShadowPairPorts, type ShadowReviewOutcome,
} from "#src/lib/review-shadow-pairs.js";
import { REVIEWER_MODEL_PIN_FLAG } from "#src/lib/reviewer-calibration.js";
import { REVIEWER_SHADOW_FLAG } from "#src/lib/reviewer-health.js";
import type { OpenPrView } from "#src/lib/sweep.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { buildSweepEffects } from "#test/helpers/run-task-test.js";

const PR_URL = "https://github.com/acme/remudero/pull/41";
const HEAD = "a".repeat(40);
const LATER_HEAD = "b".repeat(40);
const C1 = "criterion one holds";
const C2 = "criterion two holds";

type Row = Record<string, unknown>;

function postedRow(o: { provider: string; model: string; state: "success" | "failure"; met: [boolean, boolean]; head?: string; ts?: string }): Row {
  return {
    step: "review.posted", ts: o.ts ?? "2026-12-01T05:00:00.000Z", pr_url: PR_URL, head_sha: o.head ?? HEAD, state: o.state,
    review_attempt_id: "live-attempt",
    evaluator_provenance: { provider: o.provider, requestedModel: o.model },
    decision_verdict: { state: o.state, criteria: [{ claim: C1, met: o.met[0] }, { claim: C2, met: o.met[1] }] },
  };
}

const capacity = (provider: "claude" | "codex", usedPercent: number): ProviderCapacity => ({
  provider, readable: true, windows: [{ name: "weekly", usedPercent }],
});

function fakePorts(rows: Row[], o: { capacity?: ProviderCapacity | undefined; outcome?: ShadowReviewOutcome } = {}) {
  const runs: Array<{ live: PostedLiveReview; provider: string; model: string; attemptId: string }> = [];
  const logged: Row[] = [];
  let attempt = 0;
  const ports: ShadowPairPorts = {
    readRows: async () => [...rows, ...logged],
    capacity: async (provider) => ("capacity" in o ? o.capacity : capacity(provider as "claude" | "codex", 10)),
    reservePercent: 5,
    runShadow: async (live, model, attemptId) => {
      runs.push({ live, provider: model.provider, model: model.model, attemptId });
      return o.outcome ?? { verdict: "PASS", criteria: [{ claim: C1, met: true }, { claim: C2, met: true }], costUsd: 0.4 };
    },
    log: (row) => logged.push(row),
    clock: fixedClock(Date.parse("2026-12-01T05:10:00.000Z")),
    attemptId: () => `shadow-${++attempt}`,
  };
  return { ports, runs, logged };
}

test("W1-T15448 a posted live review gets one shadow review on the other provider that publishes nothing", async (t) => {
  await t.test("a codex live review is shadowed once on claude with the newest claude model pinned", async () => {
    const rows = [
      postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }),
    ];
    const { ports, runs, logged } = fakePorts(rows);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "paired");
    assert.deepEqual(runs.map((r) => [r.provider, r.model, r.live.headSha]), [["claude", "claude-sonnet-5-5", HEAD]]);
    assert.equal(logged.filter((r) => r.step === REVIEW_SHADOW_PAIR_STEP).length, 1);
    // One shadow per head: the same head again starts none.
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "already-paired");
    assert.equal(runs.length, 1);
  });

  await t.test("the lane's hook never rejects: a pairing that cannot read the ledger writes an unread row naming why", async () => {
    const { ports, logged } = fakePorts([]);
    ports.readRows = async () => { throw new Error("the ledger union is incomplete"); };
    shadowPairHook(ports)({ prUrl: PR_URL, headSha: HEAD });
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(logged.map((r) => [r.step, r.outcome, r.reason]), [[REVIEW_SHADOW_PAIR_STEP, "unread", "the ledger union is incomplete"]]);
  });

  await t.test("no posted live review at the head starts no shadow and writes no row", async () => {
    const { ports, runs, logged } = fakePorts([postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false], head: LATER_HEAD })]);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "no-live-review");
    assert.equal(runs.length, 0);
    assert.equal(logged.length, 0);
  });

  await t.test("the live ports run the lane's review command in shadow mode, pinned, with every other provider excluded", async () => {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15448-live-`));
    try {
      const ledgerPath = join(root, "state", "ledger.ndjson");
      const calls: Array<{ pr: string; args: string[]; opts: Record<string, unknown> }> = [];
      const ports = liveShadowPairPorts({
        config: { root } as never, ledgerPath, repo: "remudero", runId: "t15448",
        reviewCommand: async (pr, args, opts) => {
          calls.push({ pr, args, opts: opts as Record<string, unknown> });
          const id = opts.reviewAttemptId;
          appendLedger(ledgerPath, { run_id: "shadow", task_id: "PR-41", step: "shadow.review.reviewer", review_attempt_id: id, provider: "claude", model: "claude-sonnet-5-5" });
          appendLedger(ledgerPath, { run_id: "shadow", task_id: "PR-41", step: "shadow.review.shadow_verdict", review_attempt_id: id, state: "failure",
            head_sha: HEAD, pr_url: PR_URL, reviewer_outcome: "success", criteria: [{ claim: C1, met: true }, { claim: C2, met: false }] });
          return 0;
        },
      });
      const live = postedLiveReviewOf(postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }))!;
      const outcome = await withLiveWritesAllowed(() => ports.runShadow(live, { provider: "claude", model: "claude-sonnet-5-5" }, "shadow-attempt-1"));
      assert.equal(calls.length, 1);
      assert.equal(calls[0]!.pr, "41");
      assert.ok(calls[0]!.args.includes(REVIEWER_SHADOW_FLAG), "the shadow flag: the review posts no status, comment or label");
      assert.equal(calls[0]!.args[calls[0]!.args.indexOf(REVIEWER_MODEL_PIN_FLAG) + 1], "claude:claude-sonnet-5-5");
      assert.equal((calls[0]!.opts.excludeProviders as string[]).includes("claude"), false);
      assert.equal((calls[0]!.opts.excludeProviders as string[]).includes("codex"), true);
      assert.deepEqual(outcome, { verdict: "FAIL", criteria: [{ claim: C1, met: true }, { claim: C2, met: false }], costUsd: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  await t.test("the review lane starts the pairing after a full review settles, and never for another mode", async () => {
    const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t15448-lane-`));
    try {
      const pairedHeads: string[] = [];
      const { ports } = fakePorts([]);
      const lanePorts: ShadowPairPorts = { ...ports, readRows: async () => { pairedHeads.push("read"); return []; } };
      const effects = buildSweepEffects({
        owner: "acme", repo: "remudero", localRepoName: "not-remudero", config: { root } as never, ledgerPath: join(root, "ledger.ndjson"), runId: "t15448-lane",
        plan: { tasks: [], byId: new Map() } as never,
        log: () => {},
        reviewerCodeFreshnessImpl: () => ({ status: "fresh" as const, codeSha: "c".repeat(40), originMainSha: "c".repeat(40), advance: "none" as const }),
        reviewRunner: async () => 0,
        pairAfterLiveReviewImpl: shadowPairHook(lanePorts),
      });
      const pr = { prNumber: 41, prUrl: PR_URL, headSha: HEAD, reviewState: "none", checksState: "green", unmetCriteria: [], priorStrikes: 0,
        lastActivityAt: "2026-12-01T05:00:00Z", autoMergeArmed: false, body: "" } as unknown as OpenPrView;
      await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "reuse", judgedHeadSha: HEAD }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(pairedHeads, [], "a mode other than full-review starts no pairing");
      await withLiveWritesAllowed(() => effects.postReview!(pr, { kind: "full-review" }));
      await new Promise((resolve) => setImmediate(resolve));
      assert.ok(pairedHeads.length > 0, "the full review's settle read the ledger for its live review");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

test("W1-T15448 a shadow review starts on measured headroom and a skip names the short resource", async (t) => {
  const live = postedLiveReviewOf(postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] }))!;
  await t.test("headroom above the reserve admits; at the reserve it is skipped as headroom", () => {
    assert.deepEqual(shadowPairAdmission(live, "claude-sonnet-5-5", capacity("claude", 60), 5), { admitted: true, provider: "claude", model: "claude-sonnet-5-5", headroomPercent: 40 });
    const skip = shadowPairAdmission(live, "claude-sonnet-5-5", capacity("claude", 96), 5);
    assert.equal(skip.admitted, false);
    assert.equal(!skip.admitted && skip.short, "headroom");
    assert.equal(skip.headroomPercent, 4);
  });
  await t.test("an unread capacity, a missing model and an unpaired provider each name their own short resource", () => {
    const short = (a: ReturnType<typeof shadowPairAdmission>) => (a.admitted ? "admitted" : a.short);
    assert.equal(short(shadowPairAdmission(live, "m", undefined, 5)), "capacity-unread");
    assert.equal(short(shadowPairAdmission(live, "m", { provider: "claude", readable: false, windows: [] }, 5)), "capacity-unread");
    assert.equal(short(shadowPairAdmission(live, undefined, capacity("claude", 10), 5)), "no-shadow-model");
    assert.equal(short(shadowPairAdmission({ provider: "cash" }, "m", capacity("claude", 10), 5)), "no-paired-provider");
  });
  await t.test("a skipped pair writes one row naming the short resource and starts no review", async () => {
    const rows = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] })];
    const { ports, runs, logged } = fakePorts(rows, { capacity: capacity("claude", 99) });
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "skipped");
    assert.equal(runs.length, 0);
    assert.equal(logged.length, 1);
    assert.equal(logged[0]!.outcome, "skipped");
    assert.equal(logged[0]!.short_resource, "headroom");
    assert.match(String(logged[0]!.reason), /below-reserve \(1% remaining, reserve 5%\)/);
  });
  await t.test("a throwing capacity read is skipped as capacity-unread", async () => {
    const rows = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] })];
    const { ports, logged } = fakePorts(rows);
    ports.capacity = async () => { throw new Error("probe timed out"); };
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "skipped");
    assert.equal(logged[0]!.short_resource, "capacity-unread");
  });
  await t.test("no count bound: every head with headroom gets its shadow, however many", async () => {
    const heads = Array.from({ length: 40 }, (_, i) => i.toString(16).padStart(40, "0"));
    const rows: Row[] = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
      ...heads.map((head) => postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false], head }))];
    const { ports, runs } = fakePorts(rows);
    for (const head of heads) assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: head }, ports), "paired");
    assert.equal(runs.length, heads.length);
  });
});

test("W1-T15448 a pair row holds both verdicts and every criterion they disagree on", async (t) => {
  const rows = [postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: "c".repeat(40), ts: "2026-11-30T10:00:00.000Z" }),
    postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] })];
  await t.test("both providers, models, verdicts and the one disagreement", async () => {
    const { ports, logged } = fakePorts(rows);
    await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports);
    const row = logged[0]!;
    assert.equal(row.outcome, "paired");
    assert.deepEqual([(row.live as Row).provider, (row.live as Row).model, (row.live as Row).verdict], ["codex", "gpt-6.2-sol", "FAIL"]);
    assert.deepEqual([(row.shadow as Row).provider, (row.shadow as Row).model, (row.shadow as Row).verdict], ["claude", "claude-sonnet-5-5", "PASS"]);
    assert.deepEqual(row.disagreements, [{ criterion: 2, claim: C2, live_met: false, shadow_met: true }]);
    assert.equal((row.shadow as Row).review_attempt_id, "shadow-1");
  });
  await t.test("a shadow with no verdict is recorded with its reason and null disagreements, and never scored", async () => {
    const { ports, logged } = fakePorts(rows, { outcome: { verdict: null, criteria: null, costUsd: null, reason: "the reviewer's outcome was error" } });
    await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports);
    assert.equal(logged[0]!.disagreements, null);
    assert.equal((logged[0]!.shadow as Row).reason, "the reviewer's outcome was error");
    assert.equal(shadowPairFromRow(logged[0]!), undefined);
  });
  await t.test("a shadow that throws is recorded as no verdict", async () => {
    const { ports, logged } = fakePorts(rows);
    ports.runShadow = async () => { throw new Error("spawn EAGAIN"); };
    await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports);
    assert.match(String((logged[0]!.shadow as Row).reason), /could not run: spawn EAGAIN/);
  });
  await t.test("disagreements match by claim, and a claim only one side judged is not one", () => {
    assert.deepEqual(criterionDisagreements([{ claim: C1, met: false }, { claim: C2, met: true }], [{ claim: C2, met: false }]),
      [{ criterion: 2, claim: C2, live_met: true, shadow_met: false }]);
  });
});

test("W1-T15448 a pair is scored only when later history decides which verdict was right", async (t) => {
  const pairRow: Row = {
    step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired", at: "2026-12-01T05:10:00.000Z", pr_url: PR_URL, head_sha: HEAD,
    live: { provider: "codex", model: "gpt-6.2-sol", verdict: "FAIL", criteria: [{ claim: C1, met: true }, { claim: C2, met: false }] },
    shadow: { provider: "claude", model: "claude-sonnet-5-5", verdict: "PASS", criteria: [{ claim: C1, met: true }, { claim: C2, met: true }] },
  };
  const pair = shadowPairFromRow(pairRow)!;
  const outcome = (kind: string, head = HEAD): Row => ({ step: "verdict_calibration.outcome", task_id: "W1-T1", head_sha: head, merge_sha: "m".repeat(40), outcome: kind });
  await t.test("an undecided pair stays unscored", () => {
    assert.equal(scorePair(pair, { outcomes: [], laterReviews: [] }).decided, false);
    assert.deepEqual(newlyScoredPairRows([pairRow], "2026-12-01T06:00:00.000Z"), []);
  });
  await t.test("a later head that met the failed criterion counts for FAIL; an earlier review of another head does not", () => {
    const earlier = postedRow({ provider: "claude", model: "claude-sonnet-5-5", state: "success", met: [true, true], head: LATER_HEAD, ts: "2026-12-01T05:00:00.000Z" });
    assert.deepEqual(newlyScoredPairRows([pairRow, earlier], "x"), []);
    const later = postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "success", met: [true, true], head: LATER_HEAD, ts: "2026-12-01T07:00:00.000Z" });
    const [row] = newlyScoredPairRows([pairRow, later], "2026-12-01T08:00:00.000Z");
    assert.equal(row!.step, REVIEW_SHADOW_PAIR_SCORED_STEP);
    assert.equal(row!.right, "FAIL");
    assert.equal(row!.basis, "later-head-fixed");
    assert.equal(row!.claim, C2);
    assert.deepEqual([(row!.live as Row).right, (row!.shadow as Row).right], [true, false]);
  });
  await t.test("a merged head reverted or follow-up fixed counts for FAIL; merged clean counts for PASS", () => {
    assert.deepEqual(scorePair(pair, { outcomes: [{ task_id: "", head_sha: HEAD, merge_sha: "", outcome: "reverted" }], laterReviews: [] }),
      { decided: true, right: "FAIL", basis: "reverted" });
    assert.equal(newlyScoredPairRows([pairRow, outcome("followup_fixed")], "x")[0]!.basis, "followup_fixed");
    const [clean] = newlyScoredPairRows([pairRow, outcome("clean")], "x");
    assert.equal(clean!.right, "PASS");
    assert.equal(clean!.basis, "merged-clean");
    assert.deepEqual(newlyScoredPairRows([pairRow, outcome("clean", LATER_HEAD)], "x"), [], "another head's outcome decides nothing");
  });
  await t.test("a pair already scored is not scored again", () => {
    const scored = newlyScoredPairRows([pairRow, outcome("clean")], "x");
    assert.deepEqual(newlyScoredPairRows([pairRow, outcome("clean"), ...scored], "y"), []);
  });
  await t.test("the pairing call scores what the history now decides", async () => {
    const live = postedRow({ provider: "codex", model: "gpt-6.2-sol", state: "failure", met: [true, false] });
    const { ports, logged } = fakePorts([live, pairRow, outcome("clean")]);
    assert.equal(await pairLiveReview({ prUrl: PR_URL, headSha: HEAD }, ports), "already-paired");
    assert.deepEqual(logged.map((r) => [r.step, r.right]), [[REVIEW_SHADOW_PAIR_SCORED_STEP, "PASS"]]);
  });
});

test("W1-T15448 scored pairs yield per-model false-fail and detection rates with counts", () => {
  const scored = (right: "PASS" | "FAIL", codex: "PASS" | "FAIL", claude: "PASS" | "FAIL", head: string): Row => ({
    step: REVIEW_SHADOW_PAIR_SCORED_STEP, at: "2026-12-01T08:00:00.000Z", pr_url: PR_URL, head_sha: head, right, basis: right === "PASS" ? "merged-clean" : "reverted",
    live: { provider: "codex", model: "gpt-6.2-sol", verdict: codex }, shadow: { provider: "claude", model: "claude-sonnet-5-5", verdict: claude },
  });
  const scores = pairScores([
    scored("PASS", "FAIL", "PASS", "1"), scored("PASS", "PASS", "PASS", "2"),
    scored("FAIL", "FAIL", "PASS", "3"), scored("FAIL", "FAIL", "FAIL", "4"), scored("FAIL", "FAIL", "PASS", "5"),
    { step: REVIEW_SHADOW_PAIR_STEP, outcome: "paired" },
  ]);
  const by = new Map(scores.map((s) => [`${s.provider}:${s.model}`, s]));
  const codex = by.get("codex:gpt-6.2-sol")!;
  const claude = by.get("claude:claude-sonnet-5-5")!;
  assert.deepEqual([codex.controlFalseFail.hits, codex.controlFalseFail.cases], [1, 2]);
  assert.deepEqual([codex.escapedDetection.hits, codex.escapedDetection.cases], [3, 3]);
  assert.deepEqual([claude.controlFalseFail.hits, claude.controlFalseFail.cases], [0, 2]);
  assert.deepEqual([claude.escapedDetection.hits, claude.escapedDetection.cases], [1, 3]);
  assert.equal(codex.controlFalseFail.rate, 0.5);
});
