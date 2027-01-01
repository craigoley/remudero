/**
 * W1-T20491: triage.relint_refused landed rows when the triage worker drafted a filing that failed design-invariant-proof
 * (2026-12-25) or proof-dialect with proof-grep-safety (2026-12-31, a grep proof on an existing Dockerfile) three times
 * running. The triage prompt explains both rules, and the filing lint reads extensionless targets from the checkout.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { stringify } from "yaml";

import { lintFiledTasks, runRelintLoop, relintRefusalMessage, type RelintViolation } from "#src/lib/relint.js";
import { withGhShim } from "#test/helpers/gh-shim.js";
import { GIT_REPO_FIXTURE_IDENTITY, originWithClone } from "#test/helpers/git-repo.js";
import { ownedFixtureDir } from "#test/helpers/owned-fixture-dir.js";
import { readLedger, workerResult } from "#test/helpers/pr-open-run.js";
import { REPO_ROOT } from "#test/helpers/repo-root.js";
import { filedGrepTargetKindAt, triageCommand, triageFilingRulesNote } from "#test/helpers/run-task-test.js";

const FEEDBACK_ID = "fb-triage-relint-refused";

async function runExhaustedTriage(t: TestContext) {
  const { dir: root } = ownedFixtureDir(t, "scout-triage-relint-refused");
  const { clone } = originWithClone(join(root, "repos", "remudero"), {
    scope: t,
    seed: {
      "MASTER-PLAN.md": "# Fixture plan\n",
      "plan/tasks.yaml": "[]\n",
      "plan/tasks.d/.gitkeep": "",
      [`plan/feedback/${FEEDBACK_ID}.yaml`]: stringify({
        id: FEEDBACK_ID,
        ts: new Date().toISOString(),
        raw: "Keep the scout result visible after a retry.",
        origin: "human",
        attachments: [],
        status: "new",
      }),
    },
  });
  clone.git("config", "user.name", GIT_REPO_FIXTURE_IDENTITY.name);
  clone.git("config", "user.email", GIT_REPO_FIXTURE_IDENTITY.email);

  return withGhShim([{ when: "pulls?", stdout: "[]" }], async (gh) => {
    const exitCode = await triageCommand([FEEDBACK_ID], {
      config: { root, installRoot: REPO_ROOT, claudeBin: "/usr/bin/true" },
      overlapNote: false,
      lintPlanForReviewFn: async () => ({ ran: true, label: "fixture changed-task lint", checked: 1, violations: [] }),
      spawn: async ({ cwd, prompt }) => {
        const id = /USE EXACTLY `(W\d+-T\d+)`/.exec(prompt)?.[1];
        assert.ok(id, "the draft uses the task id reserved by triage");
        writeFileSync(join(cwd, "plan", "tasks.d", `${id}-scout-retry.yaml`), stringify([{
          id,
          title: "Keep the scout result visible after a retry",
          repo: "remudero",
          origin: `feedback#${FEEDBACK_ID}`,
          depends_on: [],
          type: "implement",
          verify: "auto",
          status: "queued",
          attempts: 0,
          files: ["src/lib/triage.ts", "test/triage.test.ts"],
          design: "Keep the previous result visible while a retry runs.",
          acceptance: [{ claim: "the scout result stays visible during retries", proof: "unit test: test/triage.test.ts" }],
        }]));
        const text = `PROPOSED: file ${id}`;
        return workerResult({ text, blocks: [text] });
      },
    });
    return { exitCode, rows: readLedger(root), githubCalls: gh.calls() };
  });
}

test("W1-T20524 criterion 1: an exhausted triage relint writes the refusal row", async (t) => {
  const { exitCode, rows } = await runExhaustedTriage(t);
  assert.equal(exitCode, 1);
  const refusalRows = rows.filter((row) => row.step === "triage.relint_refused");
  assert.equal(refusalRows.length, 1);
  const [refusal] = refusalRows;
  assert.equal(refusal.stop, "exhausted");
  assert.equal(refusal.attempts, 3);
  assert.deepEqual(refusal.checks, ["design-invariant-proof"]);
  assert.match(String(refusal.violations), /design declares neither .*INVARIANT.* nor .*NO-INVARIANTS/);
});

test("W1-T20524 criterion 2: an exhausted triage relint opens no PR", async (t) => {
  const { rows, githubCalls } = await runExhaustedTriage(t);
  assert.ok(rows.some((row) => row.step === "triage.relint_refused" && row.stop === "exhausted"));
  assert.ok(!rows.some((row) => row.step === "pr.opened"));
  assert.deepEqual(githubCalls.filter((call) => /\b(?:pr create|api --method POST \S+\/pulls)\b/.test(call)), []);
});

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

test("W1-T20491: the symptom is still recorded when its failure occurs", async (t) => {
  const violations: RelintViolation[] = [
    { check: "design-invariant-proof", severity: "block", message: "design declares neither INVARIANT nor NO-INVARIANTS" },
  ];
  const loop = await runRelintLoop<string>({
    lane: "triage", filedIds: ["W1-T9999"], initialPrompt: "draft", run: async () => "draft", filed: () => true,
    lint: () => violations, log: () => {},
  });
  assert.equal(loop.stop, "exhausted");
  assert.equal(loop.attempts, 3);
  assert.deepEqual(loop.violations.map((v) => v.check), ["design-invariant-proof"]);
  assert.match(relintRefusalMessage("triage", ["W1-T9999"], loop.violations, loop.attempts, loop.stop), /W1-T9999/);

  const { rows } = await runExhaustedTriage(t);
  const loggedRefusals = rows.filter((row) => row.step === "triage.relint_refused");
  assert.equal(loggedRefusals.length, 1);
  assert.equal(loggedRefusals[0].stop, "exhausted");
});

test("W1-T20642 criterion 1: the recorded symptom includes the relint refusal row", async (t) => {
  const { rows } = await runExhaustedTriage(t);
  const loggedRefusals = rows.filter((row) => row.step === "triage.relint_refused");
  assert.equal(loggedRefusals.length, 1);
  assert.equal(loggedRefusals[0].stop, "exhausted");
});

test("W1-T20611 criterion 1: the triage lane relint refusal writes its refusal ledger row", async (t) => {
  const { exitCode, rows } = await runExhaustedTriage(t);
  assert.equal(exitCode, 1);
  const refusalRows = rows.filter((row) => row.step === "triage.relint_refused");
  assert.equal(refusalRows.length, 1);
  assert.deepEqual(refusalRows.map((row) => row.stop), ["exhausted"]);
  assert.ok(!rows.some((row) => row.step === "pr.opened"));
});
