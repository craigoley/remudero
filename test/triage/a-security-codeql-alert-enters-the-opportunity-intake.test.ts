import assert from "node:assert/strict";
import { test } from "node:test";
import { fixedClock } from "#src/lib/clock.js";
import { collectOpportunityCandidates, runOpportunityIntake, type OpportunityIntakePorts } from "#src/lib/opportunity-intake.js";
import { codeqlSecurityRulePackages, isCodeqlSecurityAlert, partitionCodeqlQualityAlerts, reconcileCodeqlSecurityProposals } from "#src/lib/codeql-quality-intake.js";
import { loadProposalRegistry } from "#src/lib/inbox.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RawAlert } from "#src/lib/ops.js";
import type { FeedbackEntry } from "#src/lib/feedback.js";

const clock = fixedClock(Date.parse("2026-12-16T12:00:00Z"));

function alert(id: string, ruleId: string, severity: RawAlert["severity"], tags: string[], extra: Partial<RawAlert> = {}): RawAlert {
  return {
    source: "code-scanning", id, severity, state: "open", createdAt: "2026-12-01T00:00:00Z", summary: ruleId,
    url: `https://github.com/acme/app/security/code-scanning/${id}`, ruleId, toolName: "CodeQL", ruleTags: tags, ...extra,
  };
}

const quality = alert("10", "js/useless-assignment-to-local", "medium", ["maintainability", "quality"]);
const httpToFile = alert("20", "js/http-to-file-access", "medium", ["security", "external/cwe/cwe-912"]);

function ports(alerts: RawAlert[], filed: string[] = [], feedback: FeedbackEntry[] = []): OpportunityIntakePorts {
  return {
    repo: "acme/app", clock, standingDebtAnchor: "MASTER-PLAN.md",
    readStandingDebt: () => "",
    readCodeql: () => ({ ok: true, alerts }),
    readFriction: () => ({ records: [] }),
    readWork: () => ({ proposals: [], tasks: [], mergedKeys: [], prs: [], feedback }),
    riskPolicy: { confidenceThreshold: 0.8, verifyHumanReleaseEnabled: true },
    riskJudge: async () => ({ verdict: "low", confidence: 1, reasons: ["bounded fix"] }),
    fileCandidate: async (candidate) => { filed.push(candidate.key); return "https://github.com/acme/app/pull/1"; },
    stageProposal: () => undefined,
  };
}

test("W1-T8820: a security-tagged warning alert becomes one codeql-security opportunity", () => {
  const { candidates } = collectOpportunityCandidates(ports([httpToFile, alert("21", "js/http-to-file-access", "medium", ["security"])]));
  const security = candidates.filter((c) => c.source === "codeql-security");
  assert.equal(security.length, 1);
  assert.equal(security[0]!.key, "codeql-security:js/http-to-file-access");
  assert.equal(security[0]!.population.affected, 2);
  assert.match(security[0]!.remedy, /without dismissing them/);
  assert.match(security[0]!.remedy, /#20, #21/);
});

test("W1-T8820: a security-tagged note stays out of the intake", () => {
  const note = alert("30", "js/some-security-note", "low", ["security"]);
  assert.equal(isCodeqlSecurityAlert(note), false);
  const { candidates } = collectOpportunityCandidates(ports([note]));
  assert.deepEqual(candidates.filter((c) => c.source === "codeql-security"), []);
});

test("W1-T8820: the quality partition is unchanged by a security alert", () => {
  const alone = partitionCodeqlQualityAlerts([quality], [], []);
  const mixed = partitionCodeqlQualityAlerts([quality, httpToFile], [], []);
  assert.deepEqual(mixed.eligible, alone.eligible);
  assert.deepEqual(mixed.unassigned, alone.unassigned);
  assert.equal(isCodeqlSecurityAlert(quality), false);
});

test("W1-T8820: security packages lead, most severe rule first", async () => {
  const packages = codeqlSecurityRulePackages([
    httpToFile, alert("22", "js/http-to-file-access", "medium", ["security"]),
    alert("40", "js/command-line-injection", "critical", ["security"]),
    alert("50", "js/path-injection", "high", ["security"]),
  ], []);
  assert.deepEqual(packages.map((p) => [p.ruleId, p.severity]), [
    ["js/command-line-injection", "critical"], ["js/path-injection", "high"], ["js/http-to-file-access", "medium"],
  ]);
  const filed: string[] = [];
  const result = await runOpportunityIntake(ports([quality, httpToFile, alert("40", "js/command-line-injection", "critical", ["security"])], filed));
  assert.equal(result.status, "promoted");
  assert.deepEqual(filed, ["codeql-security:js/command-line-injection"]);
});

test("W1-T8820: an operator-rejected security alert is left out of its package", () => {
  const rejected = { id: "fb-1", ts: clock.iso(), raw: "", origin: "alert#code-scanning-20", status: "rejected", attachments: [], proposal_pr: null } as unknown as FeedbackEntry;
  assert.deepEqual(codeqlSecurityRulePackages([httpToFile], [rejected]), []);
});

test("W1-T8820: an unreadable code-scanning source names both CodeQL sources unavailable", () => {
  const { unavailable } = collectOpportunityCandidates({ ...ports([]), readCodeql: () => ({ ok: false, error: "HTTP 403" }) });
  assert.ok(unavailable.some((line) => line.startsWith("codeql-security unavailable: Error: HTTP 403")));
  assert.ok(unavailable.some((line) => line.startsWith("codeql-quality unavailable: Error: HTTP 403")));
});

test("W1-T8820: the live intake rung files one registry proposal per security rule and retires a closed one", () => {
  const dir = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}w1-t8820-`));
  try {
    const registry = join(dir, "inbox-proposals.json");
    writeFileSync(registry, JSON.stringify({ proposals: [{ id: "codeql-security:js/gone-rule", summary: "old", evidenceAnchors: [] }, { id: "other:1", summary: "keep", evidenceAnchors: [] }] }));
    const critical = alert("1354", "js/request-forgery", "critical", ["security"], { location: { path: "src/lib/github-http-read.ts", startLine: 209 } });
    const first = reconcileCodeqlSecurityProposals(registry, [quality, httpToFile, critical], []);
    assert.equal(first.packages, 2);
    assert.deepEqual(first.createdProposalIds.sort(), ["codeql-security:js/http-to-file-access", "codeql-security:js/request-forgery"]);
    assert.deepEqual(first.retiredProposalIds, ["codeql-security:js/gone-rule"]);
    const saved = loadProposalRegistry(registry);
    assert.deepEqual(saved.map((p) => p.id).sort(), ["codeql-security:js/http-to-file-access", "codeql-security:js/request-forgery", "other:1"]);
    assert.match(saved.find((p) => p.id === "codeql-security:js/request-forgery")!.summary, /\(critical\).*#1354 src\/lib\/github-http-read\.ts:209/);
    const again = reconcileCodeqlSecurityProposals(registry, [quality, httpToFile, critical], []);
    assert.deepEqual([again.createdProposalIds, again.updatedProposalIds, again.retiredProposalIds], [[], [], []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

