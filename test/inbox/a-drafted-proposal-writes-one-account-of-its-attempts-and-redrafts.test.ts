/**
 * 2026-12-04: the inbox draft rung writes one retained inbox.draft_account row per drafted proposal: its attempts,
 * redrafts, repairs, escalation, cost, and the lint checks that caused each redraft. Before it, a relint row named its
 * violations by message only and the per-attempt rows rotated out, so measuring the 2026-11-28 redraft fixes took a
 * hand read of the host ledger.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { captureInboxDraftSnapshot, inboxDraftExampleFragmentYaml, runDraftRung, type Proposal } from "#src/lib/inbox.js";
import { draftAccountRow, observeDraftAccount, type DraftAccounts } from "#src/lib/draft-account.js";
import type { WorkerResult } from "#src/lib/worker.js";

const BASE = inboxDraftExampleFragmentYaml();
const proposal: Proposal = { id: "P9", summary: "tighten the guard", evidenceAnchors: [] };
const answer = (fragment: string) => `=== FRAGMENT START ===\n${fragment}\n=== FRAGMENT END ===\nSTAMP: tighten the guard`;

function worker(text: string, costUsd: number): WorkerResult {
  return { sessionId: "fixture", costUsd, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6-luna", routedModel: "gpt-6-luna", effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

async function draft(answers: string[]) {
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let spawns = 0;
  await runDraftRung([proposal], "- id: W1-T1\n", {
    spawn: async () => worker(answer(answers[Math.min(spawns++, answers.length - 1)]), 0.25),
    log: (step, extra) => events.push({ step, extra }),
  }, "run-account");
  return events;
}

const UNFIXABLE = BASE.replace("type: implement", "type: manual");

test("a draft that is clean on its first attempt writes an account of one attempt and no redraft", async () => {
  const events = await draft([BASE]);
  const accounts = events.filter((e) => e.step === "inbox.draft_account");
  assert.equal(accounts.length, 1, "one account row per drafted proposal");
  assert.deepEqual(accounts[0].extra, { proposal_id: "P9", draft_input_key: accounts[0].extra?.draft_input_key, outcome: "clean",
    attempts: 1, relints: 0, autofixed: 0, escalated: false, first_try_clean: true, cost_usd: 0.25, relint_checks: {}, unresolved_checks: [] });
  assert.equal(typeof accounts[0].extra?.draft_input_key, "string");
});

test("a redrafted proposal's account counts its attempts, its cost and the checks that caused each redraft", async () => {
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let spawns = 0;
  await runDraftRung([proposal], "- id: W1-T1\n", {
    cashFit: () => ({ fits: true } as never),
    spawn: async (_proposal, _prompt, context) => {
      spawns++;
      if (spawns === 1) context?.onCashFallback?.("cash-alt", { ...worker(answer(UNFIXABLE), 0.25), provider: "cash" });
      return worker(answer(UNFIXABLE), 0.25);
    },
    escalate: async () => worker(answer(BASE), 0.25),
    log: (step, extra) => events.push({ step, extra }),
  }, "run-account");
  const relints = events.filter((e) => e.step === "inbox.draft_relint");
  assert.equal(relints.length, 3, "the corrective subscription rescue is counted as a redraft");
  const checks = [...new Set(relints.flatMap((row) => Array.isArray(row.extra?.checks) ? row.extra.checks as string[] : []))];
  const account = events.find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(account?.outcome, "clean");
  assert.equal(account?.attempts, 5, "paid fallback, three cash answers and corrective rescue are attempts");
  assert.equal(account?.relints, 3);
  assert.equal(account?.first_try_clean, false, "a clean draft that took a redraft is not clean on the first try");
  assert.equal(account?.cost_usd, 1.25);
  assert.deepEqual(account?.relint_checks, Object.fromEntries(checks.map((c) => [c, 3])));

  const dirty = (await draft([UNFIXABLE])).find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(dirty?.outcome, "dirty", "a draft still failing after the bounded redrafts is kept dirty");
  assert.equal(dirty?.attempts, 3);
  assert.equal(dirty?.relints, 2);
  assert.deepEqual(dirty?.unresolved_checks, checks);
});

test("an uninvoked first-request budget refusal writes no attempted draft account", async () => {
  const refusal = { ...worker("", 0), sessionId: "", text: "", blocks: [], provider: "cash" as const, isError: true,
    budgetRefused: true, budgetReservedUsd: 0, budgetSettledUsd: 0, servedModel: null,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } };
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  await runDraftRung([proposal], "- id: W1-T1\n", { spawn: async () => refusal,
    log: (step, extra) => events.push({ step, extra }) }, "run-refused");
  assert.equal(events.some((e) => e.step === "inbox.draft_synthesized" && e.extra?.account_attempted === false), true,
    "the ledger retains the zero-work refusal evidence");
  assert.equal(events.some((e) => e.step === "inbox.draft_account"), false, "a refusal before transport spent no attempt");
});

test("a draft account folds only the rung's own rows and writes nothing for a proposal that spent no attempt", async () => {
  const accounts: DraftAccounts = new Map();
  observeDraftAccount(accounts, "inbox.draft_synthesized", { proposal_id: "P1", cost_usd: 0.1 });
  observeDraftAccount(accounts, "inbox.draft_relint", { proposal_id: "P1", checks: ["sizing", "sizing", 7] });
  observeDraftAccount(accounts, "inbox.draft_autofixed", { proposal_id: "P1" });
  observeDraftAccount(accounts, "inbox.draft_escalated", { proposal_id: "P1" });
  observeDraftAccount(accounts, "inbox.draft_synthesized", { proposal_id: "P1", cost_usd: "free" });
  observeDraftAccount(accounts, "inbox.draft_error", { proposal_id: "P1" });
  observeDraftAccount(accounts, "inbox.draft_synthesized", {});
  const row = draftAccountRow(accounts.get("P1"), "P1", "k", { ok: false });
  assert.deepEqual(row, { proposal_id: "P1", draft_input_key: "k", outcome: "failed", attempts: 2, relints: 1, autofixed: 1,
    escalated: true, first_try_clean: false, cost_usd: 0.1, relint_checks: { sizing: 1 }, unresolved_checks: [] });
  assert.equal(draftAccountRow(accounts.get("P1"), "P1", "k", { ok: false, cashDeferred: true })?.outcome, "deferred");
  observeDraftAccount(accounts, "inbox.draft_relint", { proposal_id: "P2" });
  assert.equal(draftAccountRow(accounts.get("P2"), "P2", "k", { ok: true }), undefined, "no attempt, no account");
  assert.equal(draftAccountRow(undefined, "P3", "k", { ok: true }), undefined);
  const scope = { repository: "acme/remudero" };
  const generation = captureInboxDraftSnapshot(proposal, scope).generation;
  const resumedEvents: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  await runDraftRung([proposal], "- id: W1-T1\n", {
    causalScope: scope,
    cashFit: () => ({ fits: true } as never),
    cashResumes: { [proposal.id]: { generation, attempt: 2, paidDeployments: [], avoidModels: [],
      relint: { from: "gpt-6-luna", violations: [], prompt: "repair the dirty draft" } } },
    spawn: async () => ({ ...worker(answer(BASE), 0.2), provider: "cash" }),
    log: (step, extra) => resumedEvents.push({ step, extra }),
  }, "run-resumed-account");
  const resumed = resumedEvents.find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(resumed?.attempts, 1);
  assert.equal(resumed?.first_try_clean, false, "a clean completion resumed from attempt two is not first-try clean");
});
