import assert from "node:assert/strict";
import { test } from "node:test";
import { BAKEOFF_CANDIDATES, BAKEOFF_ERROR_SAMPLE_CHARS, runInboxBakeoff, scoreCandidate, type BakeoffCandidate } from "#src/lib/inbox-bakeoff.js";
import { inboxDraftExampleFragmentYaml, type DraftSpawn, type Proposal } from "#src/lib/inbox.js";
import type { WorkerResult } from "#src/lib/worker.js";

const PROPOSALS: Proposal[] = ["P1", "P2", "P3"].map((id) => ({
  id, summary: `summary of ${id}`, evidenceAnchors: [{ description: "x", pattern: "landed" }],
}));
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
const luna = BAKEOFF_CANDIDATES.find((c) => c.id === "cash-gpt-6-luna-tools") as BakeoffCandidate;

function worker(text: string, stderr = ""): WorkerResult {
  return {
    sessionId: "s", costUsd: 0.01, numTurns: 1, text, blocks: [], stderr, subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "default", effort: "default",
    tokens: { input: 100, output: 7, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [],
    qualitySuspect: false,
  };
}

function proposalIdOf(prompt: string): string {
  return PROPOSALS.find((p) => prompt.includes(p.summary))?.id ?? "P1";
}

async function runArm(spawn: DraftSpawn) {
  const logged: Record<string, unknown>[] = [];
  const rows = await runInboxBakeoff({
    proposals: PROPOSALS, planText: "- id: W1-T1\n", candidates: [luna], runId: "BAKEOFF-test",
    log: (step, extra) => { if (step === "inbox.bakeoff") logged.push(extra ?? {}); },
    spawnFor: () => spawn,
  });
  return { row: rows[0]!, logged };
}

test("a bake-off row carries the first sample of each error class its arm hit", async () => {
  const { row, logged } = await runArm(async (_proposal, prompt) => {
    const id = proposalIdOf(prompt);
    if (id === "P3") throw new Error(`provider exploded for ${id}`);
    // P1 and P2 both miss the contract; only P1's reply may be sampled.
    return worker(`prose reply for ${id}`, `api_key=${SECRET} ${"x".repeat(600)}`);
  });

  assert.equal(row.contractErrors, 2);
  assert.equal(row.otherErrors, 1);
  assert.deepEqual(Object.keys(row.errorSamples ?? {}).sort(), ["contract", "other"]);
  const contract = row.errorSamples?.contract;
  assert.equal(contract?.proposalId, "P1", "the FIRST contract error is the one sampled");
  assert.equal(contract?.subtype, "success");
  assert.ok((contract?.text.length ?? 0) <= BAKEOFF_ERROR_SAMPLE_CHARS, "the sample text is cut");
  assert.ok(!contract?.text.includes(SECRET), "a secret never reaches the sample");
  assert.match(contract?.text ?? "", /no FRAGMENT|marker/i);
  assert.match(row.errorSamples?.other?.text ?? "", /provider exploded for P3/);
  assert.deepEqual(row.synthesisTokens, { input: 100 * row.syntheses, output: 7 * row.syntheses });
  assert.ok(!JSON.stringify(logged).includes(SECRET), "the logged inbox.bakeoff row carries no secret");
  assert.deepEqual((logged[0] as { errorSamples?: unknown }).errorSamples, row.errorSamples);
});

test("a bake-off row carries the first sample of each error class its arm hit: truncated and usage-refused", () => {
  const row = scoreCandidate(luna, 2, [
    { step: "inbox.draft_truncated", extra: { proposal_id: "P1", error: "cut", subtype: "openweight_error" } },
    { step: "inbox.draft_error", extra: { proposal_id: "P2", error: "refused by the account", fragments: 0, stamps: 0, usage_refused: true } },
  ], 0);
  assert.equal(row.truncated, 1);
  assert.equal(row.otherErrors, 1);
  assert.equal(row.errorSamples?.truncated?.subtype, "openweight_error");
  assert.equal(row.errorSamples?.["usage-refused"]?.proposalId, "P2");
  assert.equal(row.contractErrors, 0);
  assert.equal(row.synthesisTokens, undefined, "no synthesized call carried tokens");
});

test("a bake-off row with no draft errors carries no error samples", async () => {
  const { row, logged } = await runArm(async (_proposal, prompt) => {
    const id = proposalIdOf(prompt);
    return worker([
      "=== FRAGMENT START ===", inboxDraftExampleFragmentYaml(), "=== FRAGMENT END ===",
      `STAMP: - ${id} (plan) — RATIFIED 2026-07-21 -> NEW-1.`,
    ].join("\n"));
  });

  assert.equal(row.contractErrors + row.otherErrors + row.truncated, 0);
  assert.ok(!("errorSamples" in row), "the field is absent, not empty");
  assert.ok(!("errorSamples" in (logged[0] ?? {})));
});
