/**
 * W1-T20491: triage.relint_refused landed rows when the triage worker drafted a filing that failed design-invariant-proof
 * (2026-12-25) or proof-dialect with proof-grep-safety (2026-12-31, a grep proof on an existing Dockerfile) three times
 * running. The worker is now told both rules before its first draft, and the filing lint reads an extensionless target
 * from the checkout. A filing that really fails is still refused and recorded. The triage lane itself is driven end to
 * end in test/relint-loop.test.ts.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { lintFiledTasks, runRelintLoop, relintRefusalMessage, type RelintViolation } from "#src/lib/relint.js";
import { filedGrepTargetKindAt, triageFilingRulesNote } from "#test/helpers/run-task-test.js";

const PROOF_CHECKS = ["proof-dialect", "proof-grep-safety"];

/** The proof checks that block a filed task whose one grep proof, and one declared file, is `target`. */
function blockedProofChecks(root: string, target: string): string[] {
  writeFileSync(join(root, "plan", "tasks.yaml"), [
    "- id: W1-T9999",
    '  title: "pin the cloudflared image"',
    "  repo: remudero",
    "  origin: architect",
    "  depends_on: []",
    "  type: implement",
    "  design: 'NO-INVARIANTS: this new task preserves no prior behavior.'",
    "  verify: auto",
    "  status: queued",
    "  attempts: 0",
    `  files: [${target}]`,
    "  acceptance:",
    '    - claim: "the image is pinned by tag and digest"',
    `      proof: "grep: cloudflare/cloudflared:2026.12.2@sha256 in ${target}"`,
    "",
  ].join("\n"));
  const violations = lintFiledTasks(root, ["W1-T9999"], { grepProofTargetKind: filedGrepTargetKindAt(root) });
  assert.ok(!violations.some(({ check }) => check === "plan-load"), "the fixture plan loads, so its proofs were judged");
  return [...new Set(violations.map(({ check }) => check))].filter((check) => PROOF_CHECKS.includes(check)).sort();
}

function filingRoot(t: { after(fn: () => void): void }): string {
  const root = mkdtempSync(join(tmpdir(), "rmd-triage-extensionless-proof-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "plan", "tasks.d"), { recursive: true });
  mkdirSync(join(root, "deploy", "cloudflared"), { recursive: true });
  writeFileSync(join(root, "deploy", "cloudflared", "Dockerfile"), "FROM cloudflare/cloudflared:2026.11.0\n");
  return root;
}

test("W1-T20491: triage.relint_refused no longer recurs", (t) => {
  const note = triageFilingRulesNote();
  assert.match(note, /INVARIANT <slug>: <statement>/);
  assert.match(note, /NO-INVARIANTS: <reason>/);
  assert.match(note, /grep: <pattern> in <path>/);
  assert.match(note, /extensionless name such as Dockerfile/);
  assert.match(note, /unit test: <test title>/);
  assert.match(note, /accepted only when that file already exists/);
  // The 2026-12-31 row's own proof, which no redraft could fix.
  assert.deepEqual(blockedProofChecks(filingRoot(t), "deploy/cloudflared/Dockerfile"), []);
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
    grepProofTargetKind: filedGrepTargetKindAt(root),
  });
  assert.ok(!violations.some(({ check }) => check === "proof-grep-safety"),
    "the real checkout identifies Dockerfile as a file, despite its missing extension");
  assert.ok(!violations.some(({ check }) => check === "proof-dialect"),
    "the same checkout fact makes the grep proof executable");
});

test("W1-T20491: a grep proof on a dotted file the filed task will create is not refused as absent", (t) => {
  assert.deepEqual(blockedProofChecks(filingRoot(t), "test/filed-fixture.test.ts"), []);
});

test("W1-T20491: a directory and an absent extensionless grep target are still refused", (t) => {
  const root = filingRoot(t);
  assert.deepEqual(blockedProofChecks(root, "deploy/cloudflared"), PROOF_CHECKS);
  assert.deepEqual(blockedProofChecks(root, "deploy/absent/Dockerfile"), PROOF_CHECKS);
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
