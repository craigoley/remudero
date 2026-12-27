import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { parseDocument } from "yaml";
import { runAlertLane } from "#src/lib/alert-lane.js";
import {
  escalate, escalationIssueTitle, findDuplicateEscalation, ghIssueGateway, labelledIssuesRestArgs,
  NEEDS_HUMAN_LABEL, renderIssueBody, withCodeRepositoryField,
} from "#src/lib/escalate.js";
import { DECISION_RELEVANT_LEDGER_STEPS } from "#src/lib/ledger.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import type { OpsPollDeps } from "#src/lib/ops.js";
import { ghAlertGateway } from "#src/lib/ops.js";
import { ghStubPath, pathWith } from "#test/helpers/gh-stub.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { readLedgerLines } from "#src/lib/status.js";
import {
  alertFeedbackId,
  alertLaneHistory,
  alertOriginId,
  alertTaskId,
  buildAlertEscalation,
  newCriticalAlerts,
  normalizeCodeScanningAlert,
  normalizeDependabotAlert,
  normalizeSecretScanningAlert,
  pollAlerts,
  priorEscalatedAlertIds,
  renderAlertRaw,
  renderAlertsSummary,
  summarizeAlerts,
  type AlertGateway,
  type RawAlert,
} from "../src/lib/ops.js";
import { summarize as summarizeDigest, renderDigest } from "../src/lib/digest.js";
import { feedbackEntryPath, listFeedback } from "../src/lib/feedback.js";
import type { IssueGateway } from "../src/lib/escalate.js";

function tmpRoot(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function ledgerPath(): string {
  return join(tmpRoot("rmd-ops-"), "ledger.ndjson");
}

function fakeIssues(): IssueGateway & { calls: Array<{ title: string; body: string; labels: string[] }> } {
  const calls: Array<{ title: string; body: string; labels: string[] }> = [];
  let n = 0;
  return {
    calls,
    create(title, body, labels) {
      calls.push({ title, body, labels });
      n++;
      return `https://github.com/craigoley/remudero/issues/${100 + n}`;
    },
  };
}

// ── Seeded payloads (fixture-driven, per the acceptance's own proof shape) ──
// Shapes mirror the real `gh api repos/<owner>/<repo>/{code-scanning,dependabot,
// secret-scanning}/alerts` responses (field names per GitHub's REST docs) — a
// critical code-scanning alert, a high dependabot alert, an open secret-scanning
// alert (no severity field — always treated as critical, see normalizeSecretScanningAlert),
// plus one LOW code-scanning alert and one CLOSED dependabot alert that must NOT
// escalate, proving the severity + open-state gates actually gate.

const NOW = Date.parse("2026-07-20T12:00:00Z");

const CODE_SCANNING_RAW = [
  {
    number: 5,
    state: "open",
    created_at: "2026-07-15T12:00:00Z", // 5 days old
    html_url: "https://github.com/craigoley/remudero/security/code-scanning/5",
    rule: { id: "js/sql-injection", description: "SQL injection", security_severity_level: "critical" },
  },
  {
    number: 6,
    state: "open",
    created_at: "2026-07-19T12:00:00Z", // 1 day old
    html_url: "https://github.com/craigoley/remudero/security/code-scanning/6",
    rule: { id: "js/unused-var", description: "Unused variable", security_severity_level: "low" },
  },
];

const DEPENDABOT_RAW = [
  {
    number: 12,
    state: "open",
    created_at: "2026-07-10T12:00:00Z", // 10 days old
    html_url: "https://github.com/craigoley/remudero/security/dependabot/12",
    security_advisory: { severity: "high", summary: "prototype pollution in lodash" },
    dependency: { package: { name: "lodash" } },
  },
  {
    number: 13,
    state: "fixed", // closed — must not count as open, must not escalate
    created_at: "2026-07-01T12:00:00Z",
    html_url: "https://github.com/craigoley/remudero/security/dependabot/13",
    security_advisory: { severity: "critical", summary: "already fixed" },
    dependency: { package: { name: "old-pkg" } },
  },
];

const SECRET_SCANNING_RAW = [
  {
    number: 3,
    state: "open",
    created_at: "2026-07-20T06:00:00Z", // 0.25 days old
    html_url: "https://github.com/craigoley/remudero/security/secret-scanning/3",
    secret_type_display_name: "AWS Access Key",
    secret_type: "aws_access_key_id",
  },
];

function seededGateway(): AlertGateway {
  return {
    codeScanning: () => CODE_SCANNING_RAW.map(normalizeCodeScanningAlert),
    dependabot: () => DEPENDABOT_RAW.map(normalizeDependabotAlert),
    secretScanning: () => SECRET_SCANNING_RAW.map(normalizeSecretScanningAlert),
  };
}

// ── Normalizers ──────────────────────────────────────────────────────────

test("normalizeCodeScanningAlert reads security_severity_level, falls back to rule.severity, else unknown", () => {
  assert.equal(normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]).severity, "critical");
  assert.equal(normalizeCodeScanningAlert({ rule: { severity: "error" } }).severity, "high");
  assert.equal(normalizeCodeScanningAlert({ rule: { severity: "warning" } }).severity, "medium");
  assert.equal(normalizeCodeScanningAlert({ rule: { severity: "note" } }).severity, "low");
  assert.equal(normalizeCodeScanningAlert({}).severity, "unknown");
});

test("W1-T4273: normalizeCodeScanningAlert extracts most_recent_instance location and message, absent when omitted", () => {
  const alert = normalizeCodeScanningAlert({
    ...CODE_SCANNING_RAW[0],
    most_recent_instance: {
      location: { path: "src/lib/ops.ts", start_line: 121, end_line: 124 },
      message: { text: "A tainted value reaches this call." },
    },
  });
  assert.deepEqual(alert.location, { path: "src/lib/ops.ts", startLine: 121, endLine: 124 });
  assert.equal(alert.instanceMessage, "A tainted value reaches this call.");
  const noInstance = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  assert.equal(Object.hasOwn(noInstance, "location"), false);
  assert.equal(Object.hasOwn(noInstance, "instanceMessage"), false);
  const noPath = normalizeCodeScanningAlert({
    most_recent_instance: { location: { start_line: 9 }, message: { text: "Instance without a path" } },
  });
  assert.equal(Object.hasOwn(noPath, "location"), false);
  assert.equal(noPath.instanceMessage, "Instance without a path");
});

test("W1-T4273: dependabot, secret-scanning and instance-less code-scanning alerts normalize unchanged", () => {
  const dependabot = normalizeDependabotAlert(DEPENDABOT_RAW[0]);
  const secret = normalizeSecretScanningAlert(SECRET_SCANNING_RAW[0]);
  const code = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  assert.deepEqual([dependabot.severity, dependabot.summary, dependabot.url], [
    "high", "prototype pollution in lodash", "https://github.com/craigoley/remudero/security/dependabot/12",
  ]);
  assert.deepEqual([secret.severity, secret.summary, secret.url], [
    "critical", "AWS Access Key", "https://github.com/craigoley/remudero/security/secret-scanning/3",
  ]);
  assert.deepEqual([code.severity, code.summary, code.url], [
    "critical", "SQL injection", "https://github.com/craigoley/remudero/security/code-scanning/5",
  ]);
  for (const alert of [dependabot, secret, code]) {
    assert.equal(Object.hasOwn(alert, "location"), false);
    assert.equal(Object.hasOwn(alert, "instanceMessage"), false);
  }
});

test("normalizeDependabotAlert maps GitHub's 'moderate' to this module's 'medium'", () => {
  assert.equal(normalizeDependabotAlert(DEPENDABOT_RAW[0]).severity, "high");
  assert.equal(normalizeDependabotAlert({ security_advisory: { severity: "moderate" } }).severity, "medium");
  assert.equal(normalizeDependabotAlert({ security_advisory: { severity: "MODERATE" } }).severity, "medium");
});

test("normalizeSecretScanningAlert always assigns critical — the API reports no severity", () => {
  const a = normalizeSecretScanningAlert(SECRET_SCANNING_RAW[0]);
  assert.equal(a.severity, "critical");
  assert.equal(a.summary, "AWS Access Key");
});

// ── summarizeAlerts: counts + ages (acceptance: "the digest block (counts + ages)") ──

test("summarizeAlerts folds open alerts into per-source counts + oldest-age-days, excluding closed ones", () => {
  const all = [
    ...CODE_SCANNING_RAW.map(normalizeCodeScanningAlert),
    ...DEPENDABOT_RAW.map(normalizeDependabotAlert),
    ...SECRET_SCANNING_RAW.map(normalizeSecretScanningAlert),
  ];
  const s = summarizeAlerts(all, NOW);
  assert.equal(s.totalOpen, 4); // #13 (fixed) excluded — 2 code-scanning + 1 dependabot + 1 secret-scanning
  assert.deepEqual(s.bySource["code-scanning"].counts, { critical: 1, high: 0, medium: 0, low: 1, unknown: 0 });
  assert.equal(s.bySource["code-scanning"].total, 2);
  assert.ok(s.bySource["code-scanning"].oldestOpenAgeDays! >= 4.9 && s.bySource["code-scanning"].oldestOpenAgeDays! <= 5.1);
  assert.deepEqual(s.bySource.dependabot.counts, { critical: 0, high: 1, medium: 0, low: 0, unknown: 0 });
  assert.equal(s.bySource.dependabot.total, 1); // #13 excluded (closed)
  assert.deepEqual(s.bySource["secret-scanning"].counts, { critical: 1, high: 0, medium: 0, low: 0, unknown: 0 });
});

test("summarizeAlerts on an empty list renders (none open) per source via renderAlertsSummary", () => {
  const s = summarizeAlerts([], NOW);
  assert.equal(s.totalOpen, 0);
  const text = renderAlertsSummary(s);
  assert.match(text, /code-scanning \(none open\)/);
  assert.match(text, /dependabot \(none open\)/);
  assert.match(text, /secret-scanning \(none open\)/);
});

test("renderAlertsSummary names severities + oldest age per source", () => {
  const all = [...CODE_SCANNING_RAW.map(normalizeCodeScanningAlert), ...SECRET_SCANNING_RAW.map(normalizeSecretScanningAlert)];
  const text = renderAlertsSummary(summarizeAlerts(all, NOW));
  assert.match(text, /code-scanning 1 critical, 1 low \(oldest 5d\)/);
  assert.match(text, /secret-scanning 1 critical/);
});

// ── newCriticalAlerts: severity + open-state gate, dedup against prior escalations ──

test("newCriticalAlerts keys on the repository-qualified id", () => {
  const all = [
    ...CODE_SCANNING_RAW.map(normalizeCodeScanningAlert), // #5 critical/open, #6 low/open
    ...DEPENDABOT_RAW.map(normalizeDependabotAlert), // #12 high/open, #13 critical/fixed
    ...SECRET_SCANNING_RAW.map(normalizeSecretScanningAlert), // #3 critical/open
  ];
  const prior = new Set([alertTaskId(all[0]), "alert-craigoley-other-repo-code-scanning-5"]);
  const fresh = newCriticalAlerts(all, prior, "craigoley", "remudero");
  const ids = fresh.map(alertTaskId).sort();
  assert.deepEqual(ids, ["alert-code-scanning-5", "alert-dependabot-12", "alert-secret-scanning-3"]);

  prior.add("alert-craigoley-remudero-code-scanning-5");
  const afterDedup = newCriticalAlerts(all, prior, "craigoley", "remudero");
  assert.deepEqual(
    afterDedup.map(alertTaskId).sort(),
    ["alert-dependabot-12", "alert-secret-scanning-3"],
  );
});

test("buildAlertEscalation names the repository in its task id", () => {
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  const e = buildAlertEscalation(alert, "craigoley", "remudero");
  assert.equal(e.class, "MANUAL");
  assert.equal(e.taskId, "alert-craigoley-remudero-code-scanning-5");
  assert.equal(e.recommendation, "fix");
  assert.deepEqual(
    e.options.map((o) => o.label),
    ["fix", "dismiss"],
  );
  assert.match(e.detail, /SQL injection/);
});

test("buildAlertEscalation carries its unqualified id as the only alias", () => {
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  assert.deepEqual(buildAlertEscalation(alert, "craigoley", "remudero").taskIdAliases, ["alert-code-scanning-5"]);
});

test("an open pre-change alert issue is matched by its unqualified task id", async (t) => {
  const root = ownedFixtureDir(t, "ops-legacy-escalation").dir;
  const ledgerPath = join(root, "ledger.ndjson");
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  const legacy = { ...buildAlertEscalation(alert, "craigoley", "remudero"), taskId: "alert-code-scanning-5" };
  const url = "https://github.com/craigoley/remudero/issues/41";
  const comments: string[] = [];
  const issues = {
    ...fakeIssues(),
    listOpen: () => [{ number: 41, url, title: escalationIssueTitle(legacy), body: renderIssueBody(legacy) }],
    comment: (issueUrl: string) => { comments.push(issueUrl); },
  };

  const result = await pollAlerts("craigoley", "remudero", {
    alerts: { codeScanning: () => [alert], dependabot: () => [], secretScanning: () => [] },
    issues, ledgerPath, root, landingStateRoot: root, runId: "OPS-LEGACY", now: () => NOW,
  });

  assert.deepEqual(result.escalated.map(({ issueUrl }) => issueUrl), [url]);
  assert.equal(issues.calls.length, 0);
  assert.deepEqual(comments, [url]);
  const deduped = readLedgerLines(ledgerPath).find((row) => row.step === "escalation.deduped");
  assert.equal(deduped?.task_id, "alert-craigoley-remudero-code-scanning-5");
});

test("a legacy alias never matches another repository's issue", () => {
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  const own = buildAlertEscalation(alert, "craigoley", "remudero");
  const legacy = { ...own, taskId: "alert-code-scanning-5" };
  const pool = "craigoley/private-ops";
  const row = {
    number: 41, state: "open", html_url: `https://github.com/${pool}/issues/41`,
    title: escalationIssueTitle(legacy),
    body: withCodeRepositoryField(renderIssueBody(legacy), "craigoley/remudero"),
  };
  const gatewayOptions = {
    destination: () => ({ outcome: "named" as const, repository: pool }),
    exec: (args: string[]) => {
      assert.deepEqual(args, labelledIssuesRestArgs(pool, NEEDS_HUMAN_LABEL, "open"));
      return JSON.stringify([row]);
    },
  };

  const other = buildAlertEscalation({
    ...alert, url: "https://github.com/craigoley/other-repo/security/code-scanning/5",
  }, "craigoley", "other-repo");
  const otherIssues = ghIssueGateway("craigoley", "other-repo", gatewayOptions);
  const ownIssues = ghIssueGateway("craigoley", "remudero", gatewayOptions);
  assert.equal(findDuplicateEscalation(other, { issues: otherIssues }), undefined);
  assert.equal(findDuplicateEscalation(own, { issues: ownIssues })?.url, row.html_url);
});

// ── priorEscalatedAlertIds ────────────────────────────────────────────────

test("priorEscalatedAlertIds reads every escalation.issue_opened task_id, any class/source", () => {
  const ids = priorEscalatedAlertIds([
    { step: "escalation.issue_opened", task_id: "alert-dependabot-12", class: "MANUAL" },
    { step: "escalation.issue_opened", task_id: "W1-TX", class: "BLOCKED" }, // non-alert escalation, still counted
    { step: "verdict", task_id: "alert-dependabot-12" }, // wrong step — ignored
  ]);
  assert.deepEqual([...ids].sort(), ["W1-TX", "alert-dependabot-12"]);
});

// ── pollAlerts: the end-to-end acceptance shape ─────────────────────────────
// "seeded alert payloads produce the digest block (counts + ages) and exactly
// ONE escalation per NEW critical, with NO duplicate on re-poll."

test("the poll escalates each open critical alert exactly once across two polls", async () => {
  const path = ledgerPath();
  const issues = fakeIssues();
  const deps = {
    alerts: seededGateway(),
    issues,
    ledgerPath: path,
    runId: "OPS-1",
    root: tmpRoot("rmd-ops-root-"),
    now: () => NOW,
  };

  const first = await pollAlerts("craigoley", "remudero", deps);
  assert.equal(first.newCritical.length, 3); // #5 code-scanning, #12 dependabot, #3 secret-scanning
  assert.equal(first.escalated.length, 3);
  assert.equal(issues.calls.length, 3);
  assert.deepEqual(
    first.escalated.map((e) => e.alert.source).sort(),
    ["code-scanning", "dependabot", "secret-scanning"],
  );
  // Every escalation issue carries the needs-human queue label (escalate.ts's own invariant).
  for (const call of issues.calls) assert.ok(call.labels.includes("needs-human"));

  const second = await pollAlerts("craigoley", "remudero", { ...deps, runId: "OPS-2" });
  assert.equal(second.newCritical.length, 0, "re-poll of the SAME payloads must find nothing new to escalate");
  assert.equal(second.escalated.length, 0, "re-poll must open ZERO new issues");
  assert.equal(issues.calls.length, 3, "no additional gh issue create calls happened on the re-poll");

  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const polled = lines.filter((l) => l.step === "ops.alerts_polled");
  assert.equal(polled.length, 2, "one ops.alerts_polled ledger line per real poll");
  assert.equal(polled[1].new_critical_count, 0);
  const opened = lines.filter((l) => l.step === "escalation.issue_opened");
  assert.deepEqual(opened.map((l) => l.task_id).sort(), [
    "alert-craigoley-remudero-code-scanning-5",
    "alert-craigoley-remudero-dependabot-12",
    "alert-craigoley-remudero-secret-scanning-3",
  ]);
});

test("two repositories sharing one ledger each escalate their own alert number 5", async () => {
  const root = tmpRoot("rmd-ops-root-");
  const path = join(root, "ledger.ndjson");
  const alerts: AlertGateway = {
    codeScanning: (owner, repo) => [normalizeCodeScanningAlert({
      ...CODE_SCANNING_RAW[0], html_url: `https://github.com/${owner}/${repo}/security/code-scanning/5`,
    })],
    dependabot: () => [],
    secretScanning: () => [],
  };
  const targets = [["first", fakeIssues()], ["second", fakeIssues()]] as const;
  const deps = { alerts, ledgerPath: path, root, now: () => NOW };

  for (const [repo, issues] of targets) {
    const result = await pollAlerts("acme", repo, { ...deps, issues, runId: `OPS-${repo}` });
    assert.deepEqual(result.escalated.map(({ alert }) => alert.id), ["5"], repo);
  }
  for (const [repo, issues] of targets) {
    const result = await pollAlerts("acme", repo, { ...deps, issues, runId: `OPS-${repo}-again` });
    assert.deepEqual(result.escalated, [], repo);
    assert.equal(issues.calls.length, 1, repo);
    assert.ok(issues.calls[0].body.split("\n").includes(`**Task:** alert-acme-${repo}-code-scanning-5`));
  }

  const lines = readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual([...priorEscalatedAlertIds(lines)].sort(), ["alert-acme-first-code-scanning-5", "alert-acme-second-code-scanning-5"]);
});

test("pollAlerts --dry-run previews newCritical but escalates nothing, captures no feedback, and writes no ledger line", async () => {
  const path = ledgerPath();
  const issues = fakeIssues();
  const root = tmpRoot("rmd-ops-root-");
  const result = await pollAlerts("craigoley", "remudero", {
    alerts: seededGateway(),
    issues,
    ledgerPath: path,
    runId: "OPS-DRY",
    root,
    now: () => NOW,
    dryRun: true,
  });
  assert.equal(result.newCritical.length, 3);
  assert.equal(result.escalated.length, 0);
  assert.equal(result.feedbackCreated.length, 0);
  assert.equal(issues.calls.length, 0);
  assert.deepEqual(listFeedback(root), [], "a dry-run poll must capture no feedback entries");
  assert.equal(existsSync(path), false, "a dry-run poll must leave no ledger trace (not even an empty file) — a real poll afterward still acts");

  // A REAL poll after the dry-run still escalates + captures normally (no phantom dedup entry).
  const real = await pollAlerts("craigoley", "remudero", {
    alerts: seededGateway(),
    issues,
    ledgerPath: path,
    runId: "OPS-REAL",
    root,
    now: () => NOW,
  });
  assert.equal(real.escalated.length, 3);
  assert.equal(real.feedbackCreated.length, 4, "one feedback entry per OPEN alert, any severity (#13 fixed excluded)");
});

// ── digest.ts integration: the ops.alerts_polled ledger line surfaces in the digest ──

test("digest.summarize picks up the latest ops.alerts_polled snapshot inside its window, and renderDigest prints an alerts: line", async () => {
  const path = ledgerPath();
  const issues = fakeIssues();
  await pollAlerts("craigoley", "remudero", {
    alerts: seededGateway(),
    issues,
    ledgerPath: path,
    runId: "OPS-1",
    root: tmpRoot("rmd-ops-root-"),
    now: () => NOW,
  });
  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const s = summarizeDigest(lines, "2026-07-01T00:00:00.000Z");
  assert.ok(s.alerts, "digest summary must carry the alerts snapshot");
  assert.equal(s.alerts!.totalOpen, 4);
  const text = renderDigest(s);
  assert.match(text, /alerts: code-scanning 1 critical/);
  assert.match(text, /alerts: .*secret-scanning 1 critical/);
});

// ── alertOriginId / alertFeedbackId / renderAlertRaw ────────────────────────

test("alertOriginId is '<source>-<id>', the alert# origin payload", () => {
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  assert.equal(alertOriginId(alert), "code-scanning-5");
});

test("alertFeedbackId is deterministic and slugs owner/repo into a safe filename", () => {
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  assert.equal(alertFeedbackId("craigoley", "remudero", alert), "fb-alert-craigoley-remudero-code-scanning-5");
  assert.equal(
    alertFeedbackId("Acme-Corp", "My.Repo", { source: "dependabot", id: "1" }),
    "fb-alert-acme-corp-my-repo-dependabot-1",
  );
});

test("the repository-qualified alert task id is slugged like the feedback id", () => {
  const alert = normalizeDependabotAlert(DEPENDABOT_RAW[0]);
  const taskId = buildAlertEscalation(alert, "Acme-Corp", "My._Repo").taskId;
  assert.equal(taskId, "alert-acme-corp-my-repo-dependabot-12");
  assert.equal(`fb-${taskId}`, alertFeedbackId("Acme-Corp", "My._Repo", alert));
  assert.match(taskId, /^[a-z0-9-]+$/);
});

test("renderAlertRaw names source/id/severity/summary and carries the alert url", () => {
  const alert = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  const raw = renderAlertRaw("craigoley", "remudero", alert);
  assert.match(raw, /craigoley\/remudero code-scanning alert #5 \[critical\]: SQL injection/);
  assert.match(raw, /^https:\/\/github\.com\/craigoley\/remudero\/security\/code-scanning\/5$/m);
});

test("W1-T4273: renderAlertRaw appends location and instance message, byte-identical without a location", () => {
  const base = "craigoley/remudero code-scanning alert #5 [critical]: SQL injection\n\n"
    + "https://github.com/craigoley/remudero/security/code-scanning/5";
  const withoutInstance = normalizeCodeScanningAlert(CODE_SCANNING_RAW[0]);
  assert.equal(renderAlertRaw("craigoley", "remudero", withoutInstance), base);
  const withInstance: RawAlert = {
    ...withoutInstance,
    location: { path: "src/lib/ops.ts", startLine: 121, endLine: 124 },
    instanceMessage: "A tainted value reaches this call.",
  };
  assert.equal(renderAlertRaw("craigoley", "remudero", withInstance),
    `${base}\n\nsrc/lib/ops.ts:121-124\nA tainted value reaches this call.`);
});

// ── pollAlerts feedback capture: the W1-T56 acceptance shape ───────────────
// "a seeded alert becomes a plan/feedback artifact with origin: alert#<id> and
// rmd triage proposes a corrective task citing that alert id."

test("the alert origin provenance is unchanged by the repository-qualified id", async () => {
  const root = tmpRoot("rmd-ops-root-");
  const path = ledgerPath();
  const issues = fakeIssues();
  const result = await pollAlerts("craigoley", "remudero", {
    alerts: seededGateway(),
    issues,
    ledgerPath: path,
    runId: "OPS-1",
    root,
    now: () => NOW,
  });

  // 4 open alerts total: code-scanning #5 (critical), #6 (low); dependabot #12 (high); secret-scanning #3.
  // #13 (dependabot, fixed) must NOT get a feedback entry.
  assert.equal(result.feedbackCreated.length, 4);
  const entries = listFeedback(root);
  assert.equal(entries.length, 4);
  const byOrigin = Object.fromEntries(entries.map((e) => [e.origin, e]));
  assert.ok(byOrigin["alert#code-scanning-5"]);
  assert.ok(byOrigin["alert#code-scanning-6"], "LOW severity alerts are captured too, not just critical/high");
  assert.ok(byOrigin["alert#dependabot-12"]);
  assert.ok(byOrigin["alert#secret-scanning-3"]);
  assert.equal(byOrigin["alert#code-scanning-6"].status, "new");
  assert.match(byOrigin["alert#dependabot-12"].raw, /craigoley\/remudero dependabot alert #12 \[high\]/);

  assert.ok(existsSync(feedbackEntryPath(root, "fb-alert-craigoley-remudero-code-scanning-5")));
  assert.ok(existsSync(feedbackEntryPath(root, "fb-alert-craigoley-remudero-secret-scanning-3")));

  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const critical = result.newCritical.find((alert) => alert.source === "code-scanning");
  assert.ok(critical);
  assert.equal(alertOriginId(critical), "code-scanning-5");
  assert.equal(byOrigin["alert#code-scanning-5"].origin, "alert#code-scanning-5");
  assert.ok(priorEscalatedAlertIds(lines).has("alert-craigoley-remudero-code-scanning-5"));
  const polled = lines.filter((l) => l.step === "ops.alerts_polled");
  assert.equal(polled[0].feedback_created, 4);
});

test("pollAlerts re-poll of the SAME open alerts captures NOTHING new (id-keyed dedup)", async () => {
  const root = tmpRoot("rmd-ops-root-");
  const path = ledgerPath();
  const issues = fakeIssues();
  const deps = { alerts: seededGateway(), issues, ledgerPath: path, root, now: () => NOW };

  const first = await pollAlerts("craigoley", "remudero", { ...deps, runId: "OPS-1" });
  assert.equal(first.feedbackCreated.length, 4);

  const second = await pollAlerts("craigoley", "remudero", { ...deps, runId: "OPS-2" });
  assert.equal(second.feedbackCreated.length, 0, "re-poll must capture ZERO new feedback entries");
  assert.equal(listFeedback(root).length, 4, "no duplicate entries on disk");

  const lines = readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const polled = lines.filter((l) => l.step === "ops.alerts_polled");
  assert.equal(polled[0].feedback_created, 4);
  assert.equal(polled[1].feedback_created, 0);
});

function alertCapturePolicyFixture(t: TestContext, policyFile = "plan/alert-policy.yaml") {
  const root = ownedFixtureDir(t, "ops-capture-policy").dir;
  const policyPath = join(root, policyFile);
  mkdirSync(dirname(policyPath), { recursive: true });
  writeFileSync(policyPath, readFileSync(join(REPO_ROOT, "plan", "alert-policy.yaml")));
  const deps: OpsPollDeps = {
    alerts: {
      ...seededGateway(),
      codeScanning: () => [
        ...CODE_SCANNING_RAW.map(normalizeCodeScanningAlert),
        normalizeCodeScanningAlert({
          ...CODE_SCANNING_RAW[1], number: 7, rule: { security_severity_level: "medium" },
        }),
        normalizeCodeScanningAlert({ ...CODE_SCANNING_RAW[1], number: 8, rule: {} }),
      ],
    },
    issues: fakeIssues(),
    ledgerPath: join(root, "ledger.ndjson"),
    runId: "OPS-CAPTURE",
    root,
    now: () => NOW,
  };
  return {
    root,
    policyPath,
    ledgerPath: deps.ledgerPath,
    poll: (runId = deps.runId) => pollAlerts("craigoley", "remudero", { ...deps, runId }),
    origins: () => listFeedback(root).map((entry) => entry.origin).sort(),
  };
}

const FLOOR_ORIGINS = [
  "alert#code-scanning-5",
  "alert#code-scanning-8",
  "alert#dependabot-12",
  "alert#secret-scanning-3",
] as const;
const DIGEST_ONLY_ORIGINS = ["alert#code-scanning-6", "alert#code-scanning-7"] as const;

test("a medium or low alert gets no plan feedback entry under the floor", async (t) => {
  const f = alertCapturePolicyFixture(t);
  await f.poll();
  const origins = f.origins();
  for (const origin of DIGEST_ONLY_ORIGINS) assert.ok(!origins.includes(origin), origin);

  const digest = summarizeDigest(readLedgerLines(f.ledgerPath), "2026-07-01T00:00:00.000Z");
  assert.equal(digest.alerts?.totalOpen, 6);
  assert.match(renderDigest(digest), /code-scanning 1 critical, 1 medium, 1 low, 1 unknown \(oldest 5d\)/);
});

test("a critical, high or unknown alert still captures exactly one feedback entry under the floor", async (t) => {
  const policyFile = "config/alerts.yaml";
  const f = alertCapturePolicyFixture(t, policyFile);
  mkdirSync(join(f.root, ".remudero"));
  writeFileSync(join(f.root, ".remudero", "layout.json"), JSON.stringify({ alertPolicy: policyFile }));

  const first = await f.poll();
  assert.deepEqual(f.origins(), FLOOR_ORIGINS);
  assert.deepEqual(first.escalated.map(({ alert }) => `${alert.source}-${alert.id}`), [
    "code-scanning-5", "dependabot-12", "secret-scanning-3",
  ]);
  const second = await f.poll("OPS-CAPTURE-2");
  assert.deepEqual(second.feedbackCreated, []);
  assert.deepEqual(second.escalated, []);
  assert.deepEqual(f.origins(), FLOOR_ORIGINS);
});

test("a policy with no capture key still captures every alert severity", async (t) => {
  const withFloor = alertCapturePolicyFixture(t);
  await withFloor.poll();
  assert.equal(withFloor.origins().length, FLOOR_ORIGINS.length);

  const f = alertCapturePolicyFixture(t);
  const policy = parseDocument(readFileSync(f.policyPath, "utf8"));
  assert.ok(policy.delete("feedback_capture_severities"));
  writeFileSync(f.policyPath, policy.toString());

  await f.poll();
  assert.deepEqual(f.origins(), [...FLOOR_ORIGINS, ...DIGEST_ONLY_ORIGINS].sort());
});

test("a custom capture list controls feedback independently of escalation", async (t) => {
  const f = alertCapturePolicyFixture(t);
  const policy = parseDocument(readFileSync(f.policyPath, "utf8"));
  policy.set("feedback_capture_severities", ["medium"]);
  writeFileSync(f.policyPath, policy.toString());

  const result = await f.poll();
  assert.deepEqual(f.origins(), ["alert#code-scanning-7"]);
  assert.deepEqual(result.escalated.map(({ alert }) => alert.severity), ["critical", "high", "critical"]);
});

test("malformed alert capture policies fall back to capturing every severity", async (t) => {
  for (const yaml of [
    "feedback_capture_severities: high\n",
    "feedback_capture_severities: [high, typo]\n",
    "feedback_capture_severities: [high\n",
  ]) {
    await t.test(yaml.trim(), async (subtest) => {
      const f = alertCapturePolicyFixture(subtest);
      writeFileSync(f.policyPath, yaml);
      await f.poll();
      assert.deepEqual(f.origins(), [...FLOOR_ORIGINS, ...DIGEST_ONLY_ORIGINS].sort());
    });
  }
});

test("digest renders '(no poll this window)' when rmd ops never ran inside the window", () => {
  const s = summarizeDigest([], "2026-07-01T00:00:00.000Z");
  assert.equal(s.alerts, undefined);
  assert.match(renderDigest(s), /alerts: \(no poll this window\)/);
});

function retirementFixture(t: TestContext) {
  const root = ownedFixtureDir(t, "ops-retirement").dir;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const alerts = seededGateway().codeScanning("o", "r").filter((a) => a.severity === "critical");
  const openIssues = new Set<string>();
  const closed: Array<{ url: string; comment: string }> = [];
  let created = 0;
  const issues: IssueGateway = {
    create: () => {
      const url = `https://github.com/o/r/issues/${++created}`;
      openIssues.add(url);
      return url;
    },
    listOpen: (label) => {
      assert.equal(label, "needs-human");
      return [...openIssues].map((url, index) => ({ number: index + 1, url }));
    },
    closeWithComment: (url, comment) => {
      closed.push({ url, comment });
      openIssues.delete(url);
    },
  };
  const deps: OpsPollDeps = {
    alerts: {
      codeScanning: () => alerts.filter((a) => a.source === "code-scanning"),
      dependabot: () => alerts.filter((a) => a.source === "dependabot"),
      secretScanning: () => alerts.filter((a) => a.source === "secret-scanning"),
    },
    issues, root, landingStateRoot: root, ledgerPath: join(root, "ledger.ndjson"), runId: "OPS-RETIRE",
  };
  const lines = (): Array<Record<string, unknown>> => existsSync(deps.ledgerPath)
    ? readFileSync(deps.ledgerPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const poll = (dryRun = false) => {
    t.mock.timers.tick(1000);
    return pollAlerts("o", "r", { ...deps, dryRun });
  };
  return { alerts, openIssues, closed, deps, lines, poll, created: () => created };
}

test("a closed alert's escalation is retired and an open alert's escalation stays open in the same poll", async (t) => {
  const f = retirementFixture(t);
  f.alerts.push(normalizeDependabotAlert(DEPENDABOT_RAW[0]), normalizeSecretScanningAlert(SECRET_SCANNING_RAW[0]));
  await f.poll();
  const unrelated = escalate({ ...buildAlertEscalation(f.alerts[0], "o", "r"), taskId: "W1-T999" }, f.deps);
  f.alerts[0].state = "fixed";
  f.alerts[2].state = "resolved";
  await f.poll();
  assert.deepEqual(f.closed.map((issue) => issue.url), ["https://github.com/o/r/issues/1", "https://github.com/o/r/issues/3"]);
  assert.deepEqual([...f.openIssues], ["https://github.com/o/r/issues/2", unrelated]);
  assert.match(f.closed[0].comment, /alert code-scanning #5 is no longer open.*dismissed or fixed on GitHub.*reopen to undo/i);
  assert.match(f.closed[1].comment, /alert secret-scanning #3/i);
  const retired = f.lines().filter((row) => row.step === "ops.alert_escalation_retired");
  assert.deepEqual(retired.map((row) => row.task_id), ["alert-o-r-code-scanning-5", "alert-o-r-secret-scanning-3"]);
  assert.equal(retired[0].issue_url, f.closed[0].url);
  assert.equal(retired[0].reason, f.closed[0].comment);
  assert.ok(DECISION_RELEVANT_LEDGER_STEPS.has("ops.alert_escalation_retired"));
});

test("an escalation recorded before ids named the repository retires only from its own repository's poll", async (t) => {
  const f = retirementFixture(t);
  const own = "https://github.com/o/r/issues/41", other = "https://github.com/o/second/issues/7";
  f.openIssues.add(own);
  const rows = [
    ["alert-code-scanning-9", own], ["alert-code-scanning-9", other], ["alert-o-second-code-scanning-9", other],
  ].map(([task_id, issue_url]) => JSON.stringify({ ts: new Date(0).toISOString(), step: "escalation.issue_opened", task_id, issue_url }));
  writeFileSync(f.deps.ledgerPath, `${rows.join("\n")}\n`);
  f.alerts.push({ ...f.alerts[0], id: "9" });
  await f.poll();
  assert.equal(f.closed.length, 0, "alert 9 is still open here");
  f.alerts[1].state = "fixed";
  await f.poll();
  assert.deepEqual(f.closed.map((issue) => issue.url).sort(), ["https://github.com/o/r/issues/2", own]);
});

test("a retirement happens once across repeated polls and a dry run closes nothing", async (t) => {
  const f = retirementFixture(t);
  await f.poll();
  f.alerts[0].state = "dismissed";
  const before = readFileSync(f.deps.ledgerPath, "utf8");
  await f.poll(true);
  assert.equal(readFileSync(f.deps.ledgerPath, "utf8"), before);
  assert.deepEqual(f.closed, []);
  await f.poll();
  // Even a stale issue listing cannot repeat a ledgered retirement.
  f.openIssues.add("https://github.com/o/r/issues/1");
  await f.poll();
  assert.equal(f.closed.length, 1);
  assert.equal(f.lines().filter((row) => row.step === "ops.alert_escalation_retired").length, 1);
});

test("a reopened alert whose escalation was retired is escalated again once", async (t) => {
  const f = retirementFixture(t);
  await f.poll();
  f.alerts[0].state = "fixed";
  await f.poll();
  assert.equal(f.closed.length, 1);
  f.alerts[0].state = "open";
  assert.equal((await f.poll()).escalated.length, 1);
  assert.equal((await f.poll()).escalated.length, 0);
  assert.equal(f.created(), 2);
  assert.deepEqual([...f.openIssues], ["https://github.com/o/r/issues/2"]);
  f.openIssues.add("https://github.com/o/r/issues/1");
  f.alerts[0].state = "fixed";
  await f.poll();
  assert.deepEqual(f.closed.map((issue) => issue.url), ["https://github.com/o/r/issues/1", "https://github.com/o/r/issues/2"]);
  assert.deepEqual([...f.openIssues], ["https://github.com/o/r/issues/1"], "a prior retirement still covers its old issue row");
});

test("an open alert escalation is never opened twice across polls", async (t) => {
  const f = retirementFixture(t);
  f.alerts.push(normalizeDependabotAlert(DEPENDABOT_RAW[0]));
  const lane = () => runAlertLane(f.alerts, { actSeverities: [], criticalPaths: {} }, {
    ledgerPath: f.deps.ledgerPath, runId: "ALERT-LANE",
    readLedger: () => alertLaneHistory(f.lines(), f.alerts, "o", "r"),
    escalate: async (alert) => escalate(buildAlertEscalation(alert, "o", "r"), f.deps),
    dispatch: async () => { assert.fail("critical alerts must escalate"); },
  });
  await f.poll();
  assert.equal((await lane()).skippedDuplicateEscalate.length, 2);
  assert.equal((await f.poll()).escalated.length, 0);
  f.alerts[0].state = "fixed";
  f.alerts[1].state = "dismissed";
  await f.poll();
  assert.equal(f.closed.length, 2);
  f.alerts[0].state = "open";
  f.alerts[1].state = "open";
  t.mock.timers.tick(1000);
  assert.equal((await lane()).escalated.length, 2);
  assert.equal((await f.poll()).escalated.length, 0);
  assert.equal((await lane()).skippedDuplicateEscalate.length, 2);
  assert.equal(f.created(), 4);
});

test("alert retirement refuses failed reads, missing capabilities, and failed closures, then retries", async (t) => {
  for (const failure of ["listOpen", "missing-list", "missing-close", "alert-read", "close", "not-listed"] as const) {
    await t.test(failure, async (t) => {
      const f = retirementFixture(t);
      await f.poll();
      f.alerts[0].state = "fixed";
      const listOpen = f.deps.issues.listOpen, close = f.deps.issues.closeWithComment;
      const codeScanning = f.deps.alerts.codeScanning;
      const warnings: unknown[][] = [];
      t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
      if (failure === "listOpen") f.deps.issues.listOpen = () => { throw new Error("issue read unavailable"); };
      if (failure === "missing-list") delete f.deps.issues.listOpen;
      if (failure === "missing-close") delete f.deps.issues.closeWithComment;
      if (failure === "alert-read") f.deps.alerts.codeScanning = () => { throw new Error("alert read unavailable"); };
      if (failure === "close") f.deps.issues.closeWithComment = () => { throw new Error("closure unavailable"); };
      if (failure === "not-listed") f.deps.issues.listOpen = () => [];
      await f.poll();
      assert.deepEqual(f.closed, []);
      assert.equal(f.lines().filter((row) => row.step === "ops.alert_escalation_retired").length, 0);
      if (failure !== "not-listed") assert.match(warnings.flat().join(" "), /unavailable|failed/);
      f.deps.issues.listOpen = listOpen;
      f.deps.issues.closeWithComment = close;
      f.deps.alerts.codeScanning = codeScanning;
      await f.poll();
      assert.equal(f.closed.length, 1);
    });
  }
});

test("the production alert gateway preserves escalations on failed or malformed reads and retires after recovery", async (t) => {
  for (const source of ["code-scanning", "dependabot", "secret-scanning"] as const) {
    for (const output of ["exit 1", "printf '%s' '{}'", "printf '%s' '['", "exit 0"]) {
      await t.test(`${source}: ${output}`, async (t) => {
        const f = retirementFixture(t);
        await f.poll();
        const bin = ghStubPath(`#!/bin/sh\ncase "$2" in\n  */${source}/alerts) ${output} ;;\n  *) printf '%s' '[]' ;;\nesac\n`);
        t.after(() => rmSync(dirname(bin), { recursive: true, force: true }));
        const savedPath = process.env.PATH;
        process.env.PATH = pathWith(bin);
        t.after(() => { process.env.PATH = savedPath; });
        const warnings: unknown[][] = [];
        t.mock.method(console, "warn", (...args: unknown[]) => warnings.push(args));
        f.deps.alerts = ghAlertGateway();
        await f.poll();
        assert.deepEqual(f.closed, []);
        assert.equal(f.lines().filter((row) => row.step === "ops.alert_escalation_retired").length, 0);
        assert.match(warnings.flat().join(" "), /alert read failed/);
        assert.equal(f.deps.alerts.readFailures?.has(source), true);
        const recoveryBin = ghStubPath("#!/bin/sh\nprintf '%s' '[][]'\n");
        t.after(() => rmSync(dirname(recoveryBin), { recursive: true, force: true }));
        process.env.PATH = pathWith(recoveryBin);
        await f.poll();
        assert.equal(f.deps.alerts.readFailures?.size, 0);
        assert.equal(f.closed.length, 1);
      });
    }
  }
});

test("alert escalation dedup uses newest ledger timestamps rather than union read order", () => {
  const opened = { task_id: "alert-code-scanning-5", step: "escalation.issue_opened", ts: "2026-12-17T01:00:00.000Z" };
  const retired = { ...opened, step: "ops.alert_escalation_retired", ts: "2026-12-17T02:00:00.000Z" };
  const reopened = { ...opened, ts: "2026-12-17T03:00:00.000Z" };
  for (const rows of [[opened, retired], [retired, opened]]) {
    assert.deepEqual([...priorEscalatedAlertIds(rows)], []);
  }
  for (const rows of [[opened, retired, reopened], [reopened, retired, opened]]) {
    assert.deepEqual([...priorEscalatedAlertIds(rows)], [opened.task_id]);
  }
});

test("paginated production alert reads keep every source's still-open escalation", async (t) => {
  const f = retirementFixture(t);
  f.alerts.push(normalizeDependabotAlert(DEPENDABOT_RAW[0]), normalizeSecretScanningAlert(SECRET_SCANNING_RAW[0]));
  await f.poll();
  const bin = ghStubPath(`#!/bin/sh
case "$2" in
  */code-scanning/alerts) printf '%s' '[]${JSON.stringify([CODE_SCANNING_RAW[0]])}' ;;
  */dependabot/alerts) printf '%s' '[]${JSON.stringify([DEPENDABOT_RAW[0]])}' ;;
  */secret-scanning/alerts) printf '%s' '[]${JSON.stringify(SECRET_SCANNING_RAW)}' ;;
  *) exit 1 ;;
esac
`);
  t.after(() => rmSync(dirname(bin), { recursive: true, force: true }));
  const savedPath = process.env.PATH;
  process.env.PATH = pathWith(bin);
  t.after(() => { process.env.PATH = savedPath; });
  f.deps.alerts = ghAlertGateway();
  const result = await f.poll();
  assert.equal(result.summary.totalOpen, 3);
  assert.equal(result.escalated.length, 0);
  assert.deepEqual(f.closed, []);
  assert.equal(f.openIssues.size, 3);
});
