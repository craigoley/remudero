import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { COMMENT_ONLY_DISCRIMINATION_LINE } from "#src/lib/check-proof.js";
import type { EscalateDeps } from "#src/lib/escalate.js";
import {
  defaultProofRunnerAsync, PrOpenRefusedError, proposeStaleProofReplacement,
  recordRefusedPrOpen, PR_OPEN_STALE_PROOF_AMENDMENT_STEP,
} from "#src/lib/pr-open.js";
import { commentOnlyStaleProofCandidates, draftRefusalAmendment } from "#src/lib/refusal-amendment.js";
import { gitRepo } from "#test/helpers/git-repo.js";

const TASK = "W1-T19606";
const SUITE = "test/github/dispatch.test.ts";
const SOURCE = "src/dispatch.ts";
const MARKER = "alert-1443-indentation-regression";
const PROOF = `grep: ${MARKER} in ${SUITE}`;
const TITLE = "alert 1443 statement after control statement runs as indented";
const at = { taskId: TASK, branch: `run-${TASK}-1`, headSha: "d".repeat(40),
  declaredFiles: [SOURCE, SUITE], changedFiles: [SOURCE, SUITE] };

test("W1-T19606: pr.open_refused.escalated no longer recurs", async (t) => {
  const repo = gitRepo({ kind: "mixed-test-marker-proof", scope: t });
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  mkdirSync(join(repo.dir, "test/github"), { recursive: true });
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, SOURCE), "export const dispatch = true;\n");
  writeFileSync(join(repo.dir, SUITE), `// ${MARKER}\nimport { test } from "node:test";\ntest("${TITLE}", () => {});\n`);
  repo.git("add", ".");
  repo.git("commit", "-qm", "fixture");
  const run = await defaultProofRunnerAsync(PROOF, "origin/main", repo.dir);
  assert.equal(run.status, 5);
  assert.ok(run.stdout?.includes(COMMENT_ONLY_DISCRIMINATION_LINE));
  const err = new PrOpenRefusedError("stale-proof", "the marker matches only a comment", undefined, undefined, undefined,
    { proof: PROOF, status: run.status, detail: run.stdout! });
  const proofCorrection = await proposeStaleProofReplacement(err, at, repo.dir);
  const replacement = `grep: ${TITLE} in ${SUITE}`;
  assert.equal(proofCorrection?.outcome, "proposed");
  assert.equal(proofCorrection?.proposedProof, replacement);
  assert.equal(proofCorrection?.commentOnly, true);

  const now = new Date().toISOString();
  const rows: Record<string, unknown>[] = [];
  const pages: string[] = [];
  const deps = { issues: { create: (title: string) => (pages.push(title), "https://example.invalid/issues/1"),
    listOpen: () => [], ensureLabel: () => true }, ledgerPath: join(repo.dir, "ledger.ndjson"), runId: `${TASK}-1` } as EscalateDeps;
  recordRefusedPrOpen(err, { ...at, proofCorrection },
    (step, extra) => rows.push({ ts: now, run_id: `${TASK}-1`, step, ...extra }), deps);
  assert.deepEqual(pages, []);
  assert.deepEqual(rows.map((row) => row.step), ["pr.open_refused", PR_OPEN_STALE_PROOF_AMENDMENT_STEP]);
  const [candidate, ...others] = commentOnlyStaleProofCandidates(rows, Date.parse(now));
  assert.deepEqual(others, []);
  assert.equal(candidate?.proofReplacement?.newProof, replacement);
  const amended: string[] = [];
  const result = await draftRefusalAmendment(candidate!, {
    readShard: () => ({ relPath: `plan/tasks.d/${TASK}-fixture.yaml`, text:
      `- id: ${TASK}\n  title: fixture\n  status: queued\n  acceptance:\n    - claim: dispatch stays indented\n      proof: ${JSON.stringify(PROOF)}\n` }),
    probeExisting: () => undefined,
    openAmendmentPr: (input) => (amended.push(input.amendedText), { prUrl: "https://example.invalid/pull/2" }),
    nowIso: () => now,
  });
  assert.equal(result.outcome, "drafted");
  assert.ok(amended[0]?.includes(`proof: ${JSON.stringify(replacement)}`));
  assert.ok(amended[0]?.includes("claim: dispatch stays indented"));
});

test("W1-T19606: the symptom is still recorded when its failure occurs", async (t) => {
  const repo = gitRepo({ kind: "unrepairable-test-marker-proof", scope: t });
  mkdirSync(join(repo.dir, "test/github"), { recursive: true });
  writeFileSync(join(repo.dir, SUITE), `import { test } from "node:test";\ntest("${TITLE}", () => {});\n`);
  repo.git("add", ".");
  repo.git("commit", "-qm", "fixture base");
  repo.git("update-ref", "refs/remotes/origin/main", repo.git("rev-parse", "HEAD"));
  mkdirSync(join(repo.dir, "src"));
  writeFileSync(join(repo.dir, SOURCE), "export const dispatch = true;\n");
  writeFileSync(join(repo.dir, SUITE), `// ${MARKER}\nimport { test } from "node:test";\ntest("${TITLE}", () => {});\n`);
  repo.git("add", ".");
  repo.git("commit", "-qm", "fixture head");
  const run = await defaultProofRunnerAsync(PROOF, "origin/main", repo.dir);
  assert.equal(run.status, 5);
  const err = new PrOpenRefusedError("stale-proof", "the marker matches only a comment", undefined, undefined, undefined,
    { proof: PROOF, status: run.status, detail: run.stdout! });
  const proofCorrection = await proposeStaleProofReplacement(err, at, repo.dir);
  assert.equal(proofCorrection?.outcome, "no-candidate", "the title also matches main and cannot replace the marker");
  const rows: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  const pages: string[] = [];
  const issue = "https://example.invalid/issues/1";
  const deps = { issues: { create: (title: string) => (pages.push(title), issue), listOpen: () => [], ensureLabel: () => true },
    ledgerPath: join(repo.dir, "ledger.ndjson"), runId: `${TASK}-1` } as EscalateDeps;
  const url = recordRefusedPrOpen(err, { ...at, proofCorrection }, (step, extra) => rows.push({ step, extra }), deps);
  assert.equal(url, issue);
  assert.equal(pages.length, 1);
  assert.deepEqual(rows.map((row) => row.step), ["pr.open_refused", "pr.open_refused.escalated"]);
  assert.equal(rows[0]?.extra?.proof_correction, "no-candidate");
  assert.equal(rows[1]?.extra?.branch, at.branch);
  assert.equal(rows[1]?.extra?.issue_url, issue);
});
