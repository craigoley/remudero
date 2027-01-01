/**
 * W1-T20491: triage.relint_refused landed rows when the triage worker drafted a filing that failed design-invariant-proof
 * (2026-12-25) or proof-dialect with proof-grep-safety (2026-12-31) three times running. The worker is now told both
 * rules before its first draft; a filing that still fails them is still refused and recorded.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { lintFiledTasks, runRelintLoop, relintRefusalMessage, type RelintViolation } from "#src/lib/relint.js";
import { grepProofTargetKindAt } from "#src/lib/review.js";
import { triageFilingRulesNote } from "#test/helpers/run-task-test.js";

test("W1-T20491: triage.relint_refused no longer recurs", () => {
  const note = triageFilingRulesNote();
  assert.match(note, /INVARIANT <slug>: <statement>/);
  assert.match(note, /NO-INVARIANTS: <reason>/);
  assert.match(note, /grep: <pattern> in <path>/);
  assert.match(note, /extensionless name such as Dockerfile/);
  assert.match(note, /unit test: <test title>/);
});

test("triage filing lint accepts a grep proof targeting an existing extensionless file", (t) => {
  const root = mkdtempSync(join(tmpdir(), "rmd-triage-extensionless-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "deploy"), { recursive: true });
  writeFileSync(join(root, "deploy", "Dockerfile"), "FROM alpine:3.20\n");
  writeFileSync(join(root, "plan", "tasks.yaml"), [
    "- id: W1-T9999",
    '  title: "check the Docker base image"',
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: 'NO-INVARIANTS: this new task preserves no prior behavior.'",
    "  verify: auto",
    "  status: queued",
    "  attempts: 0",
    "  files: [deploy/Dockerfile]",
    "  acceptance:",
    '    - claim: "the Dockerfile declares its base image"',
    '      proof: "grep: FROM in deploy/Dockerfile"',
    "",
  ].join("\n"));

  const violations = lintFiledTasks(root, ["W1-T9999"], {
    grepProofTargetKind: (path) => grepProofTargetKindAt(root, path),
  });
  assert.ok(!violations.some(({ check }) => check === "proof-grep-safety"),
    "the real checkout identifies Dockerfile as a file, despite its missing extension");
  assert.ok(!violations.some(({ check }) => check === "proof-dialect"),
    "the same checkout fact makes the grep proof executable");
});

test("W1-T20491: the symptom is still recorded when its failure occurs", async () => {
  const violations: RelintViolation[] = [
    { check: "design-invariant-proof", severity: "block", message: "design declares neither INVARIANT nor NO-INVARIANTS" },
  ];
  const rows: { step: string; extra?: Record<string, unknown> }[] = [];
  const loop = await runRelintLoop<string>({
    lane: "triage", filedIds: ["W1-T9999"], initialPrompt: "draft", run: async () => "draft", filed: () => true,
    lint: () => violations, log: (step, extra) => void rows.push({ step, extra }),
  });
  assert.equal(loop.stop, "exhausted");
  assert.equal(loop.attempts, 3);
  assert.deepEqual(loop.violations.map((v) => v.check), ["design-invariant-proof"]);
  assert.match(relintRefusalMessage("triage", ["W1-T9999"], loop.violations, loop.attempts, loop.stop), /W1-T9999/);
});
