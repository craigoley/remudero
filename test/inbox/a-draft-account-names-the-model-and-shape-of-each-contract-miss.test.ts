/**
 * 2026-12-13: an inbox.draft_account row counts each answer that missed the fragment contract under `<model>:<shape>`.
 * The Dec 13 escalation spike took a hand read of the host ledger to learn that gpt-oss-120b answered in prose.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { draftContractMissShape, inboxDraftExampleFragmentYaml, runDraftRung, type DraftRungDeps, type Proposal } from "#src/lib/inbox.js";
import type { WorkerResult } from "#src/lib/worker.js";

const BASE = inboxDraftExampleFragmentYaml();
const proposal: Proposal = { id: "P9", summary: "tighten the guard", evidenceAnchors: [] };
const answer = (fragment: string) => `=== FRAGMENT START ===\n${fragment}\n=== FRAGMENT END ===\nSTAMP: tighten the guard`;

function worker(text: string, costUsd: number): WorkerResult {
  return { sessionId: "fixture", costUsd, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6-luna", routedModel: "gpt-6-luna", effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

type Events = Array<{ step: string; extra?: Record<string, unknown> }>;

async function rung(deps: Omit<DraftRungDeps, "log">): Promise<Events> {
  const events: Events = [];
  await runDraftRung([proposal], "- id: W1-T1\n", { ...deps, log: (step, extra) => events.push({ step, extra }) }, "run-account");
  return events;
}

const accountOf = (events: Events) => events.find((e) => e.step === "inbox.draft_account")?.extra;

/** The cash adapter's receipt for a budget refusal before its first request. */
function refusedBeforeAnyRequest(): WorkerResult {
  return { ...worker("", 0), provider: "cash", isError: true, subtype: "error_during_execution", budgetRefused: true,
    budgetReservedUsd: 0, budgetSettledUsd: 0, sessionId: "", servedModel: null, requestEfforts: [] };
}

test("each answer that misses the fragment contract is counted under its model and the way it missed", async () => {
  const events = await rung({
    cashFit: () => ({ fits: true }),
    spawn: async (_proposal, _prompt, ctx) => {
      ctx?.onCashFallback?.("gpt-oss-120b", { ...worker("I think the plan should add a guard.", 0.006), provider: "cash" }, "draft-contract");
      ctx?.onCashFallback?.("gpt-5-nano", { ...worker(answer(BASE), 0.01), provider: "cash" }, "capacity_shortfall");
      return { ...worker(`=== FRAGMENT START ===\n${BASE}\n=== FRAGMENT END ===`, 0.03), provider: "cash" };
    },
    escalate: async () => ({ ...worker(answer(BASE), 0.18), provider: "claude" }),
  });
  assert.equal(events.find((e) => e.step === "inbox.draft_escalated")?.extra?.reason, "fragment-contract", "setup: the miss escalated");
  assert.deepEqual(accountOf(events)?.contract_misses, { "gpt-oss-120b:prose": 1, "gpt-6-luna:no-stamp": 1 },
    "the rung that walked on a contract miss and the answer that escalated; a rung that walked for capacity is no miss");
});

test("a miss names its shape: prose, a missing marker, an empty or errored answer, or a bad RELEASE", () => {
  assert.equal(draftContractMissShape("I would add a guard."), "prose");
  assert.equal(draftContractMissShape("=== FRAGMENT START ===\n- id: X\n=== FRAGMENT END ==="), "no-stamp");
  assert.equal(draftContractMissShape("STAMP: tighten the guard"), "no-fragment");
  assert.equal(draftContractMissShape("=== FRAGMENT JSON START ===\n{}\n=== FRAGMENT JSON END ==="), "no-stamp");
  assert.equal(draftContractMissShape("  \n"), "empty");
  assert.equal(draftContractMissShape("", { isError: true, subtype: "error_max_turns" }), "error-max-turns");
  assert.equal(draftContractMissShape("RELEASE: W1-T1"), "release");
});

test("a request refused before transport answered nothing, so it is no miss", async () => {
  const events = await rung({
    spawn: async () => refusedBeforeAnyRequest(),
    escalate: async () => ({ ...worker(answer(BASE), 0.5), provider: "claude" }),
  });
  assert.deepEqual(accountOf(events)?.contract_misses, {});
});

const UNCLOSED = `=== FRAGMENT START ===\n\`\`\`yaml\n${BASE}\n=== FRAGMENT END ===\nSTAMP: tighten the guard`;

test("a final answer whose parse throws, as on an unclosed fence, is counted as a malformed miss", async () => {
  const events = await rung({
    cashFit: () => ({ fits: true }),
    spawn: async () => ({ ...worker(UNCLOSED, 0.03), provider: "cash" }),
    escalate: async () => ({ ...worker(answer(BASE), 0.18), provider: "claude" }),
  });
  assert.deepEqual(accountOf(events)?.contract_misses, { "gpt-6-luna:malformed": 1 });
});

test("a rescue answer whose parse throws is counted as a malformed miss under the model that served it", async () => {
  const events = await rung({
    cashFit: () => ({ fits: true }),
    spawn: async () => ({ ...worker("I would add a guard.", 0.03), provider: "cash" }),
    escalate: async () => ({ ...worker(UNCLOSED, 0.18), provider: "claude", servedModel: "claude-sonnet-5-5" }),
  });
  assert.equal(events.find((e) => e.step === "inbox.draft_escalated")?.extra?.reason, "fragment-contract", "setup: the miss escalated");
  assert.deepEqual(accountOf(events)?.contract_misses, { "gpt-6-luna:prose": 1, "claude-sonnet-5-5:malformed": 1 });
});
