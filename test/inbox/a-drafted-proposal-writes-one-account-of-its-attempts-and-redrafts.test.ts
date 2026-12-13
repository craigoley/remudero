/**
 * 2026-12-04: the inbox draft rung writes one retained inbox.draft_account row per drafted proposal: its attempts,
 * redrafts, repairs, escalation, cost, and the lint checks that caused each redraft. Before it, a relint row named its
 * violations by message only and the per-attempt rows rotated out, so measuring the 2026-11-28 redraft fixes took a
 * hand read of the host ledger.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { captureInboxDraftSnapshot, draftContractMissShape, inboxDraftExampleFragmentYaml, inboxDraftRelintPrompt, lintDraftedFragment, runDraftRung,
  type DraftRungDeps, type Proposal } from "#src/lib/inbox.js";
import { draftAccountRow, draftFallthrough, finalizeDraftAttempt, observeDraftAccount, type DraftAccounts } from "#src/lib/draft-account.js";
import type { WorkerResult } from "#src/lib/worker.js";
import { CashDraftSkippedError } from "#src/lib/worker-provider.js";

const BASE = inboxDraftExampleFragmentYaml();
const proposal: Proposal = { id: "P9", summary: "tighten the guard", evidenceAnchors: [] };
const answer = (fragment: string) => `=== FRAGMENT START ===\n${fragment}\n=== FRAGMENT END ===\nSTAMP: tighten the guard`;

function worker(text: string, costUsd: number): WorkerResult {
  return { sessionId: "fixture", costUsd, numTurns: 1, text, blocks: [], stderr: "", subtype: "success", isError: false,
    apiError: false, permissionDenials: [], childEnvKeys: [], model: "gpt-6-luna", routedModel: "gpt-6-luna", effort: "default",
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }, modelUsage: {}, compactionEvents: [], qualitySuspect: false };
}

async function draft(answers: string[], rescue?: string) {
  const events: Array<{ step: string; extra?: Record<string, unknown> }> = [];
  let spawns = 0;
  await runDraftRung([proposal], "- id: W1-T1\n", {
    spawn: async () => worker(answer(answers[Math.min(spawns++, answers.length - 1)]), 0.25),
    log: (step, extra) => events.push({ step, extra }),
    ...(rescue === undefined ? {} : { escalate: async () => worker(answer(rescue), 0.5) }),
  }, "run-account");
  return events;
}

type Events = Array<{ step: string; extra?: Record<string, unknown> }>;

async function rung(deps: Omit<DraftRungDeps, "log">): Promise<Events> {
  const events: Events = [];
  await runDraftRung([proposal], "- id: W1-T1\n", { ...deps, log: (step, extra) => events.push({ step, extra }) }, "run-account");
  return events;
}

const accountOf = (events: Events) => events.find((e) => e.step === "inbox.draft_account")?.extra;

/** The cash adapter's receipt for a budget refusal before its first request: no reservation, cost, token or session. */
function refusedBeforeAnyRequest(): WorkerResult {
  return { ...worker("", 0), provider: "cash", isError: true, subtype: "error_during_execution", budgetRefused: true,
    budgetReservedUsd: 0, budgetSettledUsd: 0, sessionId: "", servedModel: null, requestEfforts: [] };
}

const UNFIXABLE = BASE.replace("type: implement", "type: manual");

test("a draft that is clean on its first attempt writes an account of one attempt and no redraft", async () => {
  const events = await draft([BASE]);
  const accounts = events.filter((e) => e.step === "inbox.draft_account");
  assert.equal(accounts.length, 1, "one account row per drafted proposal");
  assert.deepEqual(accounts[0].extra, { proposal_id: "P9", draft_input_key: accounts[0].extra?.draft_input_key, outcome: "clean",
    attempts: 1, relints: 0, autofixed: 0, escalated: false, first_try_clean: true, cost_usd: 0.25, relint_checks: {}, unresolved_checks: [],
    tokens: 0, model_attempts: { "gpt-6-luna": 1 }, model_cost_usd: { "gpt-6-luna": 0.25 }, model_tokens: { "gpt-6-luna": 0 }, contract_misses: {} });
  assert.equal(typeof accounts[0].extra?.draft_input_key, "string");
});

test("a redrafted proposal's account counts its attempts, its cost and the checks that caused each redraft", async () => {
  const events = await draft([UNFIXABLE, BASE]);
  const relint = events.find((e) => e.step === "inbox.draft_relint");
  assert.ok(Array.isArray(relint?.extra?.checks) && (relint.extra.checks as string[]).length > 0, "the relint row names its checks");
  const checks = [...new Set(relint.extra.checks as string[])];
  const account = events.find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(account?.outcome, "clean");
  assert.equal(account?.attempts, 2);
  assert.equal(account?.relints, 1);
  assert.equal(account?.first_try_clean, false, "a clean draft that took a redraft is not clean on the first try");
  assert.equal(account?.cost_usd, 0.5);
  assert.deepEqual(account?.relint_checks, Object.fromEntries(checks.map((c) => [c, 1])));

  const dirty = (await draft([UNFIXABLE])).find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(dirty?.outcome, "dirty", "a draft still failing after the bounded redrafts is kept dirty");
  assert.equal(dirty?.attempts, 3);
  assert.equal(dirty?.relints, 2);
  assert.deepEqual(dirty?.unresolved_checks, checks);

  // A rescue of a draft still dirty after the bounded attempts is a redraft too, caused by the checks that failed last.
  const rescued = await draft([UNFIXABLE], BASE);
  const escalated = rescued.find((e) => e.step === "inbox.draft_escalated")?.extra;
  assert.deepEqual(escalated?.checks, relint.extra.checks, "the rescue row names the checks that triggered it");
  const account4 = rescued.find((e) => e.step === "inbox.draft_account")?.extra;
  assert.equal(account4?.outcome, "clean");
  assert.equal(account4?.attempts, 4);
  assert.equal(account4?.relints, 3, "every attempt after the first is a redraft");
  assert.equal(account4?.cost_usd, 1.25);
  assert.deepEqual(account4?.relint_checks, Object.fromEntries(checks.map((c) => [c, 3])));
});

test("a draft account folds only the rung's own rows and writes nothing for a proposal that spent no attempt", () => {
  const accounts: DraftAccounts = new Map();
  finalizeDraftAttempt(accounts, "P1", 1, undefined, worker("answer", 0.1));
  observeDraftAccount(accounts, "inbox.draft_relint", { proposal_id: "P1", checks: ["sizing", "sizing", 7] });
  observeDraftAccount(accounts, "inbox.draft_autofixed", { proposal_id: "P1" });
  observeDraftAccount(accounts, "inbox.draft_escalated", { proposal_id: "P1" });
  finalizeDraftAttempt(accounts, "P1", 2, undefined, worker("answer", Number.NaN));
  observeDraftAccount(accounts, "inbox.draft_synthesized", { proposal_id: "P1", cost_usd: 5 });
  observeDraftAccount(accounts, "inbox.draft_error", { proposal_id: "P1" });
  observeDraftAccount(accounts, "inbox.draft_relint", { checks: ["sizing"] });
  const row = draftAccountRow(accounts.get("P1"), "P1", "k", { ok: false });
  assert.deepEqual(row, { proposal_id: "P1", draft_input_key: "k", outcome: "failed", attempts: 2, relints: 1, autofixed: 1,
    escalated: true, first_try_clean: false, cost_usd: 0.1, relint_checks: { sizing: 1 }, unresolved_checks: [],
    tokens: 0, model_attempts: { "gpt-6-luna": 2 }, model_cost_usd: { "gpt-6-luna": 0.1 }, model_tokens: { "gpt-6-luna": 0 }, contract_misses: {} });
  assert.equal(draftAccountRow(accounts.get("P1"), "P1", "k", { ok: false, cashDeferred: true })?.outcome, "deferred");
  observeDraftAccount(accounts, "inbox.draft_relint", { proposal_id: "P2" });
  assert.equal(draftAccountRow(accounts.get("P2"), "P2", "k", { ok: true }), undefined, "no attempt, no account");
  assert.equal(draftAccountRow(undefined, "P3", "k", { ok: true }), undefined);
  finalizeDraftAttempt(accounts, "P4", 1, undefined, refusedBeforeAnyRequest());
  finalizeDraftAttempt(accounts, "P4", 2, draftFallthrough(), { ...worker("", 0), notStarted: "fleet-hold" });
  assert.equal(draftAccountRow(accounts.get("P4"), "P4", "k", { ok: false }), undefined, "spawns that ran no request are no attempt");
});

test("a cash ladder rung that was paid and fell through counts in the account beside the rung that answered", async () => {
  const events = await rung({
    cashFit: () => ({ fits: true }),
    spawn: async (_proposal, _prompt, ctx) => {
      ctx?.onCashFallback?.("gpt-oss-120b", { ...worker("no markers", 0.25), provider: "cash" });
      ctx?.onCashFallback?.("gpt-oss-20b", { ...worker("", 0), provider: "cash" });
      return { ...worker(answer(BASE), 0.5), provider: "cash" };
    },
  });
  const account = accountOf(events);
  assert.equal(account?.attempts, 1, "a fall-through inside one spawn is one attempt");
  assert.equal(account?.cost_usd, 0.75, "the paid rung that missed the fragment contract is in the cost");
});

test("a budget refusal before the first request writes no account, but one after paid turns keeps its attempt", async () => {
  const uninvoked = await rung({ spawn: async () => refusedBeforeAnyRequest() });
  assert.ok(uninvoked.some((e) => e.step === "inbox.draft_synthesized"), "setup: the rung still logs the refused spawn");
  assert.equal(accountOf(uninvoked), undefined, "a provider that ran no request spent no attempt");

  const afterPaidTurns = await rung({ spawn: async () => ({ ...refusedBeforeAnyRequest(), costUsd: 0.125, sessionId: "S-paid",
    requestEfforts: [{ provenance: "adapter-fetch-call", transport: "chat-completions", parameter: "reasoning_effort",
      state: "parameter-omitted", value: null, providerEffectiveEffort: null, requests: 1 }],
    tokens: { input: 900, output: 40, cacheRead: 0, cacheCreation: 0 } }) });
  assert.equal(accountOf(afterPaidTurns)?.attempts, 1, "a refusal after paid turns is an attempt");
  assert.equal(accountOf(afterPaidTurns)?.cost_usd, 0.125);

  const afterPaidRung = await rung({
    cashFit: () => ({ fits: true }),
    spawn: async (_proposal, _prompt, ctx) => {
      ctx?.onCashFallback?.("gpt-oss-120b", { ...worker("no markers", 0.25), provider: "cash" });
      return refusedBeforeAnyRequest();
    },
  });
  assert.equal(accountOf(afterPaidRung)?.attempts, 1, "a refused last rung after a paid one keeps the attempt");
  assert.equal(accountOf(afterPaidRung)?.cost_usd, 0.25);

  const unreported = await rung({ spawn: async () => worker(answer(BASE), 0) });
  assert.equal(accountOf(unreported)?.attempts, 1, "an answer whose usage went unreported still ran a request");
});

test("cash transport evidence controls attempts and rescue redraft attribution", async () => {
  const events = await rung({
    spawn: async () => refusedBeforeAnyRequest(),
    escalate: async () => ({ ...worker(answer(BASE), 0.5), provider: "claude" }),
  });
  const escalation = events.find((e) => e.step === "inbox.draft_escalated")?.extra;
  assert.equal(escalation?.checks, undefined, "a rescue after a cash pre-transport refusal is the first request, not a redraft");
  assert.deepEqual(accountOf(events), { proposal_id: "P9", draft_input_key: accountOf(events)?.draft_input_key, outcome: "clean",
    attempts: 1, relints: 0, autofixed: 0, escalated: true, first_try_clean: true, cost_usd: 0.5, relint_checks: {},
    unresolved_checks: [], tokens: 0, model_attempts: { "gpt-6-luna": 1 }, model_cost_usd: { "gpt-6-luna": 0.5 },
    model_tokens: { "gpt-6-luna": 0 }, contract_misses: {} });

  const cashAnswer = await rung({ spawn: async () => ({ ...worker(answer(BASE), 0), provider: "cash",
    requestEfforts: [{ provenance: "adapter-fetch-call", transport: "chat-completions", parameter: "reasoning_effort",
      state: "parameter-omitted", value: null, providerEffectiveEffort: null, requests: 1 }] }) });
  assert.equal(accountOf(cashAnswer)?.attempts, 1, "one observed transport request is an attempt even when usage is zero");
});

test("a clean answer to a resumed cash relint at attempt two is not clean on the first try", async () => {
  const scope = { repository: "acme/remudero" };
  const generation = captureInboxDraftSnapshot(proposal, scope).generation;
  const relint = inboxDraftRelintPrompt(proposal, UNFIXABLE, lintDraftedFragment(UNFIXABLE, proposal.id, "STAMP: tighten the guard"));
  const events = await rung({
    causalScope: scope,
    cashFit: () => ({ fits: true }),
    cashResumes: { [proposal.id]: { generation, attempt: 2, paidDeployments: [], avoidModels: [],
      relint: { from: "gpt-oss-120b", violations: [], prompt: relint } } },
    spawn: async () => ({ ...worker(answer(BASE), 0.25), provider: "cash" }),
  });
  assert.equal(events.find((e) => e.step === "inbox.draft_synthesized")?.extra?.attempt, 2, "setup: the rung resumed attempt two");
  const account = accountOf(events);
  assert.equal(account?.outcome, "clean");
  assert.equal(account?.first_try_clean, false, "attempt two answered an earlier attempt's redraft");
});

test("a rescue standing in for a cash request the daily cap refused before transport is no redraft", async () => {
  const cashCapThenRescue = (answers: string[]) => {
    let spawns = 0;
    return rung({
      spawn: async () => spawns < answers.length ? { ...worker(answer(answers[spawns++]), 0.25), provider: "cash" } : refusedBeforeAnyRequest(),
      escalate: async () => worker(answer(BASE), 0.5),
    });
  };
  const first = await cashCapThenRescue([]);
  assert.equal(first.find((e) => e.step === "inbox.draft_escalated")?.extra?.checks, undefined,
    "the refused request produced no fragment, so the rescue names no check");
  assert.deepEqual(accountOf(first), { proposal_id: "P9", draft_input_key: accountOf(first)?.draft_input_key, outcome: "clean",
    attempts: 1, relints: 0, autofixed: 0, escalated: true, first_try_clean: true, cost_usd: 0.5, relint_checks: {},
    unresolved_checks: [], tokens: 0, model_attempts: { "gpt-6-luna": 1 }, model_cost_usd: { "gpt-6-luna": 0.5 },
    model_tokens: { "gpt-6-luna": 0 }, contract_misses: {} }, "the rescue answered the first request that ran: one attempt, clean on the first try");

  const corrective = await cashCapThenRescue([UNFIXABLE]);
  const checks = corrective.find((e) => e.step === "inbox.draft_relint")?.extra?.checks as string[];
  const account = accountOf(corrective);
  assert.equal(account?.attempts, 2, "the dirty draft and the rescue that answered its corrective prompt");
  assert.equal(account?.relints, 1, "the refused corrective request is no second redraft");
  assert.deepEqual(account?.relint_checks, Object.fromEntries([...new Set(checks)].map((c) => [c, 1])));
  assert.equal(account?.first_try_clean, false);
});

test("a paid cash rung that falls through and then fails the cash fit is an attempt of the deferral's account", async () => {
  const skipped = new CashDraftSkippedError({ fits: false, reason: "window", deployment: "gpt-oss-20b", estimatedTokens: 9_000_000 });
  const paidThenSkipped: DraftRungDeps["spawn"] = async (_proposal, _prompt, ctx) => {
    ctx?.onCashFallback?.("gpt-oss-120b", { ...worker("no markers", 0.25), provider: "cash" });
    throw skipped;
  };
  // A lint-dirty first draft, then a relint whose paid rung fell through before the next rung's cash fit refused.
  let spawns = 0;
  const relinted = await rung({ cashFit: () => ({ fits: true }),
    spawn: async (...args) => spawns++ === 0 ? { ...worker(answer(UNFIXABLE), 0.25), provider: "cash" } : paidThenSkipped(...args) });
  assert.ok(relinted.some((e) => e.step === "inbox.draft_relint"), "setup: the first draft was sent back for a relint");
  assert.equal(accountOf(relinted)?.outcome, "deferred");
  assert.equal(accountOf(relinted)?.attempts, 2, "the paid relint ran a request, so it is an attempt");
  assert.equal(accountOf(relinted)?.relints, 1);
  assert.equal(accountOf(relinted)?.cost_usd, 0.5);

  // The same exit on the first attempt still writes the account, so its spend is not lost.
  const first = await rung({ cashFit: () => ({ fits: true }), spawn: paidThenSkipped });
  assert.equal(accountOf(first)?.outcome, "deferred");
  assert.equal(accountOf(first)?.attempts, 1);
  assert.equal(accountOf(first)?.cost_usd, 0.25);
});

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
