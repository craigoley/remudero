/**
 * W1-T16293 — A DIVERGED REVIEWER MODEL IS CALIBRATED ON THE FROZEN KNOWN-ANSWER CASES.
 *
 * A model under an open model-divergence incident (state/reviewer-health.json) and its baseline models are measured on the
 * current epoch's cases, admitted on their provider's measured subscription headroom rather than a quiet fleet, and no new
 * epoch is frozen over their unrun cases. Every reviewer, capacity and ledger seam is a fake; the incident reader is the real
 * one over a real state file.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import * as cal from "#src/lib/reviewer-calibration.js";
import {
  REVIEWER_SHADOW_FLAG, emptyReviewerHealthState, reviewerHealthStatePath, saveReviewerHealthState, type EvaluatorModelIncident,
} from "#src/lib/reviewer-health.js";
import type { ProviderCapacity } from "#src/lib/worker-provider.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";

type Row = Record<string, unknown>;
const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const sha = (label: string): string => createHash("sha1").update(label).digest("hex");
const SONNET: cal.CalibrationModel = { provider: "claude", model: "claude-sonnet-5-5" };
const SOL61: cal.CalibrationModel = { provider: "codex", model: "gpt-6.1-sol" };
const SOL62: cal.CalibrationModel = { provider: "codex", model: "gpt-6.2-sol" };
const INCIDENT_ID = "reviewer-model-divergence-gpt-6.2-sol";
/** An up fleet that is NOT in quiet mode: the idle gate refuses it. */
const BUSY_FLEET = { liveness: { state: "up" as const, quiet: false as const }, headroom: undefined };

function history(n: number, m: number, from = 0) {
  const outcomes: cal.CalibrationOutcomeInput[] = [];
  const reviewed = new Map<string, cal.CalibrationReviewedHead>();
  for (let i = 0; i < n + m; i++) {
    const k = from + i;
    const head = sha(`head-${k}`);
    outcomes.push({ task_id: `W1-T${9000 + k}`, head_sha: head, merge_sha: sha(`merge-${k}`), outcome: i < n ? (i % 2 ? "followup_fixed" : "reverted") : "clean",
      ...(i < n && i % 2 ? { fix_cites_task: true } : {}) });
    reviewed.set(head, { prUrl: `https://github.com/acme/remudero/pull/${100 + k}`, risk: "high", incumbent: SONNET });
  }
  return { outcomes, reviewed };
}
const merged = (...parts: Array<ReturnType<typeof history>>) => ({
  outcomes: parts.flatMap((p) => p.outcomes), reviewed: new Map(parts.flatMap((p) => [...p.reviewed])),
});

const capacity = (provider: "claude" | "codex", usedPercent: number): ProviderCapacity => ({
  provider, readable: true, windows: [{ name: "weekly", usedPercent }],
});

/** The open divergence incident of gpt-6.2-sol judged against claude-sonnet-5-5, written to the state file the way reviewer-health does. */
function writeIncident(stateDir: string): void {
  const incident = {
    id: INCIDENT_ID, model: SOL62.model, provider: "codex", openedAt: new Date(T0 - DAY).toISOString(),
    evidence: { model: SOL62.model, baseline: { fail: 3, n: 100, models: [SONNET.model] } },
  } as unknown as EvaluatorModelIncident;
  saveReviewerHealthState(reviewerHealthStatePath(stateDir), { ...emptyReviewerHealthState(), modelIncidents: { [SOL62.model]: incident } });
}

interface Options {
  stateDir: string;
  history: ReturnType<typeof history>;
  models: cal.CalibrationModel[];
  rows?: Row[];
  /** Absent: the pass has no incident ports, as on origin/main. */
  incidents?: boolean;
  used?: { claude: number; codex: number };
  fleet?: { liveness?: { state: "up" | "down" | "held"; quiet: boolean } };
  casesPerPass?: number;
  nowMs?: number;
  result?: (c: cal.CalibrationCase, m: cal.CalibrationModel) => cal.CalibrationCaseResult;
}

function fakePorts(o: Options) {
  const nowMs = o.nowMs ?? T0;
  const clock = clockFromMillisFn(() => nowMs);
  const rows = o.rows ?? [];
  const runs: Array<{ c: cal.CalibrationCase; m: cal.CalibrationModel }> = [];
  const used = o.used ?? { claude: 10, codex: 10 };
  const ports: cal.ReviewerCalibrationPorts = {
    stateDir: o.stateDir, clock,
    readOutcomes: async () => o.history.outcomes,
    readReviewedHeads: async () => o.history.reviewed,
    readPriorRows: async () => ({
      cases: rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_CASE_STEP),
      results: rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP),
    }),
    models: async () => o.models,
    idleSignal: async () => {
      const live = (o.fleet ?? BUSY_FLEET).liveness;
      // InstanceLiveness.quiet is `true` or absent: a fleet that is not quiet simply omits it.
      return live === undefined ? {} : { liveness: { state: live.state, ...(live.quiet ? { quiet: true as const } : {}) } };
    },
    runCase: async (c, m) => {
      runs.push({ c, m });
      return o.result ? o.result(c, m) : { verdict: c.expected, costUsd: 0 };
    },
    log: (row) => rows.push({ ts: clock.iso(), ...row }),
    cashCaseReserveUsd: 1,
    casesPerPass: o.casesPerPass ?? 2,
    ...(o.incidents === true ? {
      divergenceIncidents: async () => cal.readDivergenceIncidents(o.stateDir),
      capacity: async (provider: string) => capacity(provider === "claude" ? "claude" : "codex", provider === "claude" ? used.claude : used.codex),
      reservePercent: 20,
    } : {}),
  };
  return { ports, rows, runs };
}

const stateOf = (t: TestContext): string => ownedFixtureDir(t, "w1t16293-state").dir;
const refusals = (rows: Row[]): Row[] => rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP && r.outcome === "refused");
const caseRows = (rows: Row[]): Row[] => rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_CASE_STEP);
const epochFiles = (stateDir: string): string[] => (existsSync(cal.calibrationEpochDir(stateDir)) ? readdirSync(cal.calibrationEpochDir(stateDir)).sort() : []);

/** Freeze epoch 1 over 20 escaped defects and 20 controls with a first pass; returns the ledger rows it wrote. */
async function frozen(t: TestContext, models: cal.CalibrationModel[], incidents: boolean): Promise<{ stateDir: string; rows: Row[]; h: ReturnType<typeof history> }> {
  const stateDir = stateOf(t);
  writeIncident(stateDir);
  const h = history(20, 20);
  const rows: Row[] = [];
  const first = await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ stateDir, history: h, models, rows, incidents }).ports);
  assert.equal(first.epoch, 1);
  assert.equal(first.ran, 0, "the freezing pass starts none of its cases");
  return { stateDir, rows, h };
}

test("W1-T16293 criterion 1: a model and a head's incumbent are keyed by the evaluator model the review's provenance names (routed, else served, else requested)", async () => {
  const posted = (head: string, pr: number, routedModel?: string, servedModel?: string): Row => ({
    step: "review.posted", ts: new Date(T0 - DAY).toISOString(), state: "success", head_sha: head, pr_url: `https://github.com/acme/remudero/pull/${pr}`,
    evaluator_provenance: { provider: "codex", requestedModel: "sonnet", ...(routedModel ? { routedModel } : {}), ...(servedModel ? { servedModel } : {}) },
  });
  const rows = [posted(sha("a"), 1, "gpt-6.2-sol"), posted(sha("b"), 2, "gpt-6.1-sol"), posted(sha("c"), 3, undefined, "gpt-6.0-sol"), posted(sha("d"), 4)];
  const inputs = cal.calibrationInputsFromRows(rows, T0);
  assert.deepEqual(inputs.models.map(cal.modelKey), ["codex:gpt-6.0-sol", "codex:gpt-6.1-sol", "codex:gpt-6.2-sol", "codex:sonnet"],
    "routed, else served, else requested: two routed Codex models are two arms");
  assert.deepEqual(inputs.reviewed.get(sha("a"))?.incumbent, SOL62);
  assert.deepEqual(inputs.reviewed.get(sha("b"))?.incumbent, SOL61);
  // The requested-model reader review-shadow-pairs shares is unchanged: it still names the mount's alias.
  assert.deepEqual(cal.reviewedByModel(rows[0]!), { provider: "codex", model: "sonnet" });

  // A case run for the first arm pins the evaluator model, not the alias.
  const spawned: string[][] = [];
  const case_: cal.CalibrationCase = {
    caseId: sha("a"), taskId: "W1-T1", headSha: sha("a"), mergeSha: sha("m"), kind: "control", expected: "PASS", risk: "high", prNumber: 1,
    prUrl: "https://github.com/acme/remudero/pull/1",
  };
  await cal.runCalibrationCase(case_, inputs.reviewed.get(sha("a"))!.incumbent!, {
    checkoutDir: "/nowhere", clock: clockFromMillisFn(() => T0), ownStartFlag: "--judge-at-own-start", attemptId: "attempt-1",
    optionFlags: () => [], readAttemptRows: async () => [],
    spawnReview: async (_dir, args) => { spawned.push(args); return 0; },
  });
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0]!.slice(spawned[0]!.indexOf(cal.REVIEWER_MODEL_PIN_FLAG), spawned[0]!.indexOf(cal.REVIEWER_MODEL_PIN_FLAG) + 2),
    [cal.REVIEWER_MODEL_PIN_FLAG, "codex:gpt-6.2-sol"]);
  assert.ok(spawned[0]!.includes(REVIEWER_SHADOW_FLAG));
});

test("W1-T16293 criterion 2: a model under an open divergence incident and its baseline run on measured subscription headroom, not a quiet fleet; a provider without it gets one refusal naming it and its headroom", async (t) => {
  const { stateDir, rows, h } = await frozen(t, [SONNET, SOL62], true);
  const open = cal.readDivergenceIncidents(stateDir);
  assert.deepEqual(open, [{ id: INCIDENT_ID, model: "gpt-6.2-sol", provider: "codex", baselineModels: ["claude-sonnet-5-5"] }]);

  // Both providers have headroom above the 20% reserve on an up fleet that is not in quiet mode.
  const admitted = fakePorts({ stateDir, history: h, models: [SONNET, SOL62], rows, incidents: true, fleet: { liveness: { state: "up", quiet: false } } });
  const pass = await cal.scoreReviewersAgainstKnownAnswers(admitted.ports);
  assert.equal(pass.epoch, 1);
  assert.equal(pass.ran, 2);
  assert.deepEqual(admitted.runs.map((r) => cal.modelKey(r.m)).sort(), ["claude:claude-sonnet-5-5", "codex:gpt-6.2-sol"]);
  assert.deepEqual(caseRows(rows).map((r) => `${String(r.provider)}:${String(r.model)}`).sort(), ["claude:claude-sonnet-5-5", "codex:gpt-6.2-sol"]);
  assert.deepEqual(refusals(rows), []);

  // Codex has 5% remaining under a 20% reserve: one refusal naming it and its headroom, and none of its cases start.
  const fresh = fakePorts({ stateDir, history: h, models: [SONNET, SOL62], rows: [], incidents: true, used: { claude: 10, codex: 95 }, fleet: { liveness: { state: "up", quiet: false } } });
  const short = await cal.scoreReviewersAgainstKnownAnswers(fresh.ports);
  assert.equal(short.ran, 2, "claude's cases still start");
  assert.ok(fresh.runs.every((r) => r.m.provider === "claude"));
  const refused = refusals(fresh.rows);
  assert.equal(refused.length, 1, "one refusal per provider, not one per case");
  assert.equal(refused[0]!.provider, "codex");
  assert.equal(refused[0]!.headroom_percent, 5);
  assert.match(String(refused[0]!.reason), /codex is below-reserve \(5% remaining, reserve 20%\)/);

  // As on origin/main: with no incident port the same pass writes only the idle-gate refusal.
  const plain = fakePorts({ stateDir, history: h, models: [SONNET, SOL62], rows: [], fleet: { liveness: { state: "up", quiet: false } } });
  const base = await cal.scoreReviewersAgainstKnownAnswers(plain.ports);
  assert.equal(base.ran, 0);
  assert.equal(refusals(plain.rows).length, 1, "the idle gate blocks the subscription lane once");
  assert.ok(refusals(plain.rows).every((r) => /the fleet is up and not in quiet mode/.test(String(r.reason))));

  // A down fleet is refused even with headroom.
  const down = fakePorts({ stateDir, history: h, models: [SONNET, SOL62], rows: [], incidents: true, fleet: { liveness: { state: "down", quiet: false } } });
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(down.ports)).ran, 0);
  assert.match(String(refusals(down.rows)[0]?.reason), /the fleet is down/);
  const unmeasured = fakePorts({ stateDir, history: h, models: [SONNET, SOL62], rows: [], incidents: true, fleet: {} });
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(unmeasured.ports)).ran, 0);
  assert.match(String(refusals(unmeasured.rows)[0]?.reason), /liveness was not measured/);
});

test("W1-T16293 criterion 2 (capacity): an unread capacity and a credits-only Codex lane are refused, never spent", async (t) => {
  const { stateDir, h } = await frozen(t, [SONNET, SOL62], true);
  const fleet = { liveness: { state: "up" as const, quiet: false } };
  const unread = fakePorts({ stateDir, history: h, models: [SONNET, SOL62], rows: [], incidents: true, fleet });
  unread.ports.capacity = async () => undefined;
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(unread.ports)).ran, 0);
  assert.match(String(refusals(unread.rows)[0]?.reason), /claude capacity could not be read/);

  const credits = fakePorts({ stateDir, history: h, models: [SOL62], rows: [], incidents: true, fleet });
  credits.ports.capacity = async () => ({ ...capacity("codex", 100), credits: { hasCredits: true, unlimited: false, balance: 40 } });
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(credits.ports)).ran, 0);
  assert.match(String(refusals(credits.rows)[0]?.reason), /no subscription headroom above the reserve .*codex-credits lane is not spent/);
});

test("W1-T16293 criterion 3: no new epoch is frozen over an incident model's unrun cases while its pair with a baseline is undecided; once decided or every case has run, the next pass freezes", async (t) => {
  const { stateDir, rows, h } = await frozen(t, [SONNET, SOL62], true);
  const later = merged(h, history(20, 5, 100));
  const fleet = { liveness: { state: "up" as const, quiet: false } };

  // 20 new escaped defects exist, but gpt-6.2-sol has unrun cases and its pair with sonnet is undecided: epoch 1 is kept.
  const held = await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ stateDir, history: later, models: [SONNET, SOL62], rows, incidents: true, fleet, casesPerPass: 2 }).ports);
  assert.equal(held.epoch, 1);
  assert.equal(held.ran, 2, "the pair's cases start");
  assert.deepEqual(epochFiles(stateDir), ["epoch-1.json"], "no new epoch file");

  // Without an incident port, the same history freezes epoch 2 at once (origin/main).
  const control = fakePorts({ stateDir, history: later, models: [SONNET, SOL62], rows: [...rows], fleet, incidents: false });
  const origin = await cal.scoreReviewersAgainstKnownAnswers(control.ports);
  assert.equal(origin.epoch, 2, "no incident port: the 20-escaped-defect rule applies as on origin/main");
  assert.equal(origin.ran, 0);
  assert.deepEqual(epochFiles(stateDir), ["epoch-1.json", "epoch-2.json"]);
});

test("W1-T16293 criterion 3 (release): every case run, or the pair decided, releases the hold", async (t) => {
  const fleet = { liveness: { state: "up" as const, quiet: false } };
  // Every case has run: the next pass freezes.
  {
    const { stateDir, rows, h } = await frozen(t, [SONNET, SOL62], true);
    const later = merged(h, history(20, 5, 100));
    const all = await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ stateDir, history: later, models: [SONNET, SOL62], rows, incidents: true, fleet, casesPerPass: Number.POSITIVE_INFINITY }).ports);
    assert.equal(all.epoch, 1);
    assert.equal(all.ran, 80, "both models ran all 40 cases, so the hold lasted the whole pass");
    assert.deepEqual(epochFiles(stateDir), ["epoch-1.json"]);
    const next = await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ stateDir, history: later, models: [SONNET, SOL62], rows, incidents: true, fleet }).ports);
    assert.equal(next.epoch, 2);
    assert.equal(next.ran, 0);
    assert.deepEqual(epochFiles(stateDir), ["epoch-1.json", "epoch-2.json"]);
  }
  // The pair is decided: gpt-6.2-sol is wrong on every case, sonnet right, so both metrics decide before every case has run.
  {
    const { stateDir, rows, h } = await frozen(t, [SONNET, SOL62], true);
    const later = merged(h, history(20, 5, 100));
    const wrong = (c: cal.CalibrationCase, m: cal.CalibrationModel): cal.CalibrationCaseResult =>
      ({ verdict: m.model === SOL62.model ? (c.expected === "PASS" ? "FAIL" : "PASS") : c.expected, costUsd: 0 });
    const decide = await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ stateDir, history: later, models: [SONNET, SOL62], rows, incidents: true, fleet, casesPerPass: Number.POSITIVE_INFINITY, result: wrong }).ports);
    assert.equal(decide.epoch, 1);
    assert.ok(decide.decisions.every((d) => d.decided), "both metrics decided");
    assert.ok(decide.ran < 80, "a decided pair spends no more");
    const next = await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ stateDir, history: later, models: [SONNET, SOL62], rows, incidents: true, fleet }).ports);
    assert.equal(next.epoch, 2, "decided: the next pass freezes as on origin/main");
  }
});

test("W1-T16293 criterion 4: a result row for an incident model and for its baseline names the incident id and the baseline models beside the score and the stopped decisions", async (t) => {
  const { stateDir, rows, h } = await frozen(t, [SONNET, SOL61, SOL62], true);
  const fleet = { liveness: { state: "up" as const, quiet: false } };
  const wrong = (c: cal.CalibrationCase, m: cal.CalibrationModel): cal.CalibrationCaseResult =>
    ({ verdict: m.model === SOL62.model ? (c.expected === "PASS" ? "FAIL" : "PASS") : c.expected, costUsd: 0 });
  const used = { claude: 10, codex: 10 };
  const fake = fakePorts({ stateDir, history: h, models: [SONNET, SOL61, SOL62], rows, incidents: true, fleet, casesPerPass: Number.POSITIVE_INFINITY, result: wrong, used });
  // The third model (gpt-6.1-sol) is neither the incident model nor its baseline: it stays behind the idle gate.
  await cal.scoreReviewersAgainstKnownAnswers(fake.ports);
  const results = rows.filter((r) => r.step === cal.REVIEW_CALIBRATION_RESULT_STEP && r.outcome === "scored");
  const by = (key: string): Row => results.find((r) => `${String(r.provider)}:${String(r.model)}` === key)!;
  for (const key of ["codex:gpt-6.2-sol", "claude:claude-sonnet-5-5"]) {
    const row = by(key);
    assert.equal(row.incident_id, INCIDENT_ID, key);
    assert.deepEqual(row.baseline_models, ["claude-sonnet-5-5"], key);
    assert.ok("control_false_fail" in row && "escaped_detection" in row && Array.isArray(row.stopped), key);
  }
  assert.ok((by("codex:gpt-6.2-sol").stopped as unknown[]).length > 0, "the decided pairs ride the row");
  const bystander = by("codex:gpt-6.1-sol");
  assert.equal("incident_id" in bystander, false);
  assert.equal("baseline_models" in bystander, false);
  assert.equal(caseRows(rows).filter((r) => r.model === "gpt-6.1-sol").length, 0, "a bystander is not admitted on headroom");
});

test("W1-T16293 criterion 5: with no open incident, an unreadable state, or no capacity port, a pass refuses, freezes and starts cases exactly as on origin/main", async (t) => {
  const stateDir = stateOf(t);
  const h = history(20, 20);
  const fleet = { liveness: { state: "up" as const, quiet: false } };
  const run = async (state: string, extra: Partial<Options>): Promise<Row[]> => {
    const rows: Row[] = [];
    const base = { stateDir: state, history: h, models: [SONNET, SOL62], rows, fleet, ...extra };
    await cal.scoreReviewersAgainstKnownAnswers(fakePorts(base).ports);
    await cal.scoreReviewersAgainstKnownAnswers(fakePorts({ ...base, nowMs: T0 + DAY }).ports);
    return rows;
  };
  const strip = (rows: Row[]): Row[] => rows.map(({ ts: _ts, ...rest }) => rest);

  // No incident file at all.
  const expected = strip(await run(stateOf(t), {}));
  assert.ok(expected.some((r) => r.outcome === "refused" && /not in quiet mode/.test(String(r.reason))));
  assert.deepEqual(strip(await run(stateOf(t), { incidents: true })), expected, "no incident: identical rows");

  // An unreadable state file reads as no incident.
  const torn = stateOf(t);
  writeFileSync(reviewerHealthStatePath(torn), "{not json");
  assert.deepEqual(strip(await run(torn, { incidents: true })), expected);
  const failures: string[] = [];
  t.mock.method(console, "error", (line: string) => { failures.push(line); });
  const thrown = cal.readDivergenceIncidents(torn, () => { throw new Error("EACCES: permission denied"); });
  assert.deepEqual(thrown, []);
  assert.match(failures[0]!, /reviewer\.calibration_incidents_unreadable.*EACCES/);

  // An incident without the capacity port keeps the idle gate; so does a model outside the incident.
  const open = stateOf(t);
  writeIncident(open);
  const noCapacity = fakePorts({ stateDir: open, history: h, models: [SONNET, SOL62], rows: [], fleet, incidents: true });
  delete noCapacity.ports.capacity;
  await cal.scoreReviewersAgainstKnownAnswers(noCapacity.ports);
  const second = await cal.scoreReviewersAgainstKnownAnswers(noCapacity.ports);
  assert.equal(second.ran, 0);
  assert.ok(refusals(noCapacity.rows).length > 0 && refusals(noCapacity.rows).every((r) => /not in quiet mode/.test(String(r.reason))));
  const bystander = fakePorts({ stateDir: open, history: h, models: [SOL61], rows: [], fleet, incidents: true });
  await cal.scoreReviewersAgainstKnownAnswers(bystander.ports);
  assert.equal((await cal.scoreReviewersAgainstKnownAnswers(bystander.ports)).ran, 0, "a model outside the incident stays behind the idle gate");
  assert.ok(refusals(bystander.rows).every((r) => /not in quiet mode/.test(String(r.reason))));
});
