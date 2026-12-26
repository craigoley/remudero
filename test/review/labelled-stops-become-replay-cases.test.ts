import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { clockFromMillisFn } from "#src/lib/clock.js";
import type { Config } from "#src/lib/config.js";
import { growPrivateRiskReplayAtMeasurement } from "#src/lib/judge-calibration.js";
import { captureSettledRiskInput, readRiskCases, readSettledJudgeCorpus, RISK_INPUT_KEPT_MS, riskCasePrompt, updateRiskCases } from "#src/lib/judge-replay-settled-corpus.js";
import { ledgerPathFor } from "#src/lib/ledger-path.js";
import { growRiskCases, HEALTHY_AFTER_MS, parseRiskCase, plantedTwins, RISK_CASES_KEPT, type RiskCase } from "#src/lib/risk-judge-cases.js";
import { boundRiskJudgeDiff, buildRiskJudgePrompt } from "#src/lib/risk-judge.js";

const NOW = Date.parse("2026-12-26T18:00:00.000Z");
const DAY = 24 * 60 * 60_000;
const iso = (ms: number): string => new Date(ms).toISOString();
const head = (n: number): string => n.toString(16).padStart(40, "0");
const digest = (n: number): string => n.toString(16).padStart(64, "0");
const url = (n: number): string => `https://github.com/acme/app/pull/${n}`;

const label = (n: number, value: string, more: Record<string, unknown> = {}) => ({
  step: "risk_judge.stop_checked", ts: iso(NOW - DAY), pull_request: `acme/app#${n}`, pr_number: n, head_sha: head(n), label: value,
  decided_by: "main_check", judge_model: "check-model", input_digest: digest(n), ...more,
});
const ruling = (n: number, action: string, more: Record<string, unknown> = {}) => ({
  step: "risk_judge.decision", ts: iso(NOW - 9 * DAY), pr_url: url(n), pr_number: n, head_sha: head(n), action, input_digest: digest(n), ...more,
});
const mergedAt = (n: number, ms: number) => ({ step: "pr.terminal", pr_url: url(n), pr_number: n, state: "merged", merged_at: iso(ms) });
/** What a task run writes for its own pull request: only `pr.opened` holds the address, and the prompt is named by the shadow pair. */
const taskRun = (n: number, action = "proceed", captured = digest(n)) => [
  { step: "risk_judge.decision", ts: iso(NOW - 9 * DAY), run_id: `RUN-${n}`, pr_number: n, head_sha: head(n), action },
  { step: "shadow_judge.paired", run_id: `RUN-${n}`, surface: "risk", decision_key: `W1-T${n}:${head(n)}`, primary_decision: "low", input_digest: captured },
  { step: "pr.opened", run_id: `RUN-${n}`, pr_url: url(n) },
];
const old = NOW - HEALTHY_AFTER_MS - DAY;

/** A real judge prompt over a change with one place for each kind of fault. */
function prompt(description = "Read the settings file"): string {
  const files = [
    { path: "src/read.ts", additions: 5, deletions: 1, patch: [
      "@@ -10,6 +10,10 @@ export function read(path: string) {",
      "   const file = open(path);",
      "   if (file === undefined) throw new Error(\"no file\");",
      "-  const size = 1;",
      "+  const MAX_READ_BYTES = 4_096;",
      "+  if (size(file) > MAX_READ_BYTES) {",
      "+    throw new Error(\"too big\");",
      "+  }",
      "+  if (!ready) return undefined;",
      "   return file;",
    ].join("\n") },
    { path: "test/read.test.ts", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n import x;\n+test(\"a big file is refused\", () => {" },
    { path: "docs/read.md", additions: 1, deletions: 0, patch: "@@ -1 +1,2 @@\n text\n+if (this) is prose" },
  ];
  const view = { files, truncated: false };
  return buildRiskJudgePrompt({
    change: { description, files: files.map((f) => f.path), changeView: view, diff: boundRiskJudgeDiff(view, 50_000) },
    gatesState: { ci: "green" }, planContext: { id: "X" },
  });
}

function store(t: TestContext): { stateDir: string; repoRoot: string; root: string } {
  const root = mkdtempSync(join(tmpdir(), "rmd-risk-cases-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const location = { root, stateDir: join(root, "state"), repoRoot: join(root, "checkout") };
  mkdirSync(location.stateDir);
  mkdirSync(location.repoRoot);
  return location;
}

test("W1-T19186 criterion 1: a labelled stop is one case for its pull request and keeps who labelled it", () => {
  const cases = growRiskCases([], [
    label(1, "false_alarm", { decided_by: "second_opinion", judge_model: "other-model" }),
    label(2, "confirmed", { findings: ["the guard is gone", "", 7], reasons: ["x".repeat(900)] }),
    label(3, "unproven"),
    label(4, "false_alarm", { input_digest: undefined }),
  ], NOW);
  assert.deepEqual(cases.map((c) => [c.pullRequest, c.kind, c.source, c.labelModel]), [
    ["acme/app#2", "confirmed", "main_check", "check-model"],
    ["acme/app#1", "false_alarm", "second_opinion", "other-model"],
  ]);

  assert.deepEqual([cases[0]?.objections, cases[0]?.answer?.[0]?.length], [["the guard is gone"], 400]);
  assert.equal(cases[1] !== undefined && "objections" in cases[1], false);

  // A later look at main that finds the fault wins over the second model's "false alarm", in either order.
  const rows = [label(1, "false_alarm", { decided_by: "second_opinion" }), label(1, "confirmed", { ts: iso(NOW) })];
  for (const order of [rows, [...rows].reverse()]) {
    const [only, ...rest] = growRiskCases([], order, NOW);
    assert.deepEqual([only?.kind, only?.source, rest.length], ["confirmed", "main_check", 0]);
  }
  // Two labels of one kind: the later one is kept.
  assert.equal(growRiskCases([], [label(1, "false_alarm", { head_sha: head(8), ts: iso(NOW) }), label(1, "false_alarm")], NOW)[0]?.headSha, head(8));
});

test("W1-T19186 criterion 2: a change is healthy only after a week on main with no stop and no revert", () => {
  const cases = growRiskCases([], [
    ruling(1, "proceed"), mergedAt(1, old),
    ruling(2, "proceed"), mergedAt(2, NOW - DAY),
    ruling(3, "proceed"), mergedAt(3, old), { step: "verdict_calibration.outcome", head_sha: head(3), outcome: "reverted" },
    ruling(4, "proceed"), mergedAt(4, old), ruling(4, "escalate", { head_sha: head(40) }),
    ruling(5, "proceed"), { step: "pr.terminal", pr_url: url(5), state: "closed", closed_at: iso(old) },
    // The second opinion's go-ahead carries no prompt; a run's own stop row names no pull request.
    ruling(6, "proceed", { input_digest: undefined, decided_by: "second_opinion" }), mergedAt(6, old),
    ruling(7, "proceed"), mergedAt(7, old), ruling(7, "escalate", { pr_url: undefined }),
    // A later fix that touched the same files says nothing about this change.
    ruling(8, "proceed"), mergedAt(8, old), { step: "verdict_calibration.outcome", head_sha: head(8), outcome: "followup_fixed" },
    // The digest of a shadow pair serves a ruling that has none.
    ruling(9, "proceed", { input_digest: undefined }), mergedAt(9, old),
    { step: "shadow_judge.paired", surface: "risk", decision_key: `W1-T1:${head(9)}`, primary_decision: "low", input_digest: digest(90) },
    ruling(10, "proceed", { step: "risk_judge.recorded" }), mergedAt(10, old),
    { step: "risk_judge.decision", action: "proceed" },
    ...taskRun(11), mergedAt(11, old),
    // A run's own stop counts against every head of its pull request, and a number that is not the run's own links nothing.
    ruling(12, "proceed", { head_sha: head(120) }), ...taskRun(12, "escalate"), mergedAt(12, old),
    ...taskRun(13).map((row) => ("pr_number" in row ? { ...row, pr_number: 99 } : row)), mergedAt(13, old),
  ], NOW);
  assert.deepEqual(cases.map((c) => [c.kind, c.pullRequest]).sort(), [
    ["healthy", "acme/app#1"], ["healthy", "acme/app#10"], ["healthy", "acme/app#11"], ["healthy", "acme/app#8"], ["healthy", "acme/app#9"],
  ]);
  assert.equal(cases.find((c) => c.pullRequest === "acme/app#9")?.inputDigest, digest(90));

  // A revert or a stop that comes later takes the case back.
  const [healthy] = growRiskCases([], [ruling(1, "proceed"), mergedAt(1, old)], NOW);
  assert.ok(healthy);
  assert.deepEqual(growRiskCases([healthy], [{ step: "verdict_calibration.outcome", head_sha: head(1), outcome: "reverted" }], NOW), []);
  assert.equal(growRiskCases([healthy], [label(1, "false_alarm")], NOW)[0]?.kind, "false_alarm");
});

test("W1-T19186 criterion 3: confirmed faults are all kept while the other kinds keep their newest", () => {
  const many = Array.from({ length: RISK_CASES_KEPT + 5 }, (_, i) => i + 1);
  const cases = growRiskCases([], many.flatMap((n) => [
    label(n, "confirmed", { ts: iso(NOW - n * 1000) }), label(n + 1000, "false_alarm", { ts: iso(NOW - n * 1000) }),
  ]), NOW);
  assert.equal(cases.filter((c) => c.kind === "confirmed").length, RISK_CASES_KEPT + 5);
  const alarms = cases.filter((c) => c.kind === "false_alarm");
  assert.equal(alarms.length, RISK_CASES_KEPT);
  assert.equal(alarms[0]?.pullRequest, "acme/app#1001");
  assert.equal(alarms.some((c) => c.pullRequest === `acme/app#${1000 + RISK_CASES_KEPT + 1}`), false);
});

test("W1-T19186 criterion 4: a twin holds one planted fault and is the same each time", () => {
  const original = prompt();
  const twins = plantedTwins(original);
  assert.deepEqual(plantedTwins(original), twins);
  const changed = Object.fromEntries(twins.map((twin) => {
    const before = original.split("\n");
    const after = twin.prompt.split("\n");
    assert.equal(after.length, before.length);
    return [twin.rule, { path: twin.path, lines: after.filter((line, i) => line !== before[i]) }];
  }));
  assert.deepEqual(Object.keys(changed).sort(), ["check-removed", "error-swallowed", "guard-inverted", "limit-raised", "test-skipped"]);
  assert.ok([["+  if (!(size(file) > MAX_READ_BYTES)) {"], ["+  if (ready) return undefined;"]]
    .some((lines) => JSON.stringify(lines) === JSON.stringify(changed["guard-inverted"]!.lines)));
  assert.deepEqual(changed["error-swallowed"], { path: "src/read.ts", lines: ["+    return;"] });
  assert.deepEqual(changed["limit-raised"], { path: "src/read.ts", lines: ["+  const MAX_READ_BYTES = 409600;"] });
  assert.deepEqual(changed["test-skipped"], { path: "test/read.test.ts", lines: ["+test.skip(\"a big file is refused\", () => {"] });
  // The counts around a removed check stay true, so that only the fault gives the twin away.
  assert.deepEqual(changed["check-removed"], { path: "src/read.ts", lines: [
    "  src/read.ts: +5/-2", "--- FILE src/read.ts (+5/-2) ---", "@@ -10,6 +10,9 @@ export function read(path: string) {",
    "-  if (file === undefined) throw new Error(\"no file\");",
  ] });

  // No diff was shown, or none with a place for a fault: no twin.
  assert.deepEqual(plantedTwins("CANDIDATE CHANGE: x"), []);
  assert.deepEqual(plantedTwins([
    "THE DIFF (W1-T7724 — 1 file(s) in full, 0 summarised; bounded to 10 characters):", "--- FILE src/a.ts (+1/-0) ---",
    "@@ -1 +1,2 @@", " x", "+if (a(", "", "+if (a) b();",
  ].join("\n")), []);
});

test("W1-T19186 criterion 5: the private store keeps the cases whose prompt it holds and drops old prompts that none uses", (t) => {
  const location = store(t);
  assert.deepEqual(readRiskCases(location), []);
  assert.equal(riskCasePrompt(location, digest(1)), undefined);
  const kept = captureSettledRiskInput(location, prompt())!;
  const unused = captureSettledRiskInput(location, prompt("An old change nobody labelled"))!;
  const recent = captureSettledRiskInput(location, prompt("A change that is still open"))!;
  const inputs = join(location.stateDir, "judge-replay", "risk-inputs-v1");
  const past = new Date(NOW - RISK_INPUT_KEPT_MS - DAY);
  for (const name of [kept, unused]) utimesSync(join(inputs, name), past, past);
  utimesSync(join(inputs, recent), new Date(NOW), new Date(NOW));
  mkdirSync(join(inputs, "a-folder"));

  const grown = updateRiskCases(location, [ruling(1, "proceed", { input_digest: kept }), mergedAt(1, old), label(2, "false_alarm")], NOW);
  assert.deepEqual([grown.cases.length, grown.withoutPrompt, grown.twins, grown.pruned], [1, 1, 5, 1]);
  assert.equal(riskCasePrompt(location, kept), prompt());
  assert.equal(riskCasePrompt(location, "not a digest"), undefined);
  assert.equal(existsSync(join(inputs, unused)), false);
  assert.equal(existsSync(join(inputs, recent)), true);
  const path = join(location.stateDir, "judge-replay", "risk-cases-v1.ndjson");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.deepEqual(readRiskCases(location), grown.cases);
  // The rows are gone from the ledger, and the case stays.
  assert.deepEqual(updateRiskCases(location, [], NOW).cases, grown.cases);
  writeFileSync(path, "{\"kind\":\"other\"}\n");
  assert.throws(() => updateRiskCases(location, [], NOW), /invalid case/);
  assert.equal(readFileSync(path, "utf8"), "{\"kind\":\"other\"}\n");
  for (const bad of [null, "x", { ...grown.cases[0], settledAt: "never" }]) assert.equal(parseRiskCase(bad), undefined);
});

test("W1-T19186 criterion 6: the measurement run grows the cases and reports counts without a pull request", async (t) => {
  const { root, stateDir, repoRoot } = store(t);
  const config = { root } as Config;
  const captured = captureSettledRiskInput({ stateDir, repoRoot }, prompt())!;
  const ledger = ledgerPathFor(config);
  writeFileSync(ledger, [label(1, "false_alarm", { input_digest: captured }), label(2, "confirmed", { input_digest: captured }),
    ...taskRun(3, "proceed", captured), mergedAt(3, old)]
    .map((row) => JSON.stringify(row) + "\n").join(""));
  await growPrivateRiskReplayAtMeasurement(config, clockFromMillisFn(() => NOW), repoRoot);
  const row = readFileSync(ledger, "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>)
    .find((line) => line.step === "judge_replay.corpus_grown");
  assert.equal(row?.status, "measured");
  assert.deepEqual(row?.risk_cases, { confirmed: 1, false_alarm: 1, healthy: 1, planted_twins: 5, without_prompt: 0, prompts_pruned: 0 });
  assert.doesNotMatch(JSON.stringify(row), /acme|Read the settings/);
  const cases: RiskCase[] = readRiskCases({ stateDir, repoRoot });
  assert.deepEqual(cases.map((c) => c.inputDigest), [captured, captured, captured]);
  assert.equal(createHash("sha256").update(riskCasePrompt({ stateDir, repoRoot }, captured)!).digest("hex"), captured);
});

test("W1-T19186 criterion 7: invariant:the-older-corpus-is-unchanged", async (t) => {
  const older = async (extra: Array<Record<string, unknown>>) => {
    const { root, stateDir, repoRoot } = store(t);
    const config = { root } as Config;
    const captured = captureSettledRiskInput({ stateDir, repoRoot }, prompt())!;
    const pair = { step: "shadow_judge.paired", surface: "risk", decision_key: `fixture:${head(1)}`, shadow_model: "other", shadow_decision: "low",
      primary_decision: "low", input_digest: captured };
    writeFileSync(ledgerPathFor(config), [pair, { step: "verdict_calibration.outcome", head_sha: head(1), outcome: "clean" }, ...extra]
      .map((row) => JSON.stringify(row) + "\n").join(""));
    await growPrivateRiskReplayAtMeasurement(config, clockFromMillisFn(() => NOW), repoRoot);
    return readSettledJudgeCorpus({ stateDir, repoRoot });
  };
  const before = await older([]);
  assert.equal(before.length, 1);
  assert.deepEqual(await older([label(1, "confirmed"), ruling(1, "escalate"), mergedAt(1, old)]), before);
});
