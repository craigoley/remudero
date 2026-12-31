import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixedClock } from "../src/lib/clock.js";
import { loadProposalRegistry } from "../src/lib/inbox.js";
import { reconcileCodeqlQualityProposals } from "../src/lib/codeql-quality-intake.js";
import { productionOpportunityOutcomePorts, reconcileOpportunityOutcomes, type OpportunityOutcomePorts, type OpportunityEvidence, type OpportunitySource } from "../src/lib/opportunity-outcomes.js";
import * as outcomeModule from "../src/lib/opportunity-outcomes.js";
import type { RawAlert } from "../src/lib/ops.js";
import { runGardenerOverseer } from "../src/lib/gardener-overseer.js";

const repo = "acme/app";
const clock = fixedClock(Date.parse("2026-10-04T12:00:00Z"));
const source: OpportunitySource = {
  candidate: { source: "standing-debt", repo, key: "standing-debt:1", observedAt: "2026-10-01T00:00:00Z", anchor: "MASTER-PLAN.md#1", availability: "available", freshness: "fresh", population: { affected: 1, denominator: 2, unit: "entries" }, impact: { value: 8, unit: "minutes" }, remedy: "repair reader", authority: "machine", related: {} },
  proposalId: "acme/app/standing-debt:1", sourceIds: ["MASTER-PLAN.md#1"],
};
function evidence(after = 4): OpportunityEvidence {
  return {
    task: { id: "W1-T42", repo, key: source.candidate.key, filedAt: "2026-10-01T01:00:00Z" },
    pr: { taskId: "W1-T42", repo, url: `https://github.com/${repo}/pull/42`, headSha: "head", mergeSha: "merge", mergedAt: "2026-10-02T00:00:00Z" },
    deployment: { repo, revision: "merge", at: "2026-10-03T00:00:00Z", receipt: "deployment:7" },
    measurement: { repo, key: source.candidate.key, revision: "merge", targetedCost: {
      before: { value: 8, denominator: 2, populationUnit: "runs", unit: "minutes", start: "2026-10-02T00:00:00Z", end: "2026-10-03T00:00:00Z" },
      after: { value: after, denominator: 2, populationUnit: "runs", unit: "minutes", start: "2026-10-03T00:00:00Z", end: "2026-10-04T00:00:00Z" },
    } },
  };
}
function ports(reading = evidence()): OpportunityOutcomePorts {
  return { clock, readSources: () => [structuredClone(source)], readEvidence: () => reading, save: () => {} };
}

test("W1-T4950: merge without deployment is not a measured win", () => {
  const reading = evidence();
  delete reading.deployment;
  const outcome = reconcileOpportunityOutcomes(ports(reading))[0]!;
  assert.equal(outcome.state, "merged");
  assert.equal(outcome.measurement, undefined);
  assert.equal(outcome.pr?.headSha, "head");
  assert.match(outcome.reason, /deployment/);
});

test("closure reconciliation refuses a future merge before recording delivery", () => {
  const reading = evidence();
  delete reading.deployment;
  reading.pr!.mergedAt = new Date(clock.now() + 1).toISOString();
  const result = reconcileOpportunityOutcomes(ports(reading))[0]!;
  assert.equal(result.state, "unavailable");
  assert.equal(result.pr, undefined, "an API-shaped future receipt is not observed merged work");
  assert.equal(result.deployment, undefined);
  assert.equal(result.measurement, undefined);
  assert.equal(result.leadTimeMs, null);
  assert.match(result.reason, /merge.*clock/);
  assert.equal(reading.pr!.mergedAt, new Date(clock.now() + 1).toISOString(), "source is never rewritten");
});

test("closure reconciliation admits a merge at the observed clock without inventing deployment", () => {
  const reading = evidence();
  delete reading.deployment;
  reading.pr!.mergedAt = clock.iso();
  const result = reconcileOpportunityOutcomes(ports(reading))[0]!;
  assert.equal(result.state, "merged");
  assert.deepEqual(result.pr, reading.pr);
  assert.equal(result.deployment, undefined);
  assert.equal(result.measurement, undefined);
});

test("W1-T4950: same-repo before and after evidence decides help or harm", () => {
  for (const [after, expected] of [[4, "measured-helped"], [12, "measured-hurt"], [8, "deployed"]] as const) {
    const reading = evidence(after);
    const result = reconcileOpportunityOutcomes(ports(reading))[0]!;
    assert.equal(result.state, expected);
    assert.equal(result.key, `${repo}/${source.candidate.key}`);
    assert.deepEqual(result.sourceIds, source.sourceIds);
    assert.equal(result.proposalId, source.proposalId);
    assert.equal(result.leadTimeMs, 2 * 86400000 - 3600000);
    assert.equal(result.failureRework, null);
    assert.deepEqual(reading, evidence(after), "reconciliation cannot rewrite evidence");
  }
  for (const mutate of [
    (r: OpportunityEvidence) => { r.measurement!.repo = "other/app"; },
    (r: OpportunityEvidence) => { r.deployment!.revision = "unrelated"; },
    (r: OpportunityEvidence) => { r.measurement!.targetedCost.after.unit = "seconds"; },
    (r: OpportunityEvidence) => { r.measurement!.targetedCost.after.populationUnit = "alerts"; },
    (r: OpportunityEvidence) => { r.measurement!.targetedCost.after.end = "2026-10-03T12:00:00Z"; },
    (r: OpportunityEvidence) => { r.measurement!.targetedCost.before.end = "2026-10-03T01:00:00Z"; },
    (r: OpportunityEvidence) => { r.measurement!.revision = "unrelated"; },
    (r: OpportunityEvidence) => { r.pr!.taskId = "W1-T43"; },
  ]) {
    const reading = evidence(); mutate(reading);
    assert.equal(reconcileOpportunityOutcomes(ports(reading))[0]!.state, "unavailable");
  }
});

function alert(id: string): RawAlert {
  return { source: "code-scanning", id, severity: "low", state: "open", createdAt: clock.iso(), summary: "unused", url: `https://github.com/${repo}/security/code-scanning/${id}`, ruleId: "js/unused-local-variable", toolName: "CodeQL", ruleTags: ["quality", "maintainability"] };
}
test("W1-T4950: post-ratification CodeQL alerts become a delta candidate", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-opportunity-"));
  const path = join(root, "proposals.json");
  try {
    reconcileCodeqlQualityProposals(path, [alert("17")], [], { scannerSha: "scan-at-filing" });
    const filed = loadProposalRegistry(path)[0]!;
    const snapshot = { proposalId: filed.id, ruleId: "js/unused-local-variable", alertNumbers: ["17"], scannerSha: "scan-at-filing" };
    const result = reconcileCodeqlQualityProposals(path, [alert("17"), alert("23")], [], { ratified: [snapshot], scannerSha: "new-scan" });
    assert.deepEqual(loadProposalRegistry(path).find((p) => p.id === filed.id), filed);
    assert.deepEqual(result.deltas[0]?.alertNumbers, ["23"]);
    assert.equal(result.deltas[0]?.sourceProposalId, filed.id);
    assert.equal(result.deltas[0]?.scannerSha, "new-scan");
    assert.deepEqual(result.updatedProposalIds, []);
    const id = result.deltas[0]!.proposalId;
    reconcileCodeqlQualityProposals(path, [alert("23"), alert("17")], [], { ratified: [snapshot], scannerSha: "new-scan" });
    assert.equal(loadProposalRegistry(path).filter((p) => p.id === id).length, 1);
    reconcileCodeqlQualityProposals(path, [], [], { ratified: [snapshot] });
    assert.deepEqual(loadProposalRegistry(path).find((p) => p.id === filed.id), filed);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("W1-T4950: missing outcome evidence is unavailable not zero", () => {
  for (const mutate of [
    (s: OpportunitySource, r: OpportunityEvidence) => { s.sourceIds = []; },
    (s: OpportunitySource, r: OpportunityEvidence) => { s.candidate.population.denominator = 0; },
    (s: OpportunitySource, r: OpportunityEvidence) => { r.measurement!.targetedCost.after.denominator = 0; },
    (s: OpportunitySource, r: OpportunityEvidence) => { delete r.measurement; },
    (s: OpportunitySource, r: OpportunityEvidence) => { r.measurement!.targetedCost.after.value = NaN; },
  ]) {
    const s = structuredClone(source), r = evidence(); mutate(s, r);
    const p = ports(r); p.readSources = () => [s];
    const result = reconcileOpportunityOutcomes(p)[0]!;
    assert.equal(result.state, "unavailable");
    assert.equal(result.measurement, undefined);
    assert.ok(result.reason.length > 0);
  }
});

test("CodeQL outcomes require filing scanner and alerts while retaining only a matching task", () => {
  const snapshot = { proposalId: source.proposalId, ruleId: "js/unused-local-variable", scannerSha: "filing-scan", alertNumbers: ["17"] };
  const complete = ports(); complete.readSources = () => [{ ...structuredClone(source), codeql: snapshot }];
  assert.equal(reconcileOpportunityOutcomes(complete)[0]!.state, "measured-helped");
  for (const codeql of [{ ...snapshot, scannerSha: undefined }, { ...snapshot, alertNumbers: [] }]) {
    for (const task of [evidence().task, undefined,
      { ...evidence().task!, repo: "other/app" }, { ...evidence().task!, key: "unrelated" }]) {
      const p = ports({ ...evidence(), task });
      p.readSources = () => [{ ...structuredClone(source), codeql }];
      const result = reconcileOpportunityOutcomes(p)[0]!;
      assert.equal(result.state, "unavailable");
      assert.equal(result.reason, "CodeQL filing scanner SHA or alert numbers unavailable");
      assert.deepEqual(result.task, task?.repo === repo && task.key === source.candidate.key ? task : undefined);
      assert.equal(result.pr, undefined);
      assert.equal(result.deployment, undefined);
      assert.equal(result.measurement, undefined);
      assert.equal(result.leadTimeMs, null);
      assert.equal(result.failureRework, null);
    }
  }
});

test("outcome reconciliation distinguishes pending filed deployed and expired", () => {
  assert.equal(reconcileOpportunityOutcomes(ports({}))[0]!.state, "pending");
  assert.equal(reconcileOpportunityOutcomes(ports({ task: evidence().task }))[0]!.state, "filed");
  const p = ports({});
  p.readSources = () => [{ ...source, expiresAt: "2026-10-02T00:00:00Z" }];
  assert.equal(reconcileOpportunityOutcomes(p)[0]!.state, "expired");
  const r = evidence(); r.measurement!.verdict = "debit";
  assert.equal(reconcileOpportunityOutcomes(ports(r))[0]!.state, "measured-hurt");
});

test("deployment receipts do not expire as the injected clock advances", () => {
  const p = ports();
  p.clock = fixedClock(clock.now() + 365 * 86400000);
  assert.equal(reconcileOpportunityOutcomes(p)[0]!.state, "measured-helped");
  p.clock = fixedClock(Date.parse(evidence().deployment!.at) - 1);
  const future = reconcileOpportunityOutcomes(p)[0]!;
  assert.equal(future.state, "unavailable");
  assert.match(future.reason, /deployment/);
});

test("production rejects malformed persisted source identities", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-opportunity-malformed-"));
  const intake = { repo, readWork: () => ({ proposals: [], tasks: [] }) };
  try {
    for (const row of [null, {}, { candidate: null }, { candidate: {} },
      { candidate: { repo, key: "" }, sourceIds: [] },
      { candidate: { repo: "", key: source.candidate.key }, sourceIds: [] },
      { candidate: { repo: 1, key: source.candidate.key }, sourceIds: [] },
      { candidate: { repo, key: 1 }, sourceIds: [] },
      { candidate: source.candidate, sourceIds: null }]) {
      writeFileSync(join(root, "opportunity-outcomes.json"), JSON.stringify([row]));
      assert.throws(() => reconcileOpportunityOutcomes(productionOpportunityOutcomePorts(
        { stateDir: root, clock, log: () => {} }, { intake },
      )), /malformed outcomes/);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("saved improvement follow-up does not fetch evidence for a historical ranking candidate", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-opportunity-historical-"));
  try {
    writeFileSync(join(root, "opportunity-outcomes.json"), JSON.stringify(reconcileOpportunityOutcomes(ports({}))));
    const results = reconcileOpportunityOutcomes(productionOpportunityOutcomePorts({ stateDir: root, clock, log: () => {} }, {
      intake: { repo, readWork: () => ({ proposals: [], tasks: [] }) },
      fetch: () => assert.fail("a ranking candidate is outside saved improvement follow-up"),
    }));
    assert.equal(results[0]?.state, "unavailable");
    assert.match(results[0]?.reason ?? "", /accepts saved improvements only/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("ordinary alert intake respects saved filing receipts", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-opportunity-codeql-"));
  const registry = join(root, "inbox-proposals.json");
  const receipts = join(root, "opportunity-outcomes.json");
  try {
    reconcileCodeqlQualityProposals(registry, [alert("17")], [], { scannerSha: "filing-scan" });
    const accepted = loadProposalRegistry(registry)[0]!;
    const codeql = { proposalId: accepted.id, ruleId: "js/unused-local-variable", alertNumbers: ["17"], scannerSha: "filing-scan" };
    writeFileSync(receipts, JSON.stringify([{ codeql, task: { id: "W1-T42" } }]));
    const result = reconcileCodeqlQualityProposals(registry, [alert("17"), alert("23")], []);
    assert.deepEqual(loadProposalRegistry(registry).find((p) => p.id === accepted.id), accepted);
    assert.deepEqual(result.deltas[0]?.alertNumbers, ["23"]);
    writeFileSync(receipts, "{}");
    assert.throws(() => reconcileCodeqlQualityProposals(registry, [], []), /malformed/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("overseer carries scoped measurement alongside its original verdict", () => {
  const root = mkdtempSync(join(tmpdir(), "rmd-opportunity-overseer-"));
  const url = evidence().pr!.url;
  const logged: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  try {
    runGardenerOverseer({ stateDir: root, clock, readRows: () => [{ step: "test.scorecard", ts: "2026-10-01T00:00:00Z", pr_url: url, acting: ["repair"] }],
      prInfo: () => ({ state: "merged", title: "repair", paths: ["src/reader.ts"], mergedAt: evidence().pr!.mergedAt }),
      effectReading: () => ({ before: 8, after: 4, se: 0, verdict: "credit", opportunityMeasurement: evidence().measurement }),
      log: (step, extra) => logged.push({ step, extra }),
    });
    const verdict = logged.find((r) => r.step === "gardener_overseer.effect_verdict");
    assert.equal(verdict?.extra?.verdict, "credit");
    assert.deepEqual(verdict?.extra?.opportunity_measurement, evidence().measurement);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("asynchronous outcome reconciliation awaits one cleanup on success and read save or evidence failure", async () => {
  for (const failure of [undefined, "read", "save", "evidence"]) {
    let disposed = 0;
    const p = ports();
    p.dispose = async () => { await new Promise<void>((resolve) => setImmediate(resolve)); disposed++; };
    if (failure === "read") p.readSources = () => { throw new Error("read unavailable"); };
    if (failure === "save") p.save = () => { throw new Error("save unavailable"); };
    if (failure === "evidence") p.readEvidence = () => { throw new Error("evidence unavailable"); };
    if (failure === "read" || failure === "save") {
      await assert.rejects(outcomeModule.reconcileOpportunityOutcomesAsync(p), new RegExp(`${failure} unavailable`));
    } else {
      const result = await outcomeModule.reconcileOpportunityOutcomesAsync(p);
      assert.equal(result[0]!.state, failure === "evidence" ? "unavailable" : "measured-helped");
    }
    assert.equal(disposed, 1);
  }
  const p = ports(); p.dispose = async () => { throw new Error("workspace cleanup unavailable"); };
  await assert.rejects(outcomeModule.reconcileOpportunityOutcomesAsync(p), /workspace cleanup unavailable/);
});
