import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { deploymentCandidates, readBakeoffTrialState, runDeploymentBakeoff, type DeployedModel } from "#src/lib/bakeoff-trigger.js";
import { fixedClock } from "#src/lib/clock.js";
import { DEFAULT_CASH_KEY_ENV } from "#src/lib/config-schema.js";
import { assertCleanBoot, billingMode, buildWorkerEnv } from "#src/lib/env.js";
import { loadProposalRegistry, proposalShardDir } from "#src/lib/inbox.js";
import { BAKEOFF_CANDIDATES, scoreCandidate } from "#src/lib/inbox-bakeoff.js";
import { replayJudgeCorpus } from "#src/lib/judge-replay-batch.js";
import { readJudgeShadowPoolRecord, recordJudgeReplayFigures } from "#src/lib/judge-shadow.js";
import { appendLedger, type LedgerActor, type LedgerLine } from "#src/lib/ledger.js";
import {
  measurementCadenceChildMain, measurementCadenceChildRunner, noteMeasurementCadencePhase, type MeasurementCadenceRunResult,
} from "#src/lib/measurement-cadence.js";
import { OpenWeightAllowanceExhaustedError, sendCashRequest } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";

const cash = { model: "gpt-5-nano", billing: "cash", efforts: ["low"], readinessDigest: "current" } as const;
const incumbent = { id: "incumbent", model: "sonnet", label: "incumbent", billing: "subscription", tools: true } as const;
const cashKey = `${cash.billing}:${cash.model}`;
const judged = { model: "decisions-fixture", billing: "decisions", efforts: [], readinessDigest: "first" } as const;
const judgeKey = `${judged.billing}:${judged.model}`;

function fixture(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "bakeoff-recovery");
  const stateDir = join(root, "state");
  mkdirSync(stateDir);
  const deployed: DeployedModel[] = [cash, judged];
  return { root, stateDir, incumbent, deployed };
}

type ReplayInput = ReturnType<typeof fixture> & { judgeReplayRoles?: readonly string[] };
type ReplayPhase = "before-send" | "draft-send" | "judge-before-send" | "judge-send" | "second-send"
  | "later-send-after-refusals" | "complete-after-refusals";
type ReplayDriver = (input: ReplayInput, phase: ReplayPhase) => void | Promise<void>;
type Stop = () => never;

function fixtureCashConfig(root: string) {
  return { root, claudeBin: "/bin/true", dailyCapUsd: 25, workerProviders: { cashEndpoint: "https://cash.example.test/" } };
}

function sendFixtureCash(root: string, deployment: string, fetchImpl: typeof fetch, source = "fixture") {
  return sendCashRequest(fixtureCashConfig(root), {
    deployment, path: "openai/v1/chat/completions",
    body: JSON.stringify({ messages: [{ role: "user", content: "fixture" }] }),
    source, outputTokenCeiling: 16, env: { [DEFAULT_CASH_KEY_ENV]: "fixture" }, fetchImpl,
  });
}

async function runReplayPhase(input: ReplayInput, phase: ReplayPhase, stop: Stop): Promise<void> {
  const respond = async () => new Response(JSON.stringify({ usage: { prompt_tokens: 40, completion_tokens: 1 } }));
  const stopAtTransport = async () => stop();
  const spend = async () => {
    if (phase === "second-send") {
      const first = await sendFixtureCash(input.root, input.deployed[0].model, respond);
      if (!first.ok) throw new Error("fixture could not buy its first request: " + first.reason);
    }
    const result = await sendFixtureCash(input.root, input.deployed[0].model, stopAtTransport);
    throw new Error("fixture never reached cash transport: " + (result.ok ? "succeeded" : result.reason));
  };
  if (phase === "later-send-after-refusals" || phase === "complete-after-refusals") {
    const refused = input.deployed[0].model;
    await runDeploymentBakeoff({
      ...input,
      replay: async (candidates) => candidates.map((candidate) => ({
        ...scoreCandidate(candidate, 1, [], 0),
        ...(candidate.model === refused ? { status: "partial", refusal: "fleet" } : {}),
      })),
      judgeReplay: async (model) => {
        if (model.model === refused) return [{ roles: [], row: {
          corpus: "machine-judge-probes", outcome: "stopped", reason: "rate-limited", sent: 0, rejected: 0,
          median_case_settled_usd: null, settled_usd: 0,
        } }];
        const result = await sendFixtureCash(input.root, model.model,
          phase === "complete-after-refusals" ? respond : stopAtTransport);
        if (!result.ok) throw new Error("fixture could not buy the later judge request: " + result.reason);
        return [{ roles: [], row: {
          corpus: "machine-judge-probes", outcome: "finished", sent: 1, rejected: 0,
          median_case_settled_usd: 0.001, settled_usd: 0.001,
        } }];
      },
    });
  } else {
    await runDeploymentBakeoff({
      ...input,
      replay: phase === "before-send" ? async () => stop() : phase.startsWith("judge-") ? undefined : spend,
      judgeReplay: phase === "judge-before-send" ? async () => stop() : phase === "judge-send" ? spend : async () => [],
    });
  }
}

/** Replay the durable bytes from the interruption boundary after the fixture's live locks unwind. */
async function captureCheckpoint(input: Pick<ReplayInput, "root" | "stateDir">, run: (stop: Stop) => Promise<unknown>): Promise<void> {
  const captured = mkdtempSync(join(input.root, "checkpoint-"));
  const durable = join(captured, "state");
  let reached = false;
  const stop = () => {
    cpSync(input.stateDir, durable, { recursive: true, filter: (path) => !path.endsWith(".lock") });
    reached = true;
    // Give the direct judge loop a refusal that ends the live replay after the snapshot.
    throw new OpenWeightAllowanceExhaustedError({ limit: "fleet", committedUsd: 25, capUsd: 25, wantUsd: 0.01,
      utcDay: new Date().toISOString().slice(0, 10) });
  };
  await run(stop);
  assert.ok(reached, "the fixture must reach the interruption boundary");
  renameSync(input.stateDir, join(captured, "after-unwind"));
  renameSync(durable, input.stateDir);
}

const runReplayCheckpoint: ReplayDriver = (input, phase) => phase === "complete-after-refusals"
  ? runReplayPhase(input, phase, () => assert.fail("a completed replay must never stop"))
  : captureCheckpoint(input, (stop) => runReplayPhase(input, phase, stop));

type AbruptFixture =
  | { kind: "replay"; input: ReplayInput; phase: ReplayPhase }
  | { kind: "legacy-draft"; input: ReplayInput; model: string; rows: LedgerLine[] }
  | { kind: "legacy-judge"; input: ReplayInput; model: string };

async function runLegacyDraftBeforeScore(input: ReplayInput, model: string, rows: LedgerLine[], stop: Stop) {
  for (const row of rows) appendLedger(join(input.stateDir, "ledger.ndjson"),
    row.step === "measurement_cadence.child" ? { ...row, pid: process.pid } : row, { actor: () => "daemon" });
  await sendFixtureCash(input.root, model, async () => stop(), "inbox-bakeoff");
}

function runLegacyJudgeBeforeScore(input: ReplayInput, model: string, stop: Stop) {
  return replayJudgeCorpus(fixtureCashConfig(input.root), {
    lane: "direct", model, repoRoot: REPO_ROOT, corpus: "machine-judge-probes",
    env: { [DEFAULT_CASH_KEY_ENV]: "fixture" }, upstreamFetch: async () => stop(),
  });
}

const abruptFixtureArg = "--bakeoff-interruption-fixture";
if (process.argv[2] === abruptFixtureArg) {
  const command = JSON.parse(process.argv[3]) as AbruptFixture;
  const stop = () => process.exit(23);
  if (command.kind === "replay") await runReplayPhase(command.input, command.phase, stop);
  else if (command.kind === "legacy-draft") await runLegacyDraftBeforeScore(command.input, command.model, command.rows, stop);
  else await runLegacyJudgeBeforeScore(command.input, command.model, stop);
  process.exit(0);
}

function runAbruptFixture(command: AbruptFixture): number {
  // The clock sweep shifts this process only, so the child has to load the same shift.
  const clockShift = process.env.FK_SHIFT_DAYS ? ["--import", join(REPO_ROOT, "scripts", "clock-shift.mjs")] : [];
  const child = spawnSync(process.execPath, ["--import", "tsx", ...clockShift, fileURLToPath(import.meta.url), abruptFixtureArg, JSON.stringify(command)],
    { cwd: REPO_ROOT, encoding: "utf8", timeout: 30_000 });
  const expectedStatus = command.kind === "replay" && command.phase === "complete-after-refusals" ? 0 : 23;
  assert.equal(child.status, expectedStatus, child.error?.message ?? child.stderr);
  return child.pid;
}

function runReplayChild(input: ReplayInput, phase: ReplayPhase): void {
  runAbruptFixture({ kind: "replay", input, phase });
}

test("a published legacy interruption preserves Claude API overflow hidden by subscription scoring", async (t) => {
  const scenarios = ["api-key", "api-incumbent", "subscription", "no-key", "unlinked-boot", "missing-boot", "no-subscription-arm", "completed",
    "api-unscored", "subscription-unscored", "unrelated-subscription-card", "missing-subscription-claim", "completed-unscored"] as const;
  for (const scenario of scenarios) await t.test(scenario, async (t) => {
    const fixtureInput = fixture(t);
    const subscription = { model: "claude-sonnet-5-5", billing: "subscription", efforts: ["low"], readinessDigest: "sonnet" } as const;
    const hasSubscriptionChallenger = scenario !== "no-subscription-arm" && scenario !== "api-incumbent";
    const input = { ...fixtureInput, deployed: hasSubscriptionChallenger ? [cash, subscription] : [cash],
      incumbent: scenario === "no-subscription-arm" ? { ...incumbent, model: cash.model, billing: "cash" as const } : incumbent };
    const statePath = join(input.stateDir, "bakeoff-trialed.json");
    const path = join(input.stateDir, "ledger.ndjson");
    const started = Date.now() - 60_000;
    const ts = (at: number) => new Date(started + at).toISOString();
    const daemon = { actor: () => "daemon" as const };
    const host = "cadence-host";
    const parentPid = 840;
    const childPid = 841;
    const subscriptionKey = `subscription:${subscription.model}`;
    const claude = scenario === "api-incumbent" ? incumbent : { ...incumbent, id: `${subscriptionKey}:low`, model: subscription.model };
    const unscored = scenario.endsWith("-unscored") || scenario === "unrelated-subscription-card" || scenario === "missing-subscription-claim";
    const exactParentKey = !["subscription", "subscription-unscored", "no-key", "unlinked-boot", "missing-boot"].includes(scenario);
    const protectedTrial = scenario === "api-key" || scenario === "api-incumbent" || scenario === "missing-boot" || scenario === "api-unscored";
    const allowApiKey = scenario !== "subscription";
    const parentEnv = exactParentKey || scenario === "subscription" ? { ANTHROPIC_API_KEY: "fixture-only" } : {};
    const boot = (actor_pid: number, at: number, assertion: Pick<ReturnType<typeof assertCleanBoot>, "billing_mode">) =>
      appendLedger(path, { step: "daemon.boot", task_id: "DAEMON", lane: "daemon", run_id: `DAEMON-${started + at}`,
        host, actor_pid, ts: ts(at), ...assertion }, daemon);
    if (scenario === "unlinked-boot") boot(parentPid + 2, 0, assertCleanBoot({ ANTHROPIC_API_KEY: "fixture-only" }, true));
    if (scenario !== "missing-boot") boot(parentPid, 1, assertCleanBoot(parentEnv, allowApiKey));
    appendLedger(path, { step: "measurement_cadence.child", task_id: "DAEMON", lane: "daemon",
      run_id: `MEASUREMENT-CADENCE-CHILD-${started + 2}`, outcome: "started", pid: childPid, attempt: 1,
      host, actor_pid: parentPid, ts: ts(2) }, daemon);
    const replay = { run_id: `BAKEOFF-${started + 10}`, host, actor_pid: childPid, task_id: "inbox-bakeoff", lane: "inbox-bakeoff" };
    appendLedger(path, { ...replay, step: "worktree.add", ts: ts(11) }, daemon);
    const writeClaudeScore = (at: number): void => {
      const childEnv = buildWorkerEnv({}, parentEnv, { allowApiKey });
      assert.equal(billingMode(Object.keys(childEnv)), exactParentKey ? "api" : "subscription");
      const oldScore = scoreCandidate(claude, 1, [{ step: "inbox.draft_synthesized", extra: { cost_usd: 0.02 } }], 5);
      assert.equal(oldScore.cashUsd, 0);
      assert.equal(oldScore.notionalUsd, 0.02);
      appendLedger(path, { ...oldScore, ...replay, step: "inbox.bakeoff", model: claude.model, ts: ts(at) }, daemon);
    };
    if (scenario === "api-incumbent") writeClaudeScore(12);
    for (const [index, candidate] of deploymentCandidates([cash], input.incumbent).slice(1).entries()) {
      appendLedger(path, { ...scoreCandidate(candidate, 1, [], 0), ...replay, step: "inbox.bakeoff",
        model: cash.model, status: "partial", refusal: "fleet", ts: ts(13 + index) }, daemon);
    }
    if (hasSubscriptionChallenger && !unscored) writeClaudeScore(20);
    if (scenario === "completed" || scenario === "completed-unscored") appendLedger(path, { step: "knowledge.measured", task_id: "knowledge-measurement",
      lane: "measurement-cadence", host, actor_pid: childPid, run_id: `KNOWLEDGE-MEASUREMENT-${started + 30}`, ts: ts(31) }, daemon);
    const claimed = hasSubscriptionChallenger ? [cashKey, subscriptionKey] : [cashKey];
    const trialed = scenario === "missing-subscription-claim" ? [cashKey] : claimed;
    writeFileSync(statePath, JSON.stringify({ trialed, readinessDigests: { [cashKey]: cash.readinessDigest } }));
    const report = (id: string, models: string[]) => ({ id: `bakeoff:${id}`,
      summary: `Deployment bake-off interrupted for ${models.join(", ")}. No completed table is available. Re-run manually to measure it; routing is unchanged.`,
      evidenceAnchors: [] });
    const cardId = "10317720-4907-456a-b2f1-a68ae7f6378d";
    const reports = scenario === "unrelated-subscription-card"
      ? [report(cardId, [cashKey]), report("10317720-4907-456a-b2f1-a68ae7f6378e", [subscriptionKey])]
      : [report(cardId, claimed)];
    writeFileSync(join(input.stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: reports }));
    let retried = false;
    await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
      retried = candidates.some((candidate) => candidate.model === cash.model);
      return candidates.map((candidate) => scoreCandidate(candidate, 1, [], 0));
    } });
    assert.equal(retried, !protectedTrial);
    if (protectedTrial) {
      const state = readBakeoffTrialState(input.stateDir);
      assert.ok(state.trialed.includes(cashKey));
      assert.equal(state.readinessDigests?.[cashKey], cash.readinessDigest);
    }
  });
});

function proposals(stateDir: string) {
  return loadProposalRegistry(join(stateDir, "inbox-proposals.json"));
}

async function assertUnpaidRecovery(t: TestContext, replay: ReplayDriver) {
  const input = fixture(t);
  const other = { ...cash, model: "gpt-6.1-terra" };
  const otherKey = `cash:${other.model}`;
  input.deployed.push(other);
  const priorRefusalAt = new Date(Date.now() - 86_400_000).toISOString();
  writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
    trialed: [cashKey], readinessDigests: { [cashKey]: cash.readinessDigest },
    judgeReplayedAt: { [judgeKey]: priorRefusalAt },
  }));
  await replay(input, "before-send");
  // An old rotation could not contain this claim, even if unreadable. A recent row for
  // another run must not count as this claim's reservation.
  writeFileSync(join(input.stateDir, "ledger.2000-01-01T00-00-00-000Z.ndjson.gz"), "unreadable old archive");
  writeFileSync(join(input.stateDir, "ledger.ndjson"), JSON.stringify({
    step: "inbox.bakeoff_cash_reserved", run_id: "bakeoff:other-run", ts: new Date().toISOString(),
  }) + "\n");
  assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, [cashKey, otherKey]);
  assert.deepEqual(readBakeoffTrialState(input.stateDir).judgeTrialed, [cashKey, judgeKey, otherKey]);
  const attempts: string[] = [];
  const pass = () => runDeploymentBakeoff({ ...input,
    replay: async (candidates) => {
      attempts.push(...candidates.slice(1).map(({ model }) => model));
      return candidates.map((candidate) => scoreCandidate(candidate, 1, [], 0));
    },
    judgeReplay: async (model) => { attempts.push(model.model); return []; },
  });
  assert.deepEqual(await pass(), []);
  assert.equal(attempts.length, 0);
  assert.deepEqual(proposals(input.stateDir), []);
  const recovered = readBakeoffTrialState(input.stateDir);
  assert.equal(recovered.pending, undefined);
  assert.deepEqual(recovered.trialed, [cashKey], "the judge-only claim did not retire a previously measured inbox arm");
  assert.deepEqual(recovered.readinessDigests, { [cashKey]: cash.readinessDigest });
  assert.deepEqual(recovered.judgeTrialed, []);
  assert.deepEqual(recovered.judgeDigests, {});
  assert.equal((await pass()).length, 1);
  assert.ok(attempts.includes(other.model));
  assert.ok(attempts.includes(judged.model));

  for (const [reason, priorDigest] of [["staleness", cash.readinessDigest], ["a changed readiness digest", "older-price"]] as const) {
    await t.test(`an unpaid judge refresh triggered by ${reason} restores the earlier paid checkpoint`, async (t) => {
      const { stateDir, ...base } = fixture(t);
      const role = "verify-human";
      const trial = { ...base, stateDir, deployed: [cash], judgeReplayRoles: [role] };
      const now = Date.now();
      const finishedAt = new Date(now - 8 * 86_400_000).toISOString();
      const replayedAt = new Date(now - (reason === "staleness" ? 9 : 1) * 86_400_000).toISOString();
      const before = {
        trialed: [cashKey], readinessDigests: { [cashKey]: cash.readinessDigest },
        judgeTrialed: [cashKey], judgeDigests: { [cashKey]: priorDigest }, judgeReplayedAt: { [cashKey]: replayedAt },
      };
      writeFileSync(join(stateDir, "bakeoff-trialed.json"), JSON.stringify(before));
      const figures = { corpus: "machine-judge-probes", sent: 12, rejected: 0, medianCaseUsd: 0.002, finishedAt };
      recordJudgeReplayFigures(stateDir, role, cashKey, figures);

      await replay(trial, "judge-before-send");
      const claim = readBakeoffTrialState(stateDir);
      assert.deepEqual(claim.pending?.recovery?.judgeKeys, [cashKey]);
      assert.equal(claim.judgeDigests?.[cashKey], cash.readinessDigest);
      assert.notEqual(claim.judgeReplayedAt?.[cashKey], replayedAt);

      let replays = 0;
      const pass = () => runDeploymentBakeoff({ ...trial, judgeReplay: async () => { replays++; return []; } });
      assert.deepEqual(await pass(), []);
      assert.deepEqual(readBakeoffTrialState(stateDir), before);
      assert.deepEqual(readJudgeShadowPoolRecord(stateDir).replays[role]?.[cashKey], figures);
      assert.deepEqual(proposals(stateDir), []);
      assert.equal(replays, 0);
      assert.equal((await pass()).length, 1);
      assert.equal(replays, 1);
    });
  }
  await t.test("an unpaid draft refresh restores the earlier priced checkpoint", async (t) => {
    const input = { ...fixture(t), deployed: [cash] };
    const before = {
      trialed: [cashKey], readinessDigests: { [cashKey]: "earlier-pricing" }, draftFleetRefusalReconciliation: true,
      judgeTrialed: [cashKey], judgeDigests: { [cashKey]: cash.readinessDigest },
    };
    writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify(before));

    await replay(input, "before-send");
    const claim = readBakeoffTrialState(input.stateDir);
    assert.deepEqual(claim.pending?.recovery?.inboxKeys, [cashKey]);
    assert.deepEqual(claim.pending?.recovery?.judgeKeys, []);
    assert.equal(claim.readinessDigests?.[cashKey], cash.readinessDigest);

    let replays = 0;
    const pass = () => runDeploymentBakeoff({ ...input, replay: async (candidates) => {
      replays++;
      return candidates.map((candidate) => scoreCandidate(candidate, 1, [], 0));
    } });
    assert.deepEqual(await pass(), []);
    assert.deepEqual(readBakeoffTrialState(input.stateDir), before);
    assert.deepEqual(proposals(input.stateDir), []);
    assert.equal(replays, 0);
    assert.equal((await pass()).length, 1);
    assert.equal(replays, 1);
  });
  assert.deepEqual(recovered.judgeReplayedAt, { [judgeKey]: priorRefusalAt });
}

test("an interrupted bake-off that spent nothing puts its models back in the untrialed set",
  (t) => assertUnpaidRecovery(t, runReplayCheckpoint));
test("unpaid draft and judge claims recover after actual child exits",
  (t) => assertUnpaidRecovery(t, runReplayChild));

test("legacy pending trials keep their claims when the prior judge or draft state is unknown", async (t) => {
  for (const lane of ["draft", "judge"]) {
    await t.test(lane, async (t) => {
      const input = fixture(t);
      const started = new Date().toISOString();
      const prior = {
        trialed: [cashKey], readinessDigests: { [cashKey]: cash.readinessDigest },
        judgeTrialed: [cashKey], judgeDigests: { [cashKey]: cash.readinessDigest }, judgeReplayedAt: { [cashKey]: started },
      };
      const pending = { id: "bakeoff:legacy", models: [cashKey], recovery: {
        inboxKeys: lane === "draft" ? [cashKey] : [],
        judgeKeys: lane === "judge" ? [cashKey] : [],
        since: started, cashReservationObserved: false,
      } };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({ ...prior, pending }));

      const result = await runDeploymentBakeoff(input);
      assert.equal(result[0]?.id, pending.id);
      assert.match(result[0]!.summary, /interrupted/);
      assert.deepEqual(readBakeoffTrialState(input.stateDir), {
        ...prior, ...(lane === "draft" ? { draftFleetRefusalReconciliation: [cashKey] } : {}),
      });
    });
  }
});

test("a pending trial cannot restore a checkpoint for a different model key", async (t) => {
  const input = fixture(t);
  const path = join(input.stateDir, "bakeoff-trialed.json");
  const raw = JSON.stringify({
    trialed: [cashKey],
    pending: { id: "bakeoff:mismatched-checkpoint", models: [cashKey], recovery: {
      inboxKeys: [cashKey], judgeKeys: [], previousInbox: [{ id: judgeKey, trialed: true }],
      previousJudges: [], since: new Date().toISOString(), cashReservationObserved: false,
    } },
  });
  writeFileSync(path, raw);
  await assert.rejects(runDeploymentBakeoff(input), /bake-off trial history is unreadable/);
  assert.equal(readFileSync(path, "utf8"), raw);
  assert.deepEqual(proposals(input.stateDir), []);
});

async function assertPaidRecovery(t: TestContext, abruptExit: boolean) {
  const replay = abruptExit ? runReplayChild : runReplayCheckpoint;
  for (const phase of ["draft-send", "judge-send", "second-send"] as const) {
    await t.test(phase, async (t) => {
      const input = fixture(t);
      await replay(input, phase);
      const before = readBakeoffTrialState(input.stateDir);
      assert.ok(before.pending);
      assert.equal(before.pending.recovery?.cashReservationObserved, true);
      const ledger = readFileSync(join(input.stateDir, "ledger.ndjson"), "utf8");
      const reserved = ledger.trim().split("\n").map((line) => JSON.parse(line))
        .filter((row) => row.step === "inbox.bakeoff_cash_reserved");
      assert.equal(reserved.length, 1, "the first paid reservation is enough to fence recovery");
      assert.equal(reserved[0].run_id, before.pending.id);
      const [proposal] = await runDeploymentBakeoff(input);
      assert.equal(proposal?.id, before.pending.id);
      assert.match(proposal!.summary, /interrupted/);
      assert.deepEqual(proposals(input.stateDir), [proposal]);
      const recovered = readBakeoffTrialState(input.stateDir);
      assert.equal(recovered.pending, undefined);
      assert.deepEqual(recovered.trialed, before.trialed);
      assert.deepEqual(recovered.judgeTrialed, before.judgeTrialed);
    });
  }

  for (const interrupted of [true, false]) {
    await t.test(interrupted ? "a later paid judge reservation retains both earlier refused claims" : "a completed replay releases both earlier refused claims", async (t) => {
      const refused = { ...cash, model: "gpt-6.1-terra" };
      const refusedKey = `cash:${refused.model}`;
      const input = { ...fixture(t), deployed: [refused, cash] };
      await replay(input, interrupted ? "later-send-after-refusals" : "complete-after-refusals");
      const before = readBakeoffTrialState(input.stateDir);
      const expected = interrupted ? [refusedKey, cashKey] : [cashKey];
      const digests = Object.fromEntries(expected.map((id) => [id, cash.readinessDigest]));
      assert.deepEqual(before.trialed, expected);
      assert.deepEqual(before.judgeTrialed, expected);
      assert.deepEqual(before.readinessDigests, digests);
      assert.deepEqual(before.judgeDigests, digests);
      if (interrupted) {
        assert.ok(before.pending);
        assert.deepEqual(before.pending.recovery?.inboxKeys, expected);
        assert.deepEqual(before.pending.recovery?.judgeKeys, expected);
        assert.equal(before.pending.recovery?.cashReservationObserved, true);
        assert.deepEqual(proposals(input.stateDir), []);
        const [proposal] = await runDeploymentBakeoff(input);
        assert.equal(proposal?.id, before.pending.id);
        assert.match(proposal!.summary, /interrupted/);
        assert.deepEqual(proposals(input.stateDir), [proposal]);
        const recovered = readBakeoffTrialState(input.stateDir);
        assert.equal(recovered.pending, undefined);
        assert.deepEqual(recovered.trialed, expected);
        assert.deepEqual(recovered.judgeTrialed, expected);
        assert.deepEqual(recovered.readinessDigests, digests);
        assert.deepEqual(recovered.judgeDigests, digests);
      } else {
        assert.equal(before.pending, undefined);
        assert.match(proposals(input.stateDir)[0]!.summary, /Compare the new models/);
      }
      const drafts: string[] = [];
      const judges: string[] = [];
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        drafts.push(...candidates.slice(1).map((candidate) => candidate.model));
        return candidates.map((candidate) => scoreCandidate(candidate, 1, [], 0));
      }, judgeReplay: async (model) => { judges.push(model.model); return []; } });
      assert.deepEqual([...new Set(drafts)], interrupted ? [] : [refused.model]);
      assert.deepEqual(judges, interrupted ? [] : [refused.model]);
    });
  }

  await t.test("a legacy cash claim with an ambiguous judge stamp survives publication and reconciliation", async (t) => {
    const input = { ...fixture(t), deployed: [cash] };
    const pending = { id: "bakeoff:legacy-before-first-result", models: [cashKey] };
    const now = Date.now();
    const prior = {
      trialed: [cashKey], readinessDigests: { [cashKey]: cash.readinessDigest },
      judgeTrialed: [cashKey], judgeDigests: { [cashKey]: "legacy-judge-digest" },
      judgeReplayedAt: { [cashKey]: new Date(now).toISOString() },
    };
    // Old mixed claims interrupted before setup and judge-only claims interrupted before a result look identical.
    writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({ ...prior, pending }));
    appendLedger(join(input.stateDir, "ledger.ndjson"), {
      step: "inbox.bakeoff", task_id: "inbox-bakeoff", lane: "inbox-bakeoff",
      run_id: `BAKEOFF-${now - 60_000}`, ts: new Date(now - 59_000).toISOString(),
      candidate: `${cashKey}:off`, model: cash.model, billing: "cash", status: "partial", refusal: "fleet", cashUsd: 0,
    }, { actor: () => "daemon" });
    const [proposal] = await runDeploymentBakeoff(input);
    assert.equal(proposal?.id, pending.id);
    assert.match(proposal!.summary, /interrupted/);
    assert.deepEqual(proposals(input.stateDir), [proposal]);
    assert.equal(readBakeoffTrialState(input.stateDir).pending, undefined);
    let attempted = false;
    await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
      attempted = true;
      return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
    } });
    assert.equal(attempted, false);
    assert.deepEqual(proposals(input.stateDir), [proposal]);
    const { draftFleetRefusalReconciliation, ...after } = readBakeoffTrialState(input.stateDir);
    assert.equal(draftFleetRefusalReconciliation, true);
    assert.deepEqual(after, prior);
  });

  for (const scenario of ["paid-before-score", "partial-sibling", "other-producer-score", "all-scored", "returned-draft",
    "completed-cadence", "split-card", "unrelated-card", "earlier-claim", "sibling-unclaimed"] as const) {
    if (abruptExit && scenario !== "paid-before-score") continue;
    await t.test(`a published legacy interruption preserves unscored cash siblings (${scenario})`, async (t) => {
      const sol = { ...cash, model: "gpt-6.2-sol", efforts: ["low", "medium", "high"] };
      const sibling = scenario === "earlier-claim" ? cash : { ...sol, model: "gpt-6.1-terra" };
      const solKey = `cash:${sol.model}`;
      const siblingKey = `cash:${sibling.model}`;
      const input = { ...fixture(t), deployed: [sol, sibling] };
      const siblingUnclaimed = scenario === "sibling-unclaimed";
      const trialed = siblingUnclaimed ? [solKey] : [solKey, siblingKey];
      const readinessDigests = Object.fromEntries(trialed.map((id) => [id, sol.readinessDigest]));
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({ trialed, readinessDigests }));
      const card = (uuid: string, keys: string[]) => ({ id: `bakeoff:${uuid}`, evidenceAnchors: [],
        summary: `Deployment bake-off interrupted for ${keys.join(", ")}. No completed table is available. Re-run manually to measure it; routing is unchanged.` });
      const cards = [card("96c7137f-4495-4bde-a92d-4f65e6b953bf", scenario === "split-card" ? [solKey]
        : scenario === "unrelated-card" ? [solKey, cashKey] : [solKey, siblingKey])];
      if (scenario === "split-card") cards.push(card("775a137f-4495-4f65-a92d-4f65e6b953bf", [siblingKey]));
      const ledger = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const ts = (offset: number) => new Date(started + offset).toISOString();
      const host = "legacy-draft-sibling-host";
      const run = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff", host, run_id: `BAKEOFF-${started}` };
      const rows: LedgerLine[] = [{
        step: "measurement_cadence.child", outcome: "started", task_id: "DAEMON", lane: "daemon", host,
        actor_pid: 900, attempt: 1, run_id: `MEASUREMENT-CADENCE-CHILD-${started - 100}`, ts: ts(-100),
      }, { ...run, step: "worktree.add", branch: `run-${run.run_id}`, ts: ts(100) }];
      const arms = (model: DeployedModel) => deploymentCandidates([model], incumbent).slice(1);
      for (const [index, candidate] of arms(sol).entries()) rows.push({
        ...scoreCandidate(candidate, 8, [], 0), ...run, step: "inbox.bakeoff", model: sol.model,
        ts: ts(200 + index), status: "partial", refusal: "fleet",
      });
      if (["partial-sibling", "other-producer-score", "all-scored"].includes(scenario)) {
        const siblingArms = scenario === "partial-sibling" ? arms(sibling).slice(0, 1) : arms(sibling);
        for (const [index, candidate] of siblingArms.entries()) rows.push({
          ...scoreCandidate(candidate, 8, [], 0), ...run, step: "inbox.bakeoff", model: sibling.model,
          ts: ts(300 + index), ...(scenario === "other-producer-score" ? { actor_pid: 902 } : {}),
        });
      }
      if (siblingUnclaimed) {
        const refresh = { ...run, run_id: `BAKEOFF-${started + 700}`, actor_pid: 903 };
        rows.push({ ...refresh, step: "worktree.add", branch: `run-${refresh.run_id}`, ts: ts(710) });
        for (const [index, candidate] of arms(sibling).entries()) rows.push({
          ...scoreCandidate(candidate, 8, [], 0), ...refresh, step: "inbox.bakeoff", model: sibling.model,
          ts: ts(720 + index), status: "capacity_shortfall",
        });
      }
      if (scenario === "returned-draft") rows.push({
        step: "judge_replay.finished", task_id: "JUDGE-REPLAY", lane: "direct", host,
        run_id: `judge-replay-${started + 400}-2257137f-4495-4bde-a92d-4f65e6b953bf`, ts: ts(401),
        candidate: "unrelated-judge", settled_usd: 0, held_usd: 0,
      });
      if (scenario === "completed-cadence") rows.push({
        step: "knowledge.measured", task_id: "knowledge-measurement", lane: "measurement-cadence", host,
        run_id: `KNOWLEDGE-MEASUREMENT-${started + 500}`, ts: ts(501),
      });
      if (scenario === "paid-before-score") {
        if (abruptExit) runAbruptFixture({ kind: "legacy-draft", input, model: sibling.model, rows });
        else await captureCheckpoint(input, (stop) => runLegacyDraftBeforeScore(input, sibling.model, rows, stop));
        const allowance = JSON.parse(readFileSync(join(input.stateDir, "openweight-allowance.json"), "utf8"));
        const [held] = Object.values(allowance.reservations) as { settledUsd: number | null; heldUsd: number }[];
        assert.equal(held?.settledUsd, null);
        assert.ok(held && held.heldUsd > 0);
        assert.doesNotMatch(readFileSync(ledger, "utf8"), /gpt-6\.1-terra|judge_replay/);
      } else {
        for (const row of rows) appendLedger(ledger, row.step === "measurement_cadence.child" ? { ...row, pid: 901 }
          : { actor_pid: 901, ...row }, { actor: () => "daemon" });
      }
      writeFileSync(join(input.stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: cards }));
      const attempted = new Set<string>();
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        for (const candidate of candidates.slice(1)) attempted.add(candidate.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 8, [], 0), status: "capacity_shortfall" }));
      } });
      const exposed = ["paid-before-score", "partial-sibling", "other-producer-score", "sibling-unclaimed"].includes(scenario);
      assert.deepEqual([...attempted], siblingUnclaimed ? [sibling.model] : exposed ? [] : [sol.model]);
      const state = readBakeoffTrialState(input.stateDir);
      assert.deepEqual(state.trialed, exposed ? trialed : [siblingKey]);
      assert.equal(state.readinessDigests?.[solKey], exposed ? sol.readinessDigest : undefined);
      assert.equal(state.readinessDigests?.[siblingKey], siblingUnclaimed ? undefined : sibling.readinessDigest);
      const registry = proposals(input.stateDir);
      assert.deepEqual(registry.slice(0, cards.length), cards);
      assert.equal(registry.length, cards.length + (exposed && !siblingUnclaimed ? 0 : 1));
    });
  }

  for (const scenario of ["paid-answer", "held-finish", "reserved-only", "other-process", "replacement", "before-last-score",
    "held-before-result", "decision-preclaim", "decision-preclaim-completed", "no-preclaim", "old-preclaim", "unrelated-preclaim",
    "overwritten-preclaim", "held-without-stamp", "held-with-invalid-stamp"] as const) {
    if (abruptExit && scenario !== "held-before-result") continue;
    await t.test(`a published legacy interruption preserves linked judge exposure (${scenario})`, async (t) => {
      const model = { ...cash, model: "gpt-6.1-terra", efforts: ["low", "medium", "high"] };
      const modelKey = `cash:${model.model}`;
      const input = { ...fixture(t), deployed: [model, judged] };
      const started = Date.now() - 60_000;
      const ts = (offset: number) => new Date(started + offset).toISOString();
      const judgeKeyForRun = scenario === "held-before-result" ? modelKey : judgeKey;
      const completed = scenario === "decision-preclaim-completed";
      const preclaimInRun = ["held-before-result", "decision-preclaim", "decision-preclaim-completed", "unrelated-preclaim"].includes(scenario);
      const beforeResult = ["held-before-result", "decision-preclaim", "no-preclaim", "old-preclaim", "unrelated-preclaim",
        "overwritten-preclaim", "held-without-stamp", "held-with-invalid-stamp"].includes(scenario);
      const judgeHeld = !["no-preclaim", "overwritten-preclaim"].includes(scenario);
      const stamp = ["no-preclaim", "held-without-stamp"].includes(scenario) ? undefined
        : scenario === "held-with-invalid-stamp" ? "unreadable"
          : ts(scenario === "overwritten-preclaim" ? 2000 : preclaimInRun ? -10 : -200);
      const prior = { trialed: [modelKey], readinessDigests: { [modelKey]: model.readinessDigest },
        judgeTrialed: judgeHeld ? [judgeKeyForRun] : [],
        judgeDigests: judgeHeld ? { [judgeKeyForRun]: judged.readinessDigest } : {},
        judgeReplayedAt: stamp === undefined ? {} : { [judgeKeyForRun]: stamp },
      };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify(prior));
      const claimedModels = scenario === "unrelated-preclaim" ? modelKey : `${modelKey}, ${judgeKey}`;
      const card = { id: "bakeoff:96c7137f-4495-4bde-a92d-4f65e6b953bf", evidenceAnchors: [],
        summary: `Deployment bake-off interrupted for ${claimedModels}. No completed table is available. Re-run manually to measure it; routing is unchanged.` };
      writeFileSync(join(input.stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [card] }));
      const ledger = join(input.stateDir, "ledger.ndjson");
      const daemon = { actor: () => "daemon" as const };
      const host = "legacy-cadence-host";
      let pid = 901;
      if (scenario === "held-before-result") {
        // The old judge path reached fetch with only the shared cash reservation persisted.
        if (abruptExit) pid = runAbruptFixture({ kind: "legacy-judge", input, model: model.model });
        else {
          await captureCheckpoint(input, (stop) => runLegacyJudgeBeforeScore(input, model.model, stop));
          pid = process.pid;
        }
        const allowance = JSON.parse(readFileSync(join(input.stateDir, "openweight-allowance.json"), "utf8"));
        const reservations = Object.values(allowance.reservations) as { source: string; settledUsd: number | null; heldUsd: number }[];
        assert.equal(reservations.length, 1);
        assert.equal(reservations[0]?.source, "judge-replay");
        assert.equal(reservations[0]?.settledUsd, null);
        assert.ok(reservations[0]!.heldUsd > 0);
      }
      const launch = (at: number) => appendLedger(ledger, { step: "measurement_cadence.child", outcome: "started",
        task_id: "DAEMON", lane: "daemon", host, pid, actor_pid: 900, attempt: 1,
        run_id: `MEASUREMENT-CADENCE-CHILD-${started + at}`, ts: ts(at) }, daemon);
      launch(-100);
      const run = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff", host, actor_pid: pid, run_id: `BAKEOFF-${started}` };
      appendLedger(ledger, { ...run, step: "worktree.add", branch: `run-${run.run_id}`, ts: ts(100) }, daemon);
      for (const [index, candidate] of deploymentCandidates([model], incumbent).slice(1).entries()) appendLedger(ledger, {
        ...scoreCandidate(candidate, 8, [], 0), ...run, step: "inbox.bakeoff", model: model.model, ts: ts(200 + index),
        status: "partial", refusal: "fleet",
      }, daemon);
      if (scenario === "replacement") launch(500);
      const judge = (at: number, step: "judge_replay.answered" | "judge_replay.finished", fields: Record<string, unknown>) =>
        appendLedger(ledger, { step, task_id: "JUDGE-REPLAY", lane: "direct", host, ts: ts(at + 1),
          run_id: `judge-replay-${started + at}-2257137f-4495-4bde-a92d-4f65e6b953bf`,
          actor_pid: scenario === "other-process" ? 902 : pid, ...fields }, daemon);
      if (scenario === "paid-answer") judge(700, "judge_replay.finished", { candidate: judged.model, settled_usd: 0, held_usd: 0 });
      if (scenario === "held-finish" || scenario === "reserved-only" || completed) judge(1000, "judge_replay.finished", {
        candidate: judged.model, settled_usd: 0, reserved_usd: 0.01, held_usd: scenario === "held-finish" ? 0.01 : 0,
      });
      else if (!beforeResult) judge(scenario === "before-last-score" ? 201 : 1000, "judge_replay.answered", {
        model: judged.model, result: "succeeded", settled_usd: 0.01,
      });
      if (completed) appendLedger(ledger, { step: "knowledge.measured", task_id: "knowledge-measurement", lane: "measurement-cadence",
        run_id: `KNOWLEDGE-MEASUREMENT-${started + 1500}`, host, actor_pid: pid, ts: ts(1501) }, daemon);
      if (beforeResult) assert.doesNotMatch(readFileSync(ledger, "utf8"), /judge_replay\.(answered|finished)/);
      let attempted = false;
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === model.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 8, [], 0), status: "capacity_shortfall" }));
      } });
      const exposed = ["paid-answer", "held-finish", "held-before-result", "decision-preclaim", "overwritten-preclaim",
        "held-without-stamp", "held-with-invalid-stamp"].includes(scenario);
      assert.equal(attempted, !exposed);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(modelKey), exposed);
      assert.equal(state.readinessDigests?.[modelKey], exposed ? model.readinessDigest : undefined);
      assert.deepEqual(state.judgeTrialed, prior.judgeTrialed);
      assert.deepEqual(state.judgeDigests, prior.judgeDigests);
      assert.deepEqual(state.judgeReplayedAt, prior.judgeReplayedAt);
      const registry = proposals(input.stateDir);
      assert.deepEqual(registry.find(({ id }) => id === card.id), card);
      if (exposed) assert.equal(registry.length, 1);
    });
  }
}

test("an interrupted bake-off that spent something stays trialed and is published as interrupted",
  (t) => assertPaidRecovery(t, false));
test("modern and legacy paid claims recover after actual child exits",
  (t) => assertPaidRecovery(t, true));

test("recovery finds a reserved call in an archive for its own pending id", async (t) => {
  for (const name of ["ledger.1.ndjson.gz", "ledger.2026-99-03T00-00-00-000Z.ndjson.gz"]) {
    await t.test(name, async (t) => {
      const input = fixture(t);
      runReplayChild(input, "before-send");
      const before = readBakeoffTrialState(input.stateDir);
      assert.ok(before.pending);
      const row = { step: "inbox.bakeoff_cash_reserved", run_id: before.pending.id, ts: new Date().toISOString() };
      writeFileSync(join(input.stateDir, name), gzipSync(JSON.stringify(row) + "\n"));
      const [proposal] = await runDeploymentBakeoff(input);
      assert.equal(proposal?.id, before.pending.id);
      assert.match(proposal!.summary, /interrupted/);
      assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, before.trialed);
    });
  }
});

test("the durable reservation fence survives ledger rotation", async (t) => {
  const input = fixture(t);
  runReplayChild(input, "draft-send");
  const before = readBakeoffTrialState(input.stateDir);
  assert.ok(before.pending);
  assert.equal(before.pending.recovery?.cashReservationObserved, true);
  const live = join(input.stateDir, "ledger.ndjson");
  writeFileSync(join(input.stateDir, "ledger.1.ndjson.gz"), gzipSync(readFileSync(live)));
  unlinkSync(live);
  const [proposal] = await runDeploymentBakeoff(input);
  assert.equal(proposal?.id, before.pending.id);
  assert.match(proposal!.summary, /interrupted/);
  assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, before.trialed);
});

test("an interrupted bake-off with an unread ledger keeps its claim", async (t) => {
  const input = fixture(t);
  runReplayChild(input, "before-send");
  writeFileSync(join(input.stateDir, "ledger.1.ndjson.gz"), "unreadable archive");
  const before = readBakeoffTrialState(input.stateDir);
  const [proposal] = await runDeploymentBakeoff(input);
  assert.match(proposal!.summary, /interrupted/);
  assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, before.trialed);
});

test("an interrupted publication keeps its manual decision when the ledger becomes readable", async (t) => {
  for (const registryWritten of [false, true]) {
    await t.test(registryWritten ? "registry row already landed" : "registry write still pending", async (t) => {
      const input = fixture(t);
      runReplayChild(input, "before-send");
      const before = readBakeoffTrialState(input.stateDir);
      const registry = join(input.stateDir, "inbox-proposals.json");
      const archive = join(input.stateDir, "ledger.1.ndjson.gz");
      writeFileSync(archive, "temporarily unreadable archive");
      mkdirSync(registry);
      await assert.rejects(runDeploymentBakeoff(input), { code: "EISDIR" });
      const pending = readBakeoffTrialState(input.stateDir).pending;
      assert.equal(pending?.id, before.pending?.id);

      rmdirSync(registry);
      unlinkSync(archive);
      const existing = pending!.proposal ?? {
        id: pending!.id, summary: "Previously published manual recovery", evidenceAnchors: [],
      };
      if (registryWritten) writeFileSync(registry, JSON.stringify({ proposals: [existing] }));

      const [finished] = await runDeploymentBakeoff(input);
      assert.equal(finished?.id, pending?.id);
      assert.match(finished!.summary, /interrupted/);
      assert.deepEqual(finished, pending!.proposal, "the manual decision survived the registry failure");
      assert.deepEqual(proposals(input.stateDir), [registryWritten ? existing : finished]);
      const recovered = readBakeoffTrialState(input.stateDir);
      assert.equal(recovered.pending, undefined);
      assert.deepEqual(recovered.trialed, before.trialed);
      assert.deepEqual(recovered.judgeTrialed, before.judgeTrialed);
    });
  }
});

test("an unreadable reservation row with no recoverable run id keeps the trial claimed", async (t) => {
  const input = fixture(t);
  runReplayChild(input, "before-send");
  writeFileSync(join(input.stateDir, "ledger.ndjson"), '{"step":"inbox.bakeoff_cash_reserved","run_id":');
  const before = readBakeoffTrialState(input.stateDir);
  const [proposal] = await runDeploymentBakeoff(input);
  assert.match(proposal!.summary, /interrupted/);
  assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, before.trialed);
});

test("a bake-off arm refused by the fleet allowance at zero spend leaves its model untrialed", async (t) => {
  for (const [refusal, cost, held] of [
    ["fleet", 0, undefined], ["fleet", 0, 0], ["fleet", 0.01, 0], ["fleet", 0, 0.01], ["foundry-claude", 0, 0],
  ] as const) {
    await t.test(`${refusal}/${cost}/${held}`, async (t) => {
      const input = fixture(t);
      await runDeploymentBakeoff({ ...input,
        replay: async (candidates) => candidates.map((candidate) => ({
          ...scoreCandidate(candidate, 1, [], 0),
          ...(candidate.billing === "cash" ? { status: "partial", refusal, cashUsd: cost, cashHeldUsd: held } as const : {}),
        })),
      });
      const retried = refusal === "fleet" && cost === 0 && !held;
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(cashKey), !retried);
      assert.equal(state.readinessDigests?.[cashKey], retried ? undefined : cash.readinessDigest);
    });
  }

  const multiEffort = { ...cash, model: "gpt-6.1-terra", efforts: ["low", "medium", "high"] };
  const multiKey = `cash:${multiEffort.model}`;
  await t.test("a paid effort does not prevent a zero-spend refused sibling from requeuing the deployment", async (t) => {
    const input = { ...fixture(t), deployed: [multiEffort] };
    const attempted: string[] = [];
    const replay = () => runDeploymentBakeoff({ ...input, replay: async (candidates) => candidates.map((candidate) => {
      attempted.push(candidate.id);
      const scored = scoreCandidate(candidate, 1, [], 0);
      if (candidate.id === `${multiKey}:off`) return { ...scored, cashUsd: 0.01 };
      if (candidate.id === `${multiKey}:low`) return { ...scored, status: "partial", refusal: "fleet", cashHeldUsd: 0 };
      return candidate.billing === "cash" ? { ...scored, status: "capacity_shortfall" } : scored;
    }) });
    await replay();
    assert.ok(attempted.includes(`${multiKey}:off`));
    assert.ok(attempted.includes(`${multiKey}:low`));
    const state = readBakeoffTrialState(input.stateDir);
    assert.equal(state.trialed.includes(multiKey), false);
    assert.equal(state.readinessDigests?.[multiKey], undefined);
    assert.equal((await replay()).length, 1);
    assert.equal(attempted.filter((candidate) => candidate === `${multiKey}:low`).length, 2);
  });

  for (const [existing, laterComplete] of [[false, false], [false, true], [true, false], [true, true]]) {
    await t.test(`${existing ? "upgrade" : "restore"} ${laterComplete ? "keeps a later completed replay" : "requeues the mixed replay"}`, async (t) => {
      const input = { ...fixture(t), deployed: [multiEffort] };
      const otherKey = "cash:gpt-6.1";
      const other = {
        trialed: [otherKey], readinessDigests: { [otherKey]: "unrelated-draft" },
        judgeTrialed: [multiKey], judgeDigests: { [multiKey]: "judge-digest" },
        judgeReplayedAt: { [multiKey]: "2026-12-01T00:00:00.000Z" },
      };
      if (existing) writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        ...other, trialed: [otherKey, multiKey],
        readinessDigests: { ...other.readinessDigests, [multiKey]: multiEffort.readinessDigest },
      }));
      const active = join(input.stateDir, "ledger.ndjson");
      const runStart = Date.now() - 60_000;
      const runId = `BAKEOFF-${runStart}`;
      const nextRunId = `BAKEOFF-${runStart + 20_000}`;
      const write = (run_id: string, effort: string, fields: Record<string, unknown> = {}) =>
        appendLedger(active, { step: "inbox.bakeoff", run_id, task_id: "inbox-bakeoff",
          billing: "cash", model: multiEffort.model, candidate: `${multiKey}:${effort}`, cashUsd: 0.01, ...fields });
      write(runId, "off");
      writeFileSync(join(input.stateDir, "ledger.1.ndjson.gz"), gzipSync(readFileSync(active)));
      unlinkSync(active);
      if (laterComplete) {
        for (const effort of ["off", ...multiEffort.efforts]) write(nextRunId, effort);
      }
      // An overlapping cadence replay may write an older arm after the newer run finishes.
      write(runId, "low", { status: "partial", refusal: "fleet", cashUsd: 0, cashHeldUsd: 0 });
      let attempted = false;
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === multiEffort.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
      } });
      assert.equal(attempted, !laterComplete);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), laterComplete);
      if (existing) {
        assert.equal(state.readinessDigests?.[multiKey], laterComplete ? multiEffort.readinessDigest : undefined);
        assert.ok(state.trialed.includes(otherKey));
        assert.equal(state.readinessDigests?.[otherKey], other.readinessDigests[otherKey]);
        assert.deepEqual(state.judgeTrialed, other.judgeTrialed);
        assert.deepEqual(state.judgeDigests, other.judgeDigests);
        assert.deepEqual(state.judgeReplayedAt, other.judgeReplayedAt);
      }
    });
  }

  for (const cadenceRefused of [false, true]) {
    await t.test(cadenceRefused ? "a newer manual success does not keep a refused cadence claim"
      : "a newer manual fleet refusal does not clear a completed cadence claim", async (t) => {
      const input = { ...fixture(t), deployed: [multiEffort] };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [multiKey], readinessDigests: { [multiKey]: multiEffort.readinessDigest },
      }));
      const active = join(input.stateDir, "ledger.ndjson");
      const row = { step: "inbox.bakeoff", task_id: "inbox-bakeoff", lane: "inbox-bakeoff", billing: "cash" } as const;
      const refused = { status: "partial", refusal: "fleet", cashUsd: 0, cashHeldUsd: 0 };
      const started = Date.now() - 60_000;
      appendLedger(active, { ...row, run_id: `BAKEOFF-${started}`, model: multiEffort.model,
        candidate: `${multiKey}:low`, ...(cadenceRefused ? refused : { cashUsd: 0.01 }) });
      // The manual command is written by the same logger, but has preset candidates and no model field.
      const manual = { actor: () => "operator_human" as const };
      const manualRun = { ...row, run_id: `BAKEOFF-${started + 20_000}` };
      appendLedger(active, { ...manualRun, step: "worktree.add" }, manual);
      appendLedger(active, { ...manualRun, candidate: `cash-${multiEffort.model}-low`,
        ...(cadenceRefused ? { cashUsd: 0.01 } : refused) }, manual);
      let attempted = false;
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === multiEffort.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
      } });
      assert.equal(attempted, cadenceRefused);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), !cadenceRefused);
      assert.equal(state.readinessDigests?.[multiKey], cadenceRefused ? undefined : multiEffort.readinessDigest);
    });
  }

  for (const sameProducer of [true, false]) {
    await t.test(sameProducer ? "a later Terra score proves its run passed Sol in cadence order"
      : "Terra scores from a different process cannot establish progress for a worktree", async (t) => {
      const sol = { ...multiEffort, model: "gpt-6.2-sol", readinessDigest: "sol-digest" };
      const solKey = `cash:${sol.model}`;
      const input = { ...fixture(t), deployed: [sol, multiEffort] };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [solKey, multiKey], readinessDigests: { [solKey]: sol.readinessDigest, [multiKey]: multiEffort.readinessDigest },
      }));
      const active = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 172_800_000;
      const daemon = { actor: () => "daemon" as const };
      const writeCadence = (model: DeployedModel, at: number, refused: boolean, actorPid: number) => {
        const row = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff", run_id: `BAKEOFF-${at}` };
        appendLedger(active, { ...row, step: "worktree.add", branch: `run-${row.run_id}`, actor_pid: 811,
          ts: new Date(at + 100).toISOString() }, daemon);
        for (const [index, candidate] of deploymentCandidates([model], incumbent).entries()) {
          appendLedger(active, { ...scoreCandidate(candidate, 8, [], 0), ...row, step: "inbox.bakeoff",
            actor_pid: actorPid, model: candidate.model, ts: new Date(at + 300 + index).toISOString(),
            ...(candidate.id === "incumbent" ? {} : refused ? { status: "partial", refusal: "fleet" } : { cashUsd: 0.01 }),
          }, daemon);
        }
      };
      writeCadence(sol, started, true, 811);
      writeCadence(multiEffort, started + 86_400_000, false, sameProducer ? 811 : 812);
      let attempted: string[] = [];
      const pass = () => runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = [...new Set(candidates.slice(1).map((candidate) => candidate.model))];
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 8, [], 0), status: "capacity_shortfall" }));
      } });
      await pass();
      assert.deepEqual(attempted, sameProducer ? [sol.model] : []);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(solKey), !sameProducer);
      assert.equal(state.readinessDigests?.[solKey], sameProducer ? undefined : sol.readinessDigest);
      assert.ok(state.trialed.includes(multiKey));
    });
  }

  for (const scenario of ["matched-finished", "matched-answered", "scores-only", "no-launch", "other-pid", "other-host",
    "reused-pid", "new-child-epoch", "daemon-boot", "judge-before-score", "other-worktree",
    "adopted-once", "adopted-twice", "missing-first-adoption", "wrong-parent", "wrong-attempt", "wrong-run",
    "stale-adoption", "late-adoption", "late-adoption-before-next-boot", "late-adoption-after-next-boot",
    "late-adoption-after-replacement", "boot-reuses-child-pid", "adopted-then-replaced", "retired-matched",
    "retired-no-judge", "retired-hyphenated-score", "retired-wrong-lane", "retired-noncash", "retired-other-producer"] as const) {
    await t.test(`an earlier-ranked run needs a joined child completion receipt (${scenario})`, async (t) => {
      const retired = scenario.startsWith("retired-");
      const refusedModel = retired ? multiEffort : { ...multiEffort, model: "gpt-6.2-sol", readinessDigest: "sol-digest" };
      const kimi = { ...multiEffort, model: "Kimi-K3.1-Pro", readinessDigest: "kimi-digest" };
      const refusedKey = `cash:${refusedModel.model}`;
      const kimiKey = `cash:${kimi.model}`;
      const input = { ...fixture(t), deployed: [refusedModel, kimi] };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [refusedKey, kimiKey], readinessDigests: { [refusedKey]: refusedModel.readinessDigest, [kimiKey]: kimi.readinessDigest },
      }));
      const active = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const daemon = { actor: () => "daemon" as const };
      const ts = (at: number) => new Date(at).toISOString();
      const host = "cadence-host";
      const childPid = 841;
      const childRun = `MEASUREMENT-CADENCE-CHILD-${started}`;
      const childReceipt = (at: number, fields: Record<string, unknown> = {}) => appendLedger(active, {
        step: "measurement_cadence.child", task_id: "DAEMON", lane: "daemon", outcome: "started", pid: childPid,
        actor_pid: 840, attempt: 1, run_id: childRun, host, ts: ts(at), ...fields,
      }, daemon);
      const boot = (at: number, parent: number) => appendLedger(active, { step: "daemon.boot", task_id: "DAEMON", lane: "daemon",
        run_id: `DAEMON-${at}`, host, actor_pid: parent, ts: ts(at) }, daemon);
      const adopt = (at: number, parent: number, fields: Record<string, unknown> = {}) => childReceipt(at, {
        actor_pid: parent, outcome: "adopted", ...fields,
      });
      const retiredModel = "DeepSeek-V4.1-Flash";
      const draftReplay = (arms: ReturnType<typeof deploymentCandidates>, at: number, refused: boolean) => {
        const run = { run_id: `BAKEOFF-${at}`, task_id: "inbox-bakeoff", lane: "inbox-bakeoff", host, actor_pid: childPid };
        appendLedger(active, { ...run, step: "worktree.add", branch: `run-${run.run_id}`, ts: ts(at + 100) }, daemon);
        for (const [index, candidate] of arms.entries()) {
          const historicalFields = candidate.model !== retiredModel ? {} : {
            ...(scenario === "retired-hyphenated-score" ? { candidate: candidate.id.replaceAll(":", "-") } : {}),
            ...(scenario === "retired-wrong-lane" ? { lane: "direct" } : {}),
            ...(scenario === "retired-noncash" ? { billing: "decisions" } : {}),
            ...(scenario === "retired-other-producer" ? { actor_pid: childPid + 1 } : {}),
          };
          appendLedger(active, { ...scoreCandidate(candidate, 8, [], 0), ...run, step: "inbox.bakeoff", model: candidate.model,
            ts: ts(at + 200 + index), ...(candidate.id === "incumbent" ? {}
              : refused ? { status: "partial", refusal: "fleet" } : { cashUsd: 0.01 }), ...historicalFields,
          }, daemon);
        }
      };
      draftReplay(deploymentCandidates([refusedModel], incumbent), started - 20_000, true);
      if (scenario !== "no-launch") childReceipt(started);
      // These were the cadence arms before W1-T15593 removed the deployment from the cash catalog.
      const retiredArms = ["off", "low", "medium", "high"].map((effort) => ({
        id: `cash:${retiredModel}:${effort}`, billing: "cash" as const, model: retiredModel,
        label: `cash ${retiredModel} (${effort === "off" ? "thinking off" : effort})`, tools: true,
      }));
      draftReplay(retired ? [incumbent, ...retiredArms] : deploymentCandidates([kimi], incumbent), started + 1000, false);
      // An earlier score can survive an interruption during the next model's first paid send.
      if (scenario === "reused-pid" || scenario === "new-child-epoch") {
        childReceipt(started + 2000, { run_id: `MEASUREMENT-CADENCE-CHILD-${started + 2000}`, pid: scenario === "new-child-epoch" ? 842 : childPid });
      }
      const bootAt = started + 2000;
      const parent = scenario === "boot-reuses-child-pid" ? childPid : 843;
      const lateAdoption = scenario.startsWith("late-adoption");
      if (scenario === "daemon-boot" || lateAdoption) boot(bootAt, parent);
      if (scenario === "other-worktree") appendLedger(active, {
        step: "worktree.add", task_id: "inbox-bakeoff", lane: "inbox-bakeoff",
        run_id: `BAKEOFF-${bootAt}`, branch: `run-BAKEOFF-${bootAt}`, host, actor_pid: childPid, ts: ts(bootAt + 10),
      }, daemon);
      if (scenario === "stale-adoption") adopt(bootAt - 1, parent);
      if (["adopted-once", "adopted-twice", "missing-first-adoption", "wrong-parent", "wrong-attempt", "wrong-run",
        "stale-adoption", "boot-reuses-child-pid", "adopted-then-replaced"].includes(scenario)) {
        boot(bootAt, parent);
        if (scenario !== "missing-first-adoption" && scenario !== "stale-adoption") adopt(
          bootAt + 10,
          scenario === "wrong-parent" ? 845 : parent,
          scenario === "wrong-attempt" ? { attempt: 2 } : scenario === "wrong-run" ? { run_id: `MEASUREMENT-CADENCE-CHILD-${started - 100}` } : {});
        if (scenario === "adopted-twice" || scenario === "missing-first-adoption") {
          const secondParent = scenario === "missing-first-adoption" ? parent : 844;
          boot(bootAt + 50, secondParent);
          adopt(bootAt + 60, secondParent);
        }
        if (scenario === "adopted-then-replaced") childReceipt(bootAt + 20, {
          actor_pid: parent, outcome: "restarted", attempt: 2, previous_run_id: childRun, previous_pid: childPid,
        });
      }
      if (scenario !== "scores-only" && scenario !== "retired-no-judge") {
        const judgeStarted = scenario === "judge-before-score" ? started + 1150 : started + 3000;
        const answered = scenario === "matched-answered";
        appendLedger(active, { step: answered ? "judge_replay.answered" : "judge_replay.finished", task_id: "JUDGE-REPLAY", lane: "direct",
          run_id: `judge-replay-${judgeStarted}-96c7137f-4495-4bde-a92d-4f65e6b953bf`, ts: ts(judgeStarted + 1),
          host: scenario === "other-host" ? "another-host" : host, actor_pid: scenario === "other-pid" ? 842 : childPid,
          ...(answered ? { model: kimi.model, result: "succeeded" } : { candidate: kimi.model, outcome: "finished" }),
        }, daemon);
      }
      if (lateAdoption) {
        // A running child can emit the judge receipt during the new parent's boot sweeps.
        const adoptionAt = started + 4000;
        if (scenario === "late-adoption-after-next-boot") boot(adoptionAt - 10, parent);
        if (scenario === "late-adoption-after-replacement") childReceipt(adoptionAt - 10, {
          actor_pid: parent, outcome: "restarted", attempt: 2, previous_run_id: childRun, previous_pid: childPid,
        });
        adopt(adoptionAt, parent);
        if (scenario === "late-adoption-before-next-boot") boot(adoptionAt + 10, parent);
      }
      let attempted: string[] = [];
      await runDeploymentBakeoff({ ...input, replay: async (arms) => {
        attempted = [...new Set(arms.slice(1).map((candidate) => candidate.model))];
        return arms.map((candidate) => ({ ...scoreCandidate(candidate, 8, [], 0), status: "capacity_shortfall" }));
      } });
      const retry = ["matched-finished", "matched-answered", "adopted-once", "adopted-twice",
        "late-adoption", "late-adoption-before-next-boot", "retired-matched"].includes(scenario);
      assert.deepEqual(attempted, retry ? [refusedModel.model] : []);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(refusedKey), !retry);
      assert.equal(state.readinessDigests?.[refusedKey], retry ? undefined : refusedModel.readinessDigest);
      assert.ok(state.trialed.includes(kimiKey));
    });
  }

  for (const scenario of ["subscription", "incumbent", "manual", "other-producer", "missing-producer", "unscored"] as const) {
    await t.test(`a later worktree requires its own subscription challenger score (${scenario})`, async (t) => {
      const subscription = { model: "claude-sonnet-5-5", billing: "subscription", efforts: ["low", "medium", "high"] } as const;
      const subscriptionKey = `subscription:${subscription.model}`;
      const input = { ...fixture(t), deployed: [multiEffort, subscription] };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [multiKey, subscriptionKey], readinessDigests: { [multiKey]: multiEffort.readinessDigest },
      }));
      const path = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const worktree = (at: number) => ({ task_id: "inbox-bakeoff", lane: "inbox-bakeoff", run_id: `BAKEOFF-${at}`, actor_pid: 821 });
      const daemon = { actor: () => "daemon" as const };
      const prior = worktree(started);
      appendLedger(path, { ...prior, step: "worktree.add", branch: `run-${prior.run_id}` }, daemon);
      for (const arm of deploymentCandidates([multiEffort], incumbent).slice(1)) appendLedger(path, {
        ...scoreCandidate(arm, 8, [], 0), ...prior, step: "inbox.bakeoff", model: arm.model, status: "partial", refusal: "fleet",
      }, daemon);
      const later = worktree(started + 20_000);
      appendLedger(path, { ...later, step: "worktree.add", branch: `run-${later.run_id}` }, daemon);
      if (scenario !== "unscored") {
        const manual = BAKEOFF_CANDIDATES.find((candidate) => candidate.id === `subscription-${subscription.model}`)!;
        const challenger = deploymentCandidates([subscription], incumbent)[1];
        const candidate = scenario === "incumbent" ? incumbent : scenario === "manual" ? manual : challenger;
        appendLedger(path, { ...scoreCandidate(candidate, 8, [], 0), ...later, step: "inbox.bakeoff",
          ...(scenario === "manual" ? {} : { model: candidate.model }),
          actor_pid: scenario === "missing-producer" ? undefined : scenario === "other-producer" || scenario === "manual" ? 822 : 821,
        }, scenario === "manual" ? { actor: () => "operator_human" } : daemon);
      }
      let attempted: string[] = [];
      await runDeploymentBakeoff({ ...input, replay: async (arms) => {
        attempted = [...new Set(arms.slice(1).map((candidate) => candidate.model))];
        return arms.map((candidate) => ({ ...scoreCandidate(candidate, 8, [], 0), status: "capacity_shortfall" }));
      } });
      const retry = scenario === "subscription";
      assert.deepEqual(attempted, retry ? [multiEffort.model] : []);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), !retry);
      assert.equal(state.readinessDigests?.[multiKey], retry ? undefined : multiEffort.readinessDigest);
      assert.ok(state.trialed.includes(subscriptionKey));
    });
  }

  for (const scenario of ["newer", "earlier-model-scored", "unknown-time", "same-tick-other-process", "same-run", "incomplete-same-run",
    "same-run-no-card", "same-run-unrelated-card", "same-run-held", "same-run-other-paid", "same-run-later-zero", "same-run-judge-receipt",
    "same-run-corrupt-registry", "same-run-shard-card", "same-run-corrupt-shard",
    "same-run-unjoined-paid", "same-run-unjoined-refusal", "same-run-different-paid-producer",
    "older-run", "later-refusal", "cancelled-human", "cancelled-operator-ai", "unknown-actor", "legacy-actor", "operator-without-pid"] as const) {
    await t.test(`legacy published interruption with ${scenario} evidence protects only unresolved claims`, async (t) => {
      const input = { ...fixture(t), deployed: [multiEffort] };
      const active = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const refusalRun = `BAKEOFF-${started}`;
      const refreshDigest = multiEffort.readinessDigest;
      const legacyCard = { id: "bakeoff:96c7137f-4495-4bde-a92d-4f65e6b953bf", evidenceAnchors: [],
        summary: `Deployment bake-off interrupted for ${scenario === "same-run-unrelated-card" ? cashKey : multiKey}. No completed table is available. Re-run manually to measure it; routing is unchanged.` };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [multiKey], readinessDigests: { [multiKey]: refreshDigest },
      }));
      const registry = join(input.stateDir, "inbox-proposals.json");
      const tornRegistry = '{"proposals":[';
      const shardDir = proposalShardDir(registry);
      const shard = join(shardDir, `${encodeURIComponent(legacyCard.id)}.json`);
      if (scenario === "same-run-corrupt-registry") writeFileSync(registry, tornRegistry);
      else if (scenario === "same-run-shard-card" || scenario === "same-run-corrupt-shard") {
        mkdirSync(shardDir);
        writeFileSync(shard, scenario === "same-run-corrupt-shard" ? "{" : JSON.stringify(legacyCard));
      } else if (scenario !== "same-run-no-card") writeFileSync(registry, JSON.stringify({ proposals: [legacyCard] }));
      const row = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff" };
      const daemon = { actor: () => "daemon" as const };
      const isSameRun = scenario.startsWith("same-run") || scenario === "incomplete-same-run";
      const judgeReceipt = scenario === "same-run-judge-receipt" || scenario === "same-run-unjoined-refusal";
      if (judgeReceipt) appendLedger(active, {
        step: "measurement_cadence.child", task_id: "DAEMON", lane: "daemon", outcome: "started",
        run_id: `MEASUREMENT-CADENCE-CHILD-${started - 100}`, actor_pid: 800, pid: 801, attempt: 1,
        ts: new Date(started - 100).toISOString(),
      }, daemon);
      if (isSameRun) {
        appendLedger(active, { ...row, step: "worktree.add", run_id: refusalRun, actor_pid: 801,
          ts: new Date(started + 100).toISOString() }, daemon);
        const separatePaidArm = ["same-run-other-paid", "same-run-unjoined-paid", "same-run-different-paid-producer"].includes(scenario);
        if (separatePaidArm) appendLedger(active, { ...row, step: "inbox.bakeoff", run_id: refusalRun,
          actor_pid: scenario === "same-run-unjoined-paid" ? undefined : scenario === "same-run-different-paid-producer" ? 802 : 801,
          billing: "cash", model: cash.model, candidate: `${cashKey}:off`, cashUsd: 0.01 }, daemon);
        const exposed = scenario === "same-run-held" ? { cashUsd: 0, cashHeldUsd: 0.01 }
          : { cashUsd: separatePaidArm ? 0 : 0.01 };
        appendLedger(active, { ...row, step: "inbox.bakeoff", run_id: refusalRun, actor_pid: 801, billing: "cash",
          model: multiEffort.model, candidate: `${multiKey}:off`, ts: new Date(started + 200).toISOString(), ...exposed }, daemon);
      }
      appendLedger(active, { ...row, step: "inbox.bakeoff", run_id: refusalRun,
        actor_pid: scenario === "same-run-unjoined-refusal" ? undefined : 801, billing: "cash",
        model: multiEffort.model, candidate: `${multiKey}:low`, ts: new Date(started + 300).toISOString(),
        status: "partial", refusal: "fleet", cashUsd: 0 }, daemon);
      writeFileSync(join(input.stateDir, "ledger.1.ndjson.gz"), gzipSync(readFileSync(active)));
      unlinkSync(active);
      const worktreeRun = isSameRun || scenario === "same-tick-other-process" ? refusalRun
        : scenario === "older-run" ? `BAKEOFF-${started - 1000}`
          : scenario === "unknown-time" ? "BAKEOFF-unreadable" : `BAKEOFF-${started + 1000}`;
      const actors: Partial<Record<typeof scenario, LedgerActor>> = {
        "cancelled-human": "operator_human", "cancelled-operator-ai": "operator_ai", "operator-without-pid": "operator_human",
        "unknown-actor": "unknown", "legacy-actor": "operator",
      };
      if (!isSameRun) appendLedger(active, { ...row, step: "worktree.add", run_id: worktreeRun,
        branch: `run-${worktreeRun}`,
        actor_pid: scenario === "operator-without-pid" ? undefined : scenario === "same-tick-other-process" ? 802 : 801,
        ...(scenario === "unknown-time" ? { ts: "unreadable" } : {}),
      }, { actor: () => actors[scenario] ?? "daemon" });
      if (isSameRun && scenario !== "incomplete-same-run") for (const [index, effort] of ["medium", "high"].entries()) appendLedger(active, {
        ...row, step: "inbox.bakeoff", run_id: worktreeRun, actor_pid: 801, billing: "cash",
        model: multiEffort.model, candidate: `${multiKey}:${effort}`, ts: new Date(started + 400 + index).toISOString(),
        status: "partial", refusal: "fleet", cashUsd: 0,
      }, daemon);
      if (judgeReceipt) appendLedger(active, {
        step: "judge_replay.finished", task_id: "JUDGE-REPLAY", lane: "direct", actor_pid: 801, candidate: multiEffort.model,
        run_id: `judge-replay-${started + 1000}-96c7137f-4495-4bde-a92d-4f65e6b953bf`, ts: new Date(started + 1001).toISOString(),
      }, daemon);
      if (scenario === "earlier-model-scored") appendLedger(active, { ...row, step: "inbox.bakeoff", run_id: worktreeRun,
        actor_pid: 801, billing: "cash", model: cash.model, candidate: `${cashKey}:off`, cashUsd: 0.01 }, daemon);
      if (scenario === "later-refusal" || scenario === "same-run-later-zero") appendLedger(active, { ...row, step: "inbox.bakeoff", run_id: `BAKEOFF-${started + 2000}`,
        actor_pid: 801, billing: "cash", model: multiEffort.model, candidate: `${multiKey}:low`,
        status: "partial", refusal: "fleet", cashUsd: 0 }, daemon);
      if (scenario === "same-tick-other-process") appendLedger(active, { ...row, step: "inbox.bakeoff", run_id: worktreeRun,
        actor_pid: 803, billing: "cash", candidate: `cash-${multiEffort.model}-low`, cashUsd: 0.01 }, { actor: () => "operator_human" });
      let attempted = false;
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === multiEffort.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
      } });
      const retry = ["same-run-no-card", "same-run-unrelated-card", "same-run-later-zero", "older-run", "later-refusal",
        "same-run-different-paid-producer", "cancelled-human", "cancelled-operator-ai"].includes(scenario);
      assert.equal(attempted, retry);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), !retry);
      assert.equal(state.readinessDigests?.[multiKey], retry ? undefined : refreshDigest);
      assert.equal(state.pending, undefined);
      if (scenario === "same-run-corrupt-registry") assert.equal(readFileSync(registry, "utf8"), tornRegistry);
      else if (scenario === "same-run-corrupt-shard") assert.equal(readFileSync(shard, "utf8"), "{");
      else assert.deepEqual(proposals(input.stateDir).find(({ id }) => id === legacyCard.id), scenario === "same-run-no-card" ? undefined : legacyCard);
    });
  }

  for (const scenario of ["complete", "other-process", "before-draft", "recycled-child", "before-judge", "malformed",
    "terminal-current", "terminal-next-launch", "terminal-missing", "terminal-overwritten", "terminal-stale-phase", "terminal-wrong-start",
    "terminal-wrong-attempt", "terminal-wrong-pid", "terminal-foreign-host", "terminal-wrong-adoption",
    "terminal-replacement", "terminal-no-measurement",
  ] as const) {
    await t.test(`legacy completed cadence releases a zero-spend refusal with an older interruption card (${scenario})`, async (t) => {
      const input = { ...fixture(t), deployed: [multiEffort] };
      const ledger = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const ts = (offset: number) => new Date(started + offset).toISOString();
      const afterBoot = scenario.startsWith("terminal-");
      const host = afterBoot && scenario !== "terminal-foreign-host" ? hostname() : "legacy-completion-host";
      const pid = 861;
      const daemon = { actor: () => "daemon" as const };
      const childRun = `MEASUREMENT-CADENCE-CHILD-${started - 100}`;
      const launch = (offset: number) => appendLedger(ledger, {
        step: "measurement_cadence.child", task_id: "DAEMON", lane: "daemon", host, pid, actor_pid: 860, attempt: 1,
        outcome: "started", run_id: `MEASUREMENT-CADENCE-CHILD-${started + offset}`, ts: ts(offset),
      }, daemon);
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [multiKey], readinessDigests: { [multiKey]: multiEffort.readinessDigest },
        judgeTrialed: [multiKey], judgeDigests: { [multiKey]: multiEffort.readinessDigest }, judgeReplayedAt: { [multiKey]: ts(-50) },
      }));
      const card = { id: "bakeoff:96c7137f-4495-4bde-a92d-4f65e6b953bf", evidenceAnchors: [],
        summary: `Deployment bake-off interrupted for ${multiKey}. No completed table is available. Re-run manually to measure it; routing is unchanged.` };
      const success = { id: "bakeoff:775a137f-4495-4bde-a92d-4f65e6b953bf", evidenceAnchors: [],
        summary: `Deployment bake-off for ${multiKey}. Compare the new models and thinking levels with the incumbent; the operator picks. Routing is unchanged.` };
      writeFileSync(join(input.stateDir, "inbox-proposals.json"), JSON.stringify({ proposals: [card, success] }));
      launch(-100);
      const run = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff", host, actor_pid: pid, run_id: `BAKEOFF-${started}` };
      appendLedger(ledger, { ...run, step: "worktree.add", branch: `run-${run.run_id}`, ts: ts(100) }, daemon);
      for (const [index, candidate] of deploymentCandidates([multiEffort], incumbent).slice(1).entries()) {
        appendLedger(ledger, { ...scoreCandidate(candidate, 8, [], 0), ...run, step: "inbox.bakeoff",
          model: multiEffort.model, ts: ts(200 + index), status: "partial", refusal: "fleet" }, daemon);
      }
      if (afterBoot) appendLedger(ledger, {
        step: "daemon.boot", task_id: "DAEMON", lane: "daemon", host, actor_pid: 862,
        run_id: `DAEMON-${started + 300}`, ts: ts(300),
      }, daemon);
      if (scenario === "terminal-wrong-adoption") appendLedger(ledger, {
        step: "measurement_cadence.child", task_id: "DAEMON", lane: "daemon", host, pid, actor_pid: 862,
        attempt: 2, outcome: "adopted", run_id: childRun, ts: ts(350),
      }, daemon);
      appendLedger(ledger, { step: "judge_replay.finished", task_id: "JUDGE-REPLAY", lane: "direct", host, actor_pid: pid,
        candidate: multiEffort.model, settled_usd: 0.01, ts: ts(401),
        run_id: `judge-replay-${started + 400}-2257137f-4495-4bde-a92d-4f65e6b953bf` }, daemon);
      if (scenario === "recycled-child") launch(500);
      const measured = scenario === "before-draft" ? 70 : scenario === "before-judge" ? 350 : 600;
      if (scenario !== "terminal-no-measurement") appendLedger(ledger, {
        step: "knowledge.measured", task_id: "knowledge-measurement", lane: "measurement-cadence", host,
        actor_pid: scenario === "other-process" ? pid + 1 : pid,
        run_id: scenario === "malformed" ? "KNOWLEDGE-MEASUREMENT-unknown" : `KNOWLEDGE-MEASUREMENT-${started + measured}`,
        ts: ts(measured) }, daemon);
      if (scenario === "terminal-replacement") launch(625);
      let completeReplacement: (() => Promise<void>) | undefined;
      if (afterBoot && scenario !== "terminal-missing") {
        const statePath = join(input.stateDir, "measurement-cadence-child.json");
        const result = { knowledge: { status: "measured", archiveCount: 0, unread: 0, window: { from: ts(-86_400_000), to: ts(500) } } };
        writeFileSync(statePath, JSON.stringify({
          runId: childRun, pid: scenario === "terminal-wrong-pid" ? pid + 2 : pid,
          attempt: scenario === "terminal-wrong-attempt" ? 2 : 1,
          startedAt: ts(scenario === "terminal-wrong-start" ? 1 : -100), status: "done",
          phase: { verb: "spend_per_merged", at: ts(scenario === "terminal-stale-phase" ? 250 : 650), heapUsedMb: 25, heapLimitMb: 1024 },
          result,
        }));
        if (scenario === "terminal-overwritten") writeFileSync(statePath, JSON.stringify({
          runId: `MEASUREMENT-CADENCE-CHILD-${started + 700}`, pid: 863, attempt: 1, startedAt: ts(700), status: "running",
        }));
        if (scenario === "terminal-next-launch") {
          const runner = measurementCadenceChildRunner({ statePath, spawn: () => 863, isAlive: () => true, clock: fixedClock(started + 700) });
          const replacement = runner.start({ fire: true });
          assert.equal(replacement.kind, "started");
          assert.equal(JSON.parse(readFileSync(statePath, "utf8")).status, "running");
          void replacement.settled?.catch(() => {});
          appendLedger(ledger, {
            step: "measurement_cadence.child", task_id: "DAEMON", lane: "daemon", host, pid: 863, actor_pid: 862,
            attempt: 1, outcome: "started", run_id: `MEASUREMENT-CADENCE-CHILD-${started + 700}`, ts: ts(700),
          }, daemon);
          completeReplacement = async () => {
            assert.equal(await measurementCadenceChildMain(statePath, replacement.runId, async () => {
              noteMeasurementCadencePhase("spend_per_merged");
              return result as MeasurementCadenceRunResult;
            }), 0);
            const recorded = JSON.parse(readFileSync(statePath, "utf8"));
            assert.equal(recorded.status, "done");
            assert.equal(recorded.previousMeasurementCompletion?.runId, childRun);
          };
        }
      }
      let attempted = false;
      const { readMeasurementCadenceCompletions } = await import("#src/lib/measurement-cadence.js");
      await runDeploymentBakeoff({ ...input, readCadenceCompletions: readMeasurementCadenceCompletions, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === multiEffort.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
      } });
      const retry = scenario === "complete" || scenario === "terminal-current" || scenario === "terminal-next-launch";
      assert.equal(attempted, retry);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), !retry);
      assert.equal(state.readinessDigests?.[multiKey], retry ? undefined : multiEffort.readinessDigest);
      assert.deepEqual(proposals(input.stateDir).slice(0, 2), [card, success]);
      await completeReplacement?.();
    });
  }

  for (const scenario of ["explicit-manual", "explicit-cadence", "malformed-mode", "legacy-manual", "legacy-other-producer",
    "legacy-reused-pid", "legacy-unrelated-daemon-boot", "legacy-unattributed-daemon-boot", "legacy-cadence-child", "legacy-child-restart",
    "legacy-unrelated-child-restart", "legacy-child-parent", "legacy-unattributed-child",
    "legacy-competing-cli", "legacy-competing-worktree",
    "legacy-tied-cli", "legacy-unreadable-time", "legacy-cli-help", "legacy-equal-id", "legacy-nonprior-receipt"] as const) {
    await t.test(`an unscored bake-off needs positive manual provenance (${scenario})`, async (t) => {
      const input = { ...fixture(t), deployed: [multiEffort] };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [multiKey], readinessDigests: { [multiKey]: multiEffort.readinessDigest },
      }));
      const ledger = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const ts = (offset: number) => new Date(started + offset).toISOString();
      const host = "bakeoff-host";
      const pid = 831;
      const daemon = { actor: () => "daemon" as const };
      const unknown = { actor: () => "unknown" as const };
      const operator = { actor: () => "operator_human" as const };
      const lane = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff", host, actor_pid: pid };
      appendLedger(ledger, { ...lane, step: "inbox.bakeoff", run_id: `BAKEOFF-${started}`, ts: ts(1), billing: "cash",
        model: multiEffort.model, candidate: `${multiKey}:low`, status: "partial", refusal: "fleet", cashUsd: 0,
      }, daemon);
      const cli = (at: number, verb: string, fields: Record<string, unknown> = {}) => appendLedger(ledger, {
        step: "cli.invoked", task_id: "CLI", run_id: `CLI-${started + at}`, ts: ts(at), verb, argv_shape: ["--sample", "<arg>"],
        host, actor_pid: pid, ...fields,
      }, unknown);
      const worktree = (at: number, fields: Record<string, unknown> = {}, opts: { actor: () => LedgerActor } = unknown) =>
        appendLedger(ledger, { ...lane, step: "worktree.add", run_id: `BAKEOFF-${started + at}`, branch: `run-BAKEOFF-${started + at}`,
          ts: ts(at + 10), ...fields }, opts);
      if (scenario === "legacy-cadence-child") appendLedger(ledger, { step: "measurement_cadence.child", outcome: "started",
        task_id: "DAEMON", lane: "daemon", host, pid, actor_pid: 832, attempt: 1,
        run_id: `MEASUREMENT-CADENCE-CHILD-${started + 100}`, ts: ts(100) }, daemon);
      if (scenario.startsWith("legacy-")) cli(scenario === "legacy-equal-id" ? 1000 : 200, "inbox-bakeoff",
        scenario === "legacy-other-producer" ? { actor_pid: 832 } : scenario === "legacy-unreadable-time" ? { ts: "unreadable" }
          : scenario === "legacy-cli-help" ? { argv_shape: ["--help"] } : scenario === "legacy-nonprior-receipt" ? { ts: ts(1010) } : {});
      if (scenario === "legacy-reused-pid" || scenario === "legacy-unrelated-daemon-boot" || scenario === "legacy-unattributed-daemon-boot") {
        const bootPid = scenario === "legacy-reused-pid" ? pid : scenario === "legacy-unrelated-daemon-boot" ? 833 : undefined;
        appendLedger(ledger, { step: "daemon.boot", task_id: "DAEMON", lane: "daemon",
          run_id: `DAEMON-${started + 500}`, host, actor_pid: bootPid, ts: ts(500) }, daemon);
      }
      if (scenario === "legacy-child-restart" || scenario === "legacy-unrelated-child-restart"
        || scenario === "legacy-child-parent" || scenario === "legacy-unattributed-child") {
        appendLedger(ledger, { step: "measurement_cadence.child", outcome: "restarted",
          task_id: "DAEMON", lane: "daemon", host, pid: scenario === "legacy-unattributed-child" ? undefined : 834,
          previous_pid: scenario === "legacy-child-restart" ? pid : scenario === "legacy-unattributed-child" ? undefined : 835,
          actor_pid: scenario === "legacy-child-parent" ? pid : 833, attempt: 2,
          run_id: `MEASUREMENT-CADENCE-CHILD-${started + 100}`, ts: ts(600) }, daemon);
      }
      if (scenario === "legacy-competing-cli" || scenario === "legacy-tied-cli") {
        cli(scenario === "legacy-tied-cli" ? 200 : 800, "daemon");
      }
      if (scenario === "legacy-competing-worktree") worktree(800);
      const mode = scenario === "explicit-manual" ? "manual" : scenario === "explicit-cadence" ? "cadence"
        : scenario === "malformed-mode" ? "unexpected" : undefined;
      worktree(1000, { bakeoff_mode: mode }, mode === "cadence" || mode === "unexpected" ? operator : unknown);

      let attempted = false;
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === multiEffort.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
      } });
      const retry = ["explicit-manual", "legacy-manual", "legacy-equal-id", "legacy-unrelated-daemon-boot",
        "legacy-unrelated-child-restart"].includes(scenario);
      assert.equal(attempted, retry);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), !retry);
      assert.equal(state.readinessDigests?.[multiKey], retry ? undefined : multiEffort.readinessDigest);
    });
  }

  for (const scenario of ["decision-judge-only", "mixed", "newer-worktree", "missing-judge-stamp", "torn-history"] as const) {
    await t.test(`a legacy ${scenario} interruption reconciles only a proven unrelated draft claim`, async (t) => {
      const decisionOnly = scenario === "decision-judge-only";
      const input = { ...fixture(t), deployed: [multiEffort, judged] };
      const active = join(input.stateDir, "ledger.ndjson");
      const started = Date.now() - 60_000;
      const pendingKey = decisionOnly ? judgeKey : multiKey;
      const pending = { id: "bakeoff:legacy-interruption", models: [pendingKey] };
      const judgeReplayedAt = scenario === "missing-judge-stamp" ? {} : { [pendingKey]: new Date(started).toISOString() };
      writeFileSync(join(input.stateDir, "bakeoff-trialed.json"), JSON.stringify({
        trialed: [multiKey], readinessDigests: { [multiKey]: multiEffort.readinessDigest },
        judgeTrialed: [pendingKey], judgeDigests: { [pendingKey]: "judge-digest" }, judgeReplayedAt, pending,
      }));
      const row = { task_id: "inbox-bakeoff", lane: "inbox-bakeoff" };
      const daemon = { actor: () => "daemon" as const };
      const refusal = { ...row, step: "inbox.bakeoff", billing: "cash", model: multiEffort.model,
        candidate: `${multiKey}:low`, status: "partial", refusal: "fleet", cashUsd: 0 };
      appendLedger(active, { ...refusal, run_id: `BAKEOFF-${started - 20_000}`,
        ts: new Date(started - 18_000).toISOString() }, daemon);
      if (scenario === "mixed") {
        const run_id = `BAKEOFF-${started + 1000}`;
        appendLedger(active, { ...row, step: "worktree.add", run_id, ts: new Date(started + 2000).toISOString() }, daemon);
        appendLedger(active, { ...refusal, run_id, candidate: `${multiKey}:off`, status: undefined, refusal: undefined,
          cashUsd: 0.01, ts: new Date(started + 3000).toISOString() }, daemon);
        appendLedger(active, { ...refusal, run_id, ts: new Date(started + 4000).toISOString() }, daemon);
      }
      if (scenario === "newer-worktree") appendLedger(active, { ...row, step: "worktree.add",
        run_id: `BAKEOFF-${started}`, ts: new Date(started).toISOString() }, { actor: () => "operator_human" });
      // The restart may arrive before the direct judge produces its first result.
      const ledger = readFileSync(active, "utf8");
      if (scenario === "torn-history") writeFileSync(active, ledger + '{"step":"worktree.add",');
      const [proposal] = await runDeploymentBakeoff(input);
      assert.equal(proposal?.id, pending.id);
      assert.match(proposal!.summary, /interrupted/);
      assert.deepEqual(proposals(input.stateDir), [proposal]);
      assert.equal(readBakeoffTrialState(input.stateDir).pending, undefined);
      if (scenario === "torn-history") writeFileSync(active, ledger);
      let attempted = false;
      await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted = candidates.some((candidate) => candidate.model === multiEffort.model);
        return candidates.map((candidate) => ({ ...scoreCandidate(candidate, 1, [], 0), status: "capacity_shortfall" }));
      } });
      assert.equal(attempted, decisionOnly);
      const state = readBakeoffTrialState(input.stateDir);
      assert.equal(state.trialed.includes(multiKey), !decisionOnly);
      assert.equal(state.readinessDigests?.[multiKey], decisionOnly ? undefined : multiEffort.readinessDigest);
      assert.deepEqual(state.judgeTrialed, [pendingKey]);
      assert.deepEqual(state.judgeDigests, { [pendingKey]: "judge-digest" });
      assert.deepEqual(state.judgeReplayedAt, judgeReplayedAt);
    });
  }

  for (const cashReservationObserved of [false, true]) {
    await t.test(`publishing an interrupted ${cashReservationObserved ? "paid" : "uncertain"} claim protects it during the later upgrade`, async (t) => {
      const input = { ...fixture(t), deployed: [cash, multiEffort] };
      const statePath = join(input.stateDir, "bakeoff-trialed.json");
      const active = join(input.stateDir, "ledger.ndjson");
      const archive = join(input.stateDir, "ledger.1.ndjson.gz");
      const since = new Date().toISOString();
      const run_id = `BAKEOFF-${Date.parse(since) - 60_000}`;
      for (const model of [cash, multiEffort]) appendLedger(active, {
        step: "inbox.bakeoff", run_id, task_id: "inbox-bakeoff", billing: "cash", model: model.model,
        candidate: `cash:${model.model}:off`, status: "partial", refusal: "fleet", cashUsd: 0,
      });
      const prior = {
        trialed: [cashKey, multiKey], readinessDigests: { [cashKey]: cash.readinessDigest, [multiKey]: multiEffort.readinessDigest },
        judgeTrialed: [cashKey], judgeDigests: { [cashKey]: "judge-digest" }, judgeReplayedAt: { [cashKey]: since },
      };
      const id = "bakeoff:interrupted-after-older-refusal";
      writeFileSync(statePath, JSON.stringify({ ...prior, pending: { id, models: [cashKey], recovery: {
        inboxKeys: [cashKey], judgeKeys: [], previousInbox: [{ id: cashKey, trialed: true, digest: cash.readinessDigest }],
        previousJudges: [], since, cashReservationObserved,
      } } }));
      writeFileSync(archive, "unreadable archive");
      const attempted: string[] = [];
      const pass = () => runDeploymentBakeoff({ ...input, replay: async (candidates) => {
        attempted.push(...candidates.slice(1).map(({ model }) => model));
        return candidates.map((candidate) => scoreCandidate(candidate, 1, [], 0));
      } });
      const [proposal] = await pass();
      assert.equal(proposal?.id, id);
      assert.match(proposal!.summary, /interrupted/);
      assert.deepEqual(proposals(input.stateDir), [proposal]);
      assert.equal(readBakeoffTrialState(input.stateDir).pending, undefined);
      assert.deepEqual(attempted, []);

      const beforeRetry = readFileSync(statePath, "utf8");
      if (!cashReservationObserved) {
        await assert.rejects(pass(), /bake-off ledger history is unreadable/);
        assert.equal(readFileSync(statePath, "utf8"), beforeRetry);
        assert.deepEqual(attempted, []);
      }
      unlinkSync(archive);
      if (!cashReservationObserved) {
        const ledger = readFileSync(active, "utf8");
        writeFileSync(active, ledger + '{"step":"inbox.bakeoff","run_id":');
        await assert.rejects(pass(), /bake-off ledger history is unreadable/);
        assert.equal(readFileSync(statePath, "utf8"), beforeRetry);
        writeFileSync(active, ledger);
      }
      assert.equal((await pass()).length, 1);
      assert.deepEqual([...new Set(attempted)], [multiEffort.model]);
      const upgraded = readBakeoffTrialState(input.stateDir);
      assert.deepEqual(upgraded.trialed, [cashKey, multiKey]);
      assert.deepEqual(upgraded.readinessDigests, prior.readinessDigests);
      assert.deepEqual(upgraded.judgeTrialed, prior.judgeTrialed);
      assert.deepEqual(upgraded.judgeDigests, prior.judgeDigests);
      assert.deepEqual(upgraded.judgeReplayedAt, prior.judgeReplayedAt);

      writeFileSync(archive, "unreadable again after the completed one-time upgrade");
      assert.deepEqual(await pass(), []);
      assert.deepEqual(readBakeoffTrialState(input.stateDir), upgraded);
    });
  }

  await t.test("undated named replays use their first ledger appearance", async (t) => {
    const input = { ...fixture(t), deployed: [multiEffort] };
    const row = { step: "inbox.bakeoff", billing: "cash", model: multiEffort.model, candidate: `${multiKey}:off`, cashUsd: 0.01 };
    writeFileSync(join(input.stateDir, "ledger.ndjson"), [
      JSON.stringify({ ...row, run_id: "older-replay" }),
      JSON.stringify({ ...row, run_id: "newer-replay" }),
      JSON.stringify({ ...row, run_id: "older-replay", candidate: `${multiKey}:low`, status: "partial", refusal: "fleet", cashUsd: 0 }),
    ].join("\n") + "\n");
    const result = await runDeploymentBakeoff({ ...input, replay: async () => assert.fail("the later replay already measured the model") });
    assert.deepEqual(result, []);
    assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, [multiKey]);
  });

  await t.test("legacy rows without a replay id cannot veto existing measured evidence", async (t) => {
    const input = { ...fixture(t), deployed: [multiEffort] };
    const legacy = { step: "inbox.bakeoff", billing: "cash", candidate: `cash-${multiEffort.model}` };
    writeFileSync(join(input.stateDir, "ledger.ndjson"), [
      JSON.stringify({ ...legacy, cashUsd: 0.01 }),
      JSON.stringify({ ...legacy, candidate: `${multiKey}:low`, status: "partial", refusal: "fleet", cashUsd: 0 }),
    ].join("\n") + "\n");
    const result = await runDeploymentBakeoff({ ...input, replay: async () => assert.fail("legacy evidence already measured the model") });
    assert.deepEqual(result, []);
    assert.deepEqual(readBakeoffTrialState(input.stateDir).trialed, [multiKey]);
  });
});

test("rehydration ignores a recorded zero-dollar fleet refusal", async (t) => {
  const input = fixture(t);
  writeFileSync(join(input.stateDir, "ledger.ndjson"), JSON.stringify({
    step: "inbox.bakeoff", billing: "cash", model: cash.model, candidate: cashKey,
    status: "partial", refusal: "fleet", cashUsd: 0,
  }) + "\n");
  let attempted = false;
  await runDeploymentBakeoff({ ...input, replay: async (candidates) => {
    attempted = candidates.some(({ model }) => model === cash.model);
    return candidates.map((candidate) => scoreCandidate(candidate, 1, [], 0));
  } });
  assert.equal(attempted, true);
});
